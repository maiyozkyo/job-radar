import { XMLParser } from 'fast-xml-parser';
import { makeJob } from '../job.js';
import { getText, htmlToText } from './http.js';

// QAAnywhere robots.txt has `Allow: /` and Terms of Use have no restriction on RSS/bot reads.
// Poll at most once every 3 hours (see RATE_LIMITS in index.js).
const FEED = 'https://qaanywhere.com/feed.xml';

/**
 * Extracts structured metadata from QAAnywhere's RSS description prefix:
 * `<Company> · <Location> · <EmploymentType> [· <Salary>] — <Body>`.
 */
function parseMeta(desc) {
  const dashIdx = desc.indexOf(' — ');
  if (dashIdx <= 0) return { location: null, employmentType: null };
  const parts = desc.slice(0, dashIdx).split(' · ').map((s) => s.trim()).filter(Boolean);
  return {
    location: parts[1] || null,
    employmentType: parts[2] || null,
  };
}

/**
 * Parses QAAnywhere RSS XML into normalized Jobs.
 */
export function parseQaAnywhere(xml) {
  const doc = new XMLParser({ ignoreAttributes: true }).parse(xml);
  const items = [doc?.rss?.channel?.item ?? []].flat().filter((it) => it && (it.link || it.guid));
  return items.map((it) => {
    const id = String(it.guid?.['#text'] ?? it.guid ?? it.link);
    const description = htmlToText(it.description);
    const { location, employmentType } = parseMeta(description);
    return makeJob({
      source: 'qaanywhere',
      id,
      url: String(it.link ?? id),
      title: String(it.title ?? ''),
      description,
      budgetType: 'salary',
      location,
      employmentType,
      postedAt: Math.floor(Date.parse(it.pubDate) / 1000) || 0,
      tags: [it.category].flat().filter(Boolean).map(String),
    });
  });
}

export async function fetchQaAnywhere(fetchFn = fetch) {
  return parseQaAnywhere(await getText(FEED, fetchFn));
}
