import { riskFlags } from './risk.js';
import { clientDrop, clientQualityDrop } from './client.js';

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Keywords match whole words, so ".net" does not hit "asp.network", "c#" does
// not hit plain "c" and "excel" does not hit "excellent". A plural "s" is
// allowed ("LLMs"); other forms ("angularjs", "dockerize") are listed in config.
const matcher = (kw) => {
  const re = new RegExp(`(?<![a-z0-9])${escape(kw.toLowerCase())}s?(?![a-z0-9#])`);
  return (text) => re.test(text);
};
const firstMatch = (text, keywords) => keywords.find((kw) => matcher(kw)(text));

const BOARDS = new Set(['wwr', 'remoteok', 'himalayas', 'remotive', 'jobicy', 'storejobs', 'workingnomads', 'qaanywhere', 'freelancermap']);
const VN_BOARDS = new Set(['freelancerviet', 'vlance']);
const FULL_TIME = /full[\s_-]?time/i; // Remotive writes "full_time"
const FLEXIBLE = /contract|part[\s-]?time|freelance|\bhourly\b|\bfractional\b|\bretainer\b|\bindependent\s+contractor\b|\b(?:1\d|2[0-5])\s*(?:[-–—]|to)\s*(?:1\d|2[0-5])\s*(?:hours?|hrs?)\b|\b(?:1\d|2[0-5])\s*(?:hours?|hrs?)\s*(?:\/|per)\s*(?:week|wk)\b/i;
const tooOld = (job, maxDays, now) => maxDays > 0 && job.postedAt > 0 && now - job.postedAt > maxDays * 86400;

// Freelancer jobs in Vietnamese are rare and the owner checks them himself, so a new
// or unverified client is kept (the alert shows its 🚩) and the hourly floor is lower (đại ca 30/12).
export const isVietnameseJob = (job) => matcher('vietnamese')(`${job.title}\n${job.tags.join(' ')}`.normalize('NFC').toLowerCase());

/** Why a Freelancer job is dropped for its client, or null; a client rated below 4 is always dropped. */
export function clientReason(job, now = Date.now() / 1000) {
  if (!job.client) return null;
  const why = clientDrop(job.client, now) ?? clientQualityDrop(job.client);
  if (!why || !isVietnameseJob(job)) return why;
  return clientDrop({ ...job.client, depositMade: true }, now);
}

/**
 * Freelancer bid-restriction checks based on official API docs:
 * - `pf_only` (`UNLISTED_NOT_PREFERRED`): Preferred Freelancer only
 * - `qualified` (`BIDDER_NOT_QUALIFIED`): requires passing a specific exam
 * - `hireme` (`BIDDER_NOT_INVITED`): direct-hire offer for an invited freelancer
 * NDA, sealed, nonpublic, featured and recruiter do not block regular bidders on their own.
 * @param {import('./job.js').Job} job
 * @returns {string|null}
 */
export function biddableDrop(job) {
  const u = job.upgrades;
  if (!u || typeof u !== 'object') return null;
  if (u.pfOnly) return 'preferred only';
  if (u.qualified) return 'exam required';
  if (u.hireme) return 'hireme';
  return null;
}

const VIDEO_EDIT_WORDS = new Set(['video editing', 'edit video', 'dựng video']);

/**
 * @param {import('./job.js').Job} job
 * @param {import('./job.js').Config} config
 * @returns {{ keep: boolean, reason: string }}
 */
export function filterJob(job, config, now = Date.now() / 1000) {
  const text = `${job.title}\n${job.description}\n${job.tags.join(' ')}`.normalize('NFC').toLowerCase();
  const drop = (reason) => ({ keep: false, reason });

  // Block words only in the title and tags: a description saying "daily sales
  // report" or "email verification" is a normal job. Some block words only in
  // the title (`titleBlockKeywords`): Freelancer tags Excel cleanup jobs "Data
  // Entry", and coded web redesigns "Graphic Design", "Illustrator" or "Logo Design".
  const title = job.title.normalize('NFC').toLowerCase();
  // Product clips (đại ca 1/1): a title like "SaaS product demo video" cancels only the video-editing block words.
  const isClip = Boolean(firstMatch(title, config.clipTitleKeywords ?? []));
  const blockWords = isClip ? config.blockKeywords.filter((w) => !VIDEO_EDIT_WORDS.has(w)) : config.blockKeywords;
  const blocked = firstMatch(`${title}\n${job.tags.join(' ').toLowerCase()}`, blockWords)
    ?? (firstMatch(title, config.titleBlockExceptions ?? []) ? null : firstMatch(title, config.titleBlockKeywords ?? []));
  if (blocked) return drop(`block keyword: ${blocked}`);
  const scam = riskFlags(job).find((f) => f.level === 'block');
  if (scam) return drop(`risk: ${scam.label}`);
  // Vietnamese boards: a few jobs a day, in Vietnamese the freelancer can check,
  // so Claude scores every one (rules in prompts/score.md) instead of a keyword gate.
  if (VN_BOARDS.has(job.source)) return { keep: true, reason: 'vn board' };
  // Freelancer (đại ca 6/12, 31 bids and no hire): only the proven stack, read
  // from the title and the project's skill tags (descriptions list every tool
  // under the sun). Other sources keep the wide `stackKeywords` gate.
  const flStack = job.source === 'freelancer' && config.freelancerStackKeywords;
  const stack = flStack
    ? firstMatch(`${title}\n${job.tags.join(' ').toLowerCase()}`, config.freelancerStackKeywords)
    : firstMatch(text, config.stackKeywords);
  if (!stack) return drop(flStack ? 'not in Freelancer stack' : 'no stack keyword');

  if (job.source === 'freelancer') {
    const unbiddable = biddableDrop(job);
    if (unbiddable) return drop(`not biddable: ${unbiddable}`);
    if (tooOld(job, config.maxAgeDaysFreelancer, now)) return drop('too old');
    // PDF re-typing/conversion, data entry, Excel, accounting, lead lists:
    // crowded on Freelancer and won by reviewed bidders, so blocked there only;
    // Upwork, Contra and boards keep them. A core stack word in the title
    // (`freelancerTitleBlockExceptions`, e.g. "Shopify product import from Excel") cancels it.
    const flBlocked = firstMatch(title, config.freelancerTitleBlockExceptions ?? []) ? null : firstMatch(title, config.freelancerTitleBlockKeywords ?? []);
    if (flBlocked) return drop(`block keyword: ${flBlocked}`);
    if (job.budgetMaxUsd == null) return drop('unknown budget');
    // Tiny fixed-price INR projects (budget in rupees, below the config threshold) are not worth a bid; hourly ones go by minHourlyUsd.
    if (config.minBudgetInr != null && job.budgetType !== 'hourly' && job.currency?.code === 'INR' && job.currency.max != null && job.currency.max < config.minBudgetInr) return drop('INR budget below floor');
    if (job.budgetType === 'hourly' && job.budgetMaxUsd < (isVietnameseJob(job) ? config.minHourlyVietnameseUsd ?? config.minHourlyUsd : config.minHourlyUsd)) return drop('hourly below floor');
    if (job.budgetType !== 'hourly' && job.budgetMaxUsd < (config.minBudgetUsd ?? config.minFixedUsd)) return drop('budget below floor');
    if (job.bidCount != null && job.bidCount >= config.maxBidCount) return drop('too many bids');
    const junk = clientReason(job, now);
    if (junk) return drop(`client: ${junk}`);
  }

  if (BOARDS.has(job.source)) {
    if (tooOld(job, config.maxAgeDaysBoard, now)) return drop('too old');
    let loc = (job.location ?? '').toLowerCase().trim();
    if (loc === 'remote') loc = '';
    if (loc && !config.allowedLocations.some((a) => loc.includes(a))) return drop(`location: ${job.location}`);
    const fullTime = FULL_TIME.test(job.employmentType ?? '') || FULL_TIME.test(job.title);
    if (fullTime && !FLEXIBLE.test(text)) return drop('full-time only');
  }

  return { keep: true, reason: `stack: ${stack}` };
}

/** Sources where clients decide within hours, so alerts go out at once. */
// The Vietnamese boards post a few jobs a day, so they alert at once instead of waiting for the digest.
export const isUrgent = (job) => ['freelancer', 'hn', 'reddit'].includes(job.source) || VN_BOARDS.has(job.source);
