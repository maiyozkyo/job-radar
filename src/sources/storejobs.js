import { makeJob } from '../job.js';
import { getText } from './http.js';

// StoreJobs.dev robots.txt advertises https://storejobs.dev/shopify.txt;
// Terms §05 forbids scraping that degrades performance or copies the database,
// so poll only shopify.txt at most once every 3 hours (see RATE_LIMITS in index.js)
// and never fetch individual job .txt pages here.
const FEED = 'https://storejobs.dev/shopify.txt';

const LINE_RE = /^- \[(.+?)\]\((https:\/\/storejobs\.dev\/jobs\/([^)\s]+?)(?:\.txt)?)\):\s*(.+)$/;
const FLEXIBLE_TYPE = /\b(contract|freelance|part[\s-]?time|temporary)\b/i;
const WORLDWIDE_REMOTE = /^remote(?:\s*\(\s*(?:worldwide|global|anywhere(?:\s+in\s+the\s+world)?)\s*\))?$/i;

function splitTitleCompany(raw) {
  const idx = raw.lastIndexOf(' at ');
  if (idx <= 0) return { title: raw.trim(), company: '' };
  return { title: raw.slice(0, idx).trim(), company: raw.slice(idx + 4).trim() };
}

/**
 * Parses StoreJobs.dev `shopify.txt` markdown listings into normalized Jobs.
 * Keeps only Contract/Freelance/Part-Time/Temporary roles with Worldwide or
 * unrestricted Remote workplace; drops Full-Time and region-restricted remote.
 */
export function parseStorejobs(text = '') {
  const jobs = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(LINE_RE);
    if (!m) continue;
    const [, rawTitle, rawUrl, slug, meta] = m;
    const parts = meta.split(' · ').map((s) => s.trim()).filter(Boolean);
    const workplace = parts[0] ?? '';
    const employmentType = parts[1] ?? '';
    if (!WORLDWIDE_REMOTE.test(workplace)) continue;
    if (!FLEXIBLE_TYPE.test(employmentType)) continue;

    const tags = [];
    const rest = [];
    for (const part of parts.slice(2)) {
      if (part.startsWith('#')) tags.push(part.slice(1).toLowerCase());
      else rest.push(part);
    }
    const salary = rest.join(' · ');
    const { title, company } = splitTitleCompany(rawTitle);
    const url = rawUrl.replace(/\.txt$/i, '');

    jobs.push(makeJob({
      source: 'storejobs',
      id: slug,
      url,
      title: company ? `${company}: ${title}` : title,
      company,
      description: salary ? `Salary: ${salary}` : '',
      budgetType: salary ? 'salary' : 'unknown',
      location: workplace || null,
      employmentType: employmentType || null,
      postedAt: 0,
      tags,
    }));
  }
  return jobs;
}

export async function fetchStorejobs(fetchFn = fetch) {
  return parseStorejobs(await getText(FEED, fetchFn));
}
