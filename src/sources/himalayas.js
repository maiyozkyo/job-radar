import { makeJob } from '../job.js';
import { getJson, htmlToText } from './http.js';

const SEARCH_API = 'https://himalayas.app/jobs/api/search';
const DELAY_MS = 500;
const MAX_PER_SERIES = 2;

export const DEFAULT_HIMALAYAS_QUERIES = [
  'shopify',
  '.net',
  'c#',
  'angular',
  'typescript',
  'api integration',
  'ai agent',
  'automation',
  'chatbot',
  'qa tester',
  'playwright',
  'web developer',
  'wordpress',
  'laravel',
  'vietnamese',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildHimalayasUrl(query) {
  return `${SEARCH_API}?q=${encodeURIComponent(query)}&worldwide=true&sort=recent&ai_training=hide&employment_type=Contractor,Part%20Time`;
}

export function parseHimalayas(body) {
  return (body?.jobs ?? []).map((j) => {
    const usd = j.currency === 'USD';
    return makeJob({
      source: 'himalayas',
      id: j.guid,
      url: j.applicationLink || j.guid,
      title: `${j.companyName ? `${j.companyName}: ` : ''}${j.title}`,
      company: j.companyName ?? null,
      description: htmlToText(j.description || j.excerpt),
      budgetType: 'salary',
      budgetMinUsd: usd ? j.minSalary ?? null : null,
      budgetMaxUsd: usd ? j.maxSalary ?? null : null,
      location: j.locationRestrictions?.length ? j.locationRestrictions.join(', ') : null,
      employmentType: j.employmentType ?? null,
      postedAt: j.pubDate ?? 0,
      tags: j.categories ?? [],
    });
  });
}

function seriesKey(job) {
  const company = (job.company ?? '').trim().toLowerCase();
  if (!company) return null;
  const prefix = `${job.company}: `;
  const rawTitle = job.title.startsWith(prefix) ? job.title.slice(prefix.length) : job.title;
  const head = rawTitle.split(/[(\[,]/)[0].trim().toLowerCase();
  return `${company}\0${head}`;
}

/**
 * Deduplicates by guid (`job.id`) and keeps at most 2 newest jobs sharing the
 * same company and title prefix before `(` / `[` / `,`.
 * @param {import('../job.js').Job[]} jobs
 */
export function dedupeHimalayas(jobs) {
  const byGuid = new Map();
  for (const job of jobs) {
    const prev = byGuid.get(job.id);
    if (!prev || (job.postedAt ?? 0) > (prev.postedAt ?? 0)) byGuid.set(job.id, job);
  }
  const sorted = [...byGuid.values()].sort((a, b) => (b.postedAt ?? 0) - (a.postedAt ?? 0));
  const counts = new Map();
  return sorted.filter((job) => {
    const key = seriesKey(job);
    if (!key) return true;
    const count = counts.get(key) ?? 0;
    if (count >= MAX_PER_SERIES) return false;
    counts.set(key, count + 1);
    return true;
  });
}

/**
 * Queries Himalayas Search API sequentially per keyword with a 500 ms delay.
 * Stops early on HTTP 429 while keeping already-fetched jobs; skips single-query
 * errors and throws only if every attempted query fails.
 * @param {import('../job.js').Config} [config]
 */
export async function fetchHimalayas(config, fetchFn = fetch, { delayMs = DELAY_MS } = {}) {
  const queries = config?.himalayasQueries ?? DEFAULT_HIMALAYAS_QUERIES;
  const collected = [];
  let okCount = 0;
  let lastError = null;

  for (let i = 0; i < queries.length; i++) {
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    const q = queries[i];
    try {
      const jobs = parseHimalayas(await getJson(buildHimalayasUrl(q), fetchFn));
      collected.push(...jobs);
      okCount++;
    } catch (err) {
      lastError = err;
      if (err?.status === 429 || /\b429\b/.test(err?.message ?? '')) {
        console.warn(`himalayas rate-limited (429) on "${q}", stopping remaining queries`);
        break;
      }
      console.warn(`himalayas query "${q}" failed: ${err.message}`);
    }
  }

  if (okCount === 0 && lastError) throw lastError;
  return dedupeHimalayas(collected);
}
