import { fetchFreelancer } from './freelancer.js';
import { fetchHn } from './hn.js';
import { fetchWwr } from './wwr.js';
import { fetchRemoteOk } from './remoteok.js';
import { fetchHimalayas } from './himalayas.js';
import { fetchRemotive } from './remotive.js';
import { fetchJobicy } from './jobicy.js';
import { fetchStorejobs } from './storejobs.js';
import { fetchWorkingNomads } from './workingnomads.js';
import { fetchQaAnywhere } from './qaanywhere.js';
import { fetchFreelancermap } from './freelancermap.js';
import { fetchFreelancerViet, fetchVlance } from './vnboards.js';
import { fetchReddit, hasRedditKeys } from './reddit.js';

/**
 * Minimum seconds between calls, from each API's terms. Polls run every 10
 * minutes (plus Worker-started runs), so these sources are skipped on most runs.
 * Remotive: "max. 4 times a day". Jobicy: "must not exceed once per hour";
 * 62 minutes, since `now` is taken at the start of a run and the call itself
 * can come a little later in one run than in the next.
 * StoreJobs.dev: shopify.txt only, at most once every 3 hours.
 * Working Nomads / QAAnywhere: polite 3-hour poll interval. Freelancermap: 10-minute floor,
 * so it is read on every 15-min radar run (one list page per run; đại ca 28/12 "15 phút").
 * Himalayas: search without an API key shares a global rate limit, so poll once an hour.
 */
export const RATE_LIMITS = { remotive: 6 * 3600, jobicy: 62 * 60, himalayas: 60 * 60, storejobs: 3 * 3600, workingnomads: 3 * 3600, qaanywhere: 3 * 3600, freelancermap: 10 * 60 };

/**
 * Runs every source that is due; a failing source is reported in `errors`,
 * never thrown. Reddit runs only when its API keys are in `env`.
 * `lastFetch` (from state) is updated in place for rate-limited
 * sources, also when the call fails, so a broken API is not hammered.
 * `only` (names) limits the run to those sources (collect mode: ['freelancer']).
 * `config.disabledSources` (names) are never called (đại ca 11/12: Freelancer off to save quota).
 * @returns {Promise<{ jobs: import('../job.js').Job[], errors: string[], okSources: string[] }>}
 */
export async function fetchAll(config, fetchFn = fetch, now = Math.floor(Date.now() / 1000), lastFetch = {}, env = process.env, only = null) {
  const sources = {
    freelancer: () => fetchFreelancer(config, fetchFn),
    hn: () => fetchHn(fetchFn, now),
    wwr: () => fetchWwr(fetchFn),
    remoteok: () => fetchRemoteOk(fetchFn),
    himalayas: () => fetchHimalayas(config, fetchFn),
    remotive: () => fetchRemotive(fetchFn),
    jobicy: () => fetchJobicy(fetchFn),
    storejobs: () => fetchStorejobs(fetchFn),
    workingnomads: () => fetchWorkingNomads(fetchFn),
    qaanywhere: () => fetchQaAnywhere(fetchFn),
    freelancermap: () => fetchFreelancermap(fetchFn),
    freelancerviet: () => fetchFreelancerViet(fetchFn),
    vlance: () => fetchVlance(fetchFn),
  };
  if (hasRedditKeys(env)) sources.reddit = () => fetchReddit(env, fetchFn);
  const due = (name) => !(name in RATE_LIMITS) || now - (lastFetch[name] ?? 0) >= RATE_LIMITS[name];
  const off = new Set(config.disabledSources ?? []);
  const names = Object.keys(sources).filter((n) => !off.has(n)).filter((n) => !only || only.includes(n)).filter(due);
  for (const name of names) if (name in RATE_LIMITS) lastFetch[name] = now;
  const results = await Promise.allSettled(names.map((n) => sources[n]()));
  const jobs = [];
  const errors = [];
  const okSources = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { jobs.push(...r.value); okSources.push(names[i]); }
    else errors.push(`${names[i]}: ${r.reason?.message ?? r.reason}`);
  });
  return { jobs, errors, okSources };
}
