import { makeJob } from '../job.js';
import { getJson, htmlToText } from './http.js';

// Working Nomads robots.txt allows `/` and exposes https://www.workingnomads.com/api/exposed_jobs/;
// Terms §3.1 forbids reselling/sharing paid accounts or building a competitive product.
// Poll at most once every 3 hours (see RATE_LIMITS in index.js).
const API = 'https://www.workingnomads.com/api/exposed_jobs/';
const EXCLUDED_COMPANIES = /lemon\.io|proxify/i;

/**
 * Parses Working Nomads exposed_jobs JSON into normalized Jobs.
 * Drops listings from excluded agencies (lemon.io, Proxify).
 */
export function parseWorkingNomads(body) {
  if (!Array.isArray(body)) return [];
  return body
    .filter((j) => j && j.url && j.title && !EXCLUDED_COMPANIES.test(j.company_name ?? ''))
    .map((j) => {
      const tags = String(j.tags ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (j.category_name) tags.push(String(j.category_name).trim());
      return makeJob({
        source: 'workingnomads',
        id: j.url,
        url: j.url,
        title: `${j.company_name ? `${j.company_name}: ` : ''}${j.title}`,
        description: htmlToText(j.description),
        budgetType: 'salary',
        location: j.location ? String(j.location).trim() : null,
        postedAt: Math.floor(Date.parse(j.pub_date) / 1000) || 0,
        tags: [...new Set(tags)],
      });
    });
}

export async function fetchWorkingNomads(fetchFn = fetch) {
  return parseWorkingNomads(await getJson(API, fetchFn));
}
