import { readFileSync } from 'node:fs';

/**
 * One job, normalized from any source.
 * @typedef {object} Job
 * @property {string} key            "source:id"
 * @property {'freelancer'|'hn'|'wwr'|'remoteok'|'himalayas'|'remotive'|'jobicy'|'storejobs'|'workingnomads'|'qaanywhere'|'freelancermap'|'reddit'|'freelancerviet'|'vlance'|'paste'} source
 * @property {string} id
 * @property {string} url
 * @property {string} title
 * @property {string} description
 * @property {'fixed'|'hourly'|'salary'|'unknown'} budgetType
 * @property {number|null} budgetMinUsd
 * @property {number|null} budgetMaxUsd
 * @property {number|null} bidCount
 * @property {string|null} location
 * @property {string|null} employmentType
 * @property {number} postedAt       unix seconds
 * @property {string[]} tags
 * @property {boolean} [escrow]      Freelancer Escrow.com project: bidding needs a linked Escrow.com account
 * @property {{ pfOnly?: boolean, qualified?: boolean, nda?: boolean, sealed?: boolean, nonpublic?: boolean, featured?: boolean, recruiter?: boolean, hireme?: boolean }|null} [upgrades]
 *           Freelancer project upgrades / bid-restriction flags (from `upgrades` and `hireme`)
 * @property {{ code: string, sign: string, usdRate: number, min: number|null, max: number|null }|null} [currency]
 *           Freelancer jobs not in USD: the project currency, USD per unit, and the budget in that currency
 * @property {import('./client.js').Client|null} [client] Freelancer: the client's account, for red flags on the alert
 */

/**
 * @typedef {object} Config
 * @property {string[]} freelancerQueries
 * @property {string[]} [himalayasQueries]
 * @property {string[]} stackKeywords
 * @property {number} [vnHourlyVnd]     price per hour on the Vietnamese boards, in VND
 * @property {number} [vnAlertScore]    alert threshold on the Vietnamese boards (default alertScore)
 * @property {number} [freelancerAlertScore] alert threshold on Freelancer.com (default alertScore)
 * @property {string[]} blockKeywords      matched in title and tags
 * @property {string[]} [clipTitleKeywords] title phrases for short product clips: cancel only the video-editing block words
 * @property {string[]} [titleBlockExceptions] title words (e.g. testing) that cancel a titleBlockKeywords match
 * @property {string[]} [titleBlockKeywords] matched in the title only
 * @property {string[]} [freelancerTitleBlockKeywords] matched in the title, Freelancer jobs only
 * @property {string[]} [freelancerTitleBlockExceptions] title words (e.g. shopify) that cancel a freelancerTitleBlockKeywords match
 * @property {string[]} [freelancerStackKeywords] Freelancer gate, matched in title and tags only; replaces stackKeywords there
 * @property {number} minFixedUsd   lowest fixed-price bid
 * @property {number} [minBudgetUsd]   Freelancer fixed-price projects with a client maximum below this are dropped (default minFixedUsd)
 * @property {number} minHourlyUsd
 * @property {number} [minHourlyVietnameseUsd]  lower hourly floor for Freelancer jobs in Vietnamese
 * @property {number} maxBidCount
 * @property {number} [maxAgeDaysFreelancer]
 * @property {number} [maxAgeDaysBoard]
 * @property {number} [minBudgetInr]   Freelancer INR projects with a budget maximum below this are dropped
 * @property {number} alertScore
 * @property {number} digestDraftScore
 * @property {string[]} allowedLocations
 * @property {number} [hourlyRateUsd]   bid suggestion rate
 * @property {number} [hoursPerDay]     evening hours, for delivery days
 * @property {number} [firstJobDiscount] bid multiplier until the first reviews (e.g. 0.75); 1 = off
 */

/** @returns {Config} */
export function loadConfig(path = new URL('../config.json', import.meta.url)) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** @param {Partial<Job> & Pick<Job, 'source'|'id'>} fields @returns {Job} */
export function makeJob(fields) {
  return {
    url: '', title: '', description: '', budgetType: 'unknown',
    budgetMinUsd: null, budgetMaxUsd: null, bidCount: null,
    location: null, employmentType: null, postedAt: 0, tags: [],
    ...fields,
    id: String(fields.id),
    key: `${fields.source}:${fields.id}`,
  };
}
