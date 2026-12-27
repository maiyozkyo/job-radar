import { makeJob } from '../job.js';
import { getText, htmlToText } from './http.js';

// Freelancermap robots.txt allows `/` (`User-agent: * / Disallow:`);
// Terms §4.1a forbids overloading infrastructure and §4.5 limits use to own purposes.
// Poll only the 100%-remote IT/Development list page at most once every 3 hours (see RATE_LIMITS in index.js),
// and never fetch individual `/project/<slug>` detail pages.
export const LIST_URL = 'https://www.freelancermap.com/projects?remoteInPercent%5B0%5D=100&categories%5B0%5D=1&categories%5B1%5D=11';
const BASE_URL = 'https://www.freelancermap.com';

const PROJECT_SEARCH_RE = /<script[^>]*data-component-name="ProjectSearch"[^>]*>([\s\S]*?)<\/script>/i;

// Drops projects that require German or are written in German (owner accepts English-only projects).
const GERMAN_REQUIRED_RE = /\b(?:deutsch\s*(?:kenntnisse|sprachig|erforderlich|vorausgesetzt|zwingend|muss|c1|c2|\(flie(?:ss|ß)end\)|:\s*(?:flie(?:ss|ß)end|sehr\s+gut|muttersprache|c1|c2))|(?:sehr\s+gute|flie(?:ss|ß)ende?|verhandlungssichere?|gute|muttersprach(?:e|lich(?:e[rs]?)?))\s+deutsch(?:kenntnisse)?|(?:fluent|native|business|good|proficiency\s+in|mandatory|required|must\s+(?:speak|know)|c1|c2)\s+(?:in\s+)?german|german\s+(?:language\s+)?(?:required|mandatory|needed|must|only|c1|c2|fluent|native)|(?:sprache|projektsprache|language)\s*:\s*(?:deutsch|german)|only\s+german|german\s+speakers?\s+only|deutschsprachig)\b/i;
const GERMAN_WORDS_RE = /\b(?:wir|unsere[rnms]?|ihre[rnms]?|gesucht|aufgaben|anforderungen|kenntnisse|erfahrung|projektsprache|stundensatz|ab\s+sofort|sowie|und|oder|für|mit|bei|zur|zum|eine[rsmn]?|wird|werden|können|sollten)\b/gi;

/**
 * Returns true if the project title or description is written in German
 * or explicitly requires German language proficiency.
 */
export function isGermanOnly(title = '', description = '') {
  const text = `${title}\n${description}`;
  if (GERMAN_REQUIRED_RE.test(text)) return true;
  const distinctGermanWords = new Set(text.toLowerCase().match(GERMAN_WORDS_RE) ?? []);
  return distinctGermanWords.size >= 3;
}

function mapEmploymentType(project) {
  if (project.contractType === 'CONTRACT' || project.projectContractType?.type === 'contracting') {
    return 'Contract';
  }
  if (project.contractType === 'PERMANENT') return 'Full-time';
  return null;
}

function mapLocation(project) {
  if (project.projectContractType?.remoteInPercent === 100) return 'Remote';
  const parts = [project.city, project.country?.nameEn || project.country?.name]
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/**
 * Parses Freelancermap project search HTML (via the embedded ProjectSearch JSON state)
 * into normalized Jobs, dropping German-only listings.
 */
export function parseFreelancermap(html = '') {
  const match = String(html).match(PROJECT_SEARCH_RE);
  if (!match) return [];

  let projects;
  try {
    const data = JSON.parse(match[1]);
    projects = data?.initialState?.result?.projects;
  } catch {
    return [];
  }
  if (!Array.isArray(projects)) return [];

  const jobs = [];
  for (const p of projects) {
    if (!p || !p.title) continue;
    const rawLink = typeof p.links?.project === 'string' ? p.links.project : '';
    const slug = p.slug || (rawLink.startsWith('/project/') ? rawLink.slice('/project/'.length) : '');
    if (!slug) continue;

    const rawTitle = String(p.title).trim();
    const description = htmlToText(p.description ?? '');
    if (isGermanOnly(rawTitle, description)) continue;

    const company = p.company ? String(p.company).trim() : '';
    const url = `${BASE_URL}${rawLink.startsWith('/project/') ? rawLink : `/project/${slug}`}`;
    const postedAt = Math.floor(Date.parse(p.created) / 1000) || (Number(p.updated) || 0);
    const skills = Array.isArray(p.skills)
      ? p.skills.map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean).map(String)
      : [];
    const tags = [...new Set([...skills, p.industry?.nameEn].filter(Boolean).map((t) => String(t).trim()))];

    jobs.push(makeJob({
      source: 'freelancermap',
      id: slug,
      url,
      title: company ? `${company}: ${rawTitle}` : rawTitle,
      company,
      description,
      budgetType: 'unknown',
      location: mapLocation(p),
      employmentType: mapEmploymentType(p),
      postedAt,
      tags,
    }));
  }
  return jobs;
}

export async function fetchFreelancermap(fetchFn = fetch) {
  return parseFreelancermap(await getText(LIST_URL, fetchFn));
}
