import { makeJob } from '../job.js';
import { getJson } from './http.js';

const API = 'https://www.freelancer.com/api/projects/0.1/projects/active/';

const toUsd = (amount, rate) =>
  amount == null || rate == null ? null : Math.round(amount * rate * 100) / 100;

/**
 * The client's record from `owner_info` (asked for with owner_info=true):
 * verification, account age, reviews and country. Anonymous calls get it even
 * though they hide owner_id. Null when the project carries none.
 * @returns {import('../client.js').Client|null}
 */
export function ownerClient(p) {
  const o = p?.owner_info;
  if (!o || typeof o !== 'object') return null;
  const rep = o.reputation?.entire_history ?? {};
  return {
    paymentVerified: o.status?.payment_verified ?? null,
    depositMade: o.status?.deposit_made ?? null,
    identityVerified: o.status?.identity_verified ?? null,
    registeredAt: o.registration_date ?? null,
    reviews: rep.reviews ?? 0,
    rating: rep.overall ?? null,
    completed: rep.complete ?? 0,
    country: o.country?.name ?? null,
  };
}

/** @returns {import('../job.js').Job[]} */
export function parseFreelancer(body) {
  return (body?.result?.projects ?? []).map((p) => {
    const rate = p.currency?.exchange_rate ?? null;
    const u = p.upgrades && typeof p.upgrades === 'object' ? p.upgrades : null;
    return makeJob({
      source: 'freelancer',
      id: p.id,
      url: `https://www.freelancer.com/projects/${p.seo_url}`,
      title: p.title ?? '',
      description: p.description ?? p.preview_description ?? '',
      budgetType: p.type === 'hourly' ? 'hourly' : 'fixed',
      budgetMinUsd: toUsd(p.budget?.minimum, rate),
      budgetMaxUsd: toUsd(p.budget?.maximum, rate),
      bidCount: p.bid_stats?.bid_count ?? null,
      // Current average bid (project currency and USD); null when the API leaves it out.
      avgBid: p.bid_stats?.bid_avg ?? null,
      avgBidUsd: toUsd(p.bid_stats?.bid_avg, rate),
      postedAt: p.time_submitted ?? 0,
      tags: (p.jobs ?? []).map((j) => j.name),
      // Bidding on these needs a linked Escrow.com account.
      escrow: p.is_escrow_project === true,
      upgrades: u || p.hireme === true ? {
        pfOnly: u?.pf_only === true,
        qualified: u?.qualified === true,
        nda: u?.NDA === true,
        sealed: u?.sealed === true,
        nonpublic: u?.nonpublic === true,
        featured: u?.featured === true,
        recruiter: u?.recruiter === true,
        hireme: p.hireme === true,
      } : null,
      // Bids are typed in the project's own currency, so keep it for non-USD jobs.
      currency: p.currency?.code && p.currency.code !== 'USD' && rate
        ? { code: p.currency.code, sign: p.currency.sign ?? p.currency.code, usdRate: rate, min: p.budget?.minimum ?? null, max: p.budget?.maximum ?? null }
        : null,
      client: ownerClient(p),
    });
  });
}

/**
 * One request per query term; a failing query is skipped. Rejects only when
 * every query fails, so the run can report the source as down.
 * The minute-by-minute Worker asks for fewer, shorter projects (`full: false`)
 * to stay inside its CPU limit.
 * @param {import('../job.js').Config} config
 */
export async function fetchFreelancer(config, fetchFn = fetch, { limit = 30, full = true } = {}) {
  const byId = new Map();
  let lastError = null;
  let okCount = 0;
  for (const q of config.freelancerQueries) {
    const url = `${API}?query=${encodeURIComponent(q)}&limit=${limit}&full_description=${full}&job_details=true&upgrade_details=true&owner_info=true&sort_field=time_updated`;
    try {
      for (const job of parseFreelancer(await getJson(url, fetchFn))) byId.set(job.id, job);
      okCount++;
    } catch (err) {
      lastError = err;
      console.warn(`freelancer query "${q}" failed: ${err.message}`);
    }
  }
  if (okCount === 0 && lastError) throw lastError;
  return [...byId.values()];
}

const BY_ID = 'https://www.freelancer.com/api/projects/0.1/projects/';

/**
 * Whether each project is still open for bids, and its bid count now, keyed
 * by id as a string. Used for the morning batch of jobs found at night and
 * the 🔄 button, with the client's record from owner_info. Freelancer hides
 * owner_id from anonymous calls; with the user's OAuth `token` it may carry `ownerId`.
 * @param {(string|number)[]} ids
 * @returns {Promise<Map<string, { open: boolean, bidCount: number|null, ownerId: number|null, client: import('../client.js').Client|null }>>}
 */
export async function fetchFreelancerStatus(ids, fetchFn = fetch, token = null) {
  const out = new Map();
  if (!ids.length) return out;
  const url = `${BY_ID}?${ids.map((id) => `projects[]=${encodeURIComponent(id)}`).join('&')}&limit=${ids.length}&owner_info=true`;
  const headers = token ? { 'freelancer-oauth-v1': token } : undefined;
  for (const p of (await getJson(url, fetchFn, headers))?.result?.projects ?? []) {
    out.set(String(p.id), {
      open: p.status === 'active' && (p.frontend_project_status ?? 'open') === 'open',
      bidCount: p.bid_stats?.bid_count ?? null,
      ownerId: Number.isInteger(p.owner_id) ? p.owner_id : null,
      client: ownerClient(p),
      // For the bid log: the project as it stands now (all null when the API leaves them out).
      postedAt: p.time_submitted ?? null,
      budgetMin: p.budget?.minimum ?? null,
      budgetMax: p.budget?.maximum ?? null,
      currencyCode: p.currency?.code ?? null,
      avgBid: p.bid_stats?.bid_avg ?? null,
      avgBidUsd: toUsd(p.bid_stats?.bid_avg, p.currency?.exchange_rate ?? null),
    });
  }
  return out;
}

const USERS = 'https://www.freelancer.com/api/users/0.1/users/';

/**
 * A client's record as an employer: verification, account age, reviews and
 * country. The users endpoint answers without a token.
 * @returns {Promise<import('../client.js').Client|null>}
 */
export async function fetchFreelancerClient(ownerId, fetchFn = fetch) {
  const url = `${USERS}?users[]=${encodeURIComponent(ownerId)}&employer_reputation=true&status=true&country_details=true`;
  const u = (await getJson(url, fetchFn))?.result?.users?.[String(ownerId)];
  if (!u) return null;
  const rep = u.employer_reputation?.entire_history ?? {};
  return {
    paymentVerified: u.status?.payment_verified ?? null,
    depositMade: u.status?.deposit_made ?? null,
    identityVerified: u.status?.identity_verified ?? null,
    registeredAt: u.registration_date ?? null,
    reviews: rep.reviews ?? 0,
    rating: rep.overall ?? null,
    completed: rep.complete ?? 0,
    country: u.location?.country?.name ?? null,
  };
}
