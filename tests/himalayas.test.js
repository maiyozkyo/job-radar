import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HIMALAYAS_QUERIES,
  buildHimalayasUrl,
  dedupeHimalayas,
  fetchHimalayas,
  parseHimalayas,
} from '../src/sources/himalayas.js';
import { fetchAll } from '../src/sources/index.js';

function ok(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function fail(status) {
  return { ok: false, status, json: async () => ({}), text: async () => '' };
}

const rawJob = (id, title, { companyName = 'Acme', pubDate = 1000, employmentType = 'Contractor' } = {}) => ({
  guid: `https://himalayas.app/companies/${companyName.toLowerCase()}/jobs/${id}`,
  applicationLink: `https://himalayas.app/apply/${id}`,
  title,
  companyName,
  description: `<p>${title}</p>`,
  employmentType,
  pubDate,
  categories: ['Engineering'],
});

test('Himalayas: builds search URL with expected query params and encoding', async () => {
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(url);
    return ok({ jobs: [] });
  };
  await fetchHimalayas({ himalayasQueries: ['c#', 'api integration'] }, fetchFn, { delayMs: 0 });
  assert.deepEqual(seen, [
    'https://himalayas.app/jobs/api/search?q=c%23&worldwide=true&sort=recent&ai_training=hide&employment_type=Contractor,Part%20Time',
    'https://himalayas.app/jobs/api/search?q=api%20integration&worldwide=true&sort=recent&ai_training=hide&employment_type=Contractor,Part%20Time',
  ]);
  assert.equal(buildHimalayasUrl('.net'), 'https://himalayas.app/jobs/api/search?q=.net&worldwide=true&sort=recent&ai_training=hide&employment_type=Contractor,Part%20Time');
});

test('Himalayas: deduplicates by guid across queries', async () => {
  const shared = rawJob('same-1', 'Shopify Dev', { pubDate: 2000 });
  const sharedNewer = rawJob('same-1', 'Shopify Dev', { pubDate: 3000 });
  const other = rawJob('other-2', 'Laravel Dev', { companyName: 'Beta', pubDate: 1500 });
  const fetchFn = async (url) => {
    if (url.includes('q=shopify')) return ok({ jobs: [shared] });
    return ok({ jobs: [sharedNewer, other] });
  };
  const jobs = await fetchHimalayas({ himalayasQueries: ['shopify', 'laravel'] }, fetchFn, { delayMs: 0 });
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].id, shared.guid);
  assert.equal(jobs[0].postedAt, 3000);
  assert.equal(jobs[1].id, other.guid);
});

test('Himalayas: caps same-company and same-title-head series to 2 newest jobs', () => {
  const parsed = parseHimalayas({
    jobs: [
      rawJob('1', 'QA Tester (USA)', { companyName: 'CloneCo', pubDate: 100 }),
      rawJob('2', 'QA Tester (UK)', { companyName: 'CloneCo', pubDate: 400 }),
      rawJob('3', 'QA Tester, Canada', { companyName: 'CloneCo', pubDate: 300 }),
      rawJob('4', 'QA Tester [APAC]', { companyName: 'CloneCo', pubDate: 200 }),
      rawJob('5', 'QA Tester (USA)', { companyName: 'OtherCo', pubDate: 150 }),
      rawJob('6', 'Senior Developer (USA)', { companyName: 'CloneCo', pubDate: 120 }),
    ],
  });
  const deduped = dedupeHimalayas(parsed);
  assert.deepEqual(deduped.map((j) => j.id), [
    rawJob('2', '', { companyName: 'CloneCo' }).guid,
    rawJob('3', '', { companyName: 'CloneCo' }).guid,
    rawJob('5', '', { companyName: 'OtherCo' }).guid,
    rawJob('6', '', { companyName: 'CloneCo' }).guid,
  ]);
});

test('Himalayas: stops remaining queries on 429 and keeps already-fetched jobs', async () => {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.includes('q=shopify')) return ok({ jobs: [rawJob('1', 'Shopify Dev')] });
    if (url.includes('q=angular')) return fail(429);
    return ok({ jobs: [rawJob('3', 'Laravel Dev')] });
  };
  const jobs = await fetchHimalayas({ himalayasQueries: ['shopify', 'angular', 'laravel'] }, fetchFn, { delayMs: 0 });
  assert.equal(calls.length, 2);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Acme: Shopify Dev');
});

test('Himalayas: skips a single failing query and throws only if all fail', async () => {
  const fetchPartial = async (url) => {
    if (url.includes('q=shopify')) return fail(500);
    return ok({ jobs: [rawJob('2', 'Angular Dev')] });
  };
  const jobs = await fetchHimalayas({ himalayasQueries: ['shopify', 'angular'] }, fetchPartial, { delayMs: 0 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Acme: Angular Dev');

  const fetchAllFail = async () => fail(503);
  await assert.rejects(
    () => fetchHimalayas({ himalayasQueries: ['shopify', 'angular'] }, fetchAllFail, { delayMs: 0 }),
    /HTTP 503/,
  );
});

test('Himalayas: falls back to DEFAULT_HIMALAYAS_QUERIES when config lacks himalayasQueries', async () => {
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(decodeURIComponent(new URL(url).searchParams.get('q')));
    return ok({ jobs: [] });
  };
  await fetchHimalayas({}, fetchFn, { delayMs: 0 });
  assert.deepEqual(seen, DEFAULT_HIMALAYAS_QUERIES);
  assert.equal(DEFAULT_HIMALAYAS_QUERIES.length, 15);
});

test('fetchAll: Himalayas is rate-limited to once every 60 minutes', async () => {
  const NOW = 1794300000;
  const ask = async (ago) => {
    const calls = [];
    const fetchFn = async (url) => {
      calls.push(url);
      return ok({ jobs: [] });
    };
    const lastFetch = { himalayas: NOW - ago };
    await fetchAll(
      { himalayasQueries: ['shopify'], disabledSources: ['freelancer', 'hn', 'wwr', 'remoteok', 'remotive', 'jobicy', 'storejobs', 'workingnomads', 'qaanywhere', 'freelancermap', 'freelancerviet', 'vlance'] },
      fetchFn,
      NOW,
      lastFetch,
    );
    return { called: calls.some((u) => u.includes('himalayas.app')), updatedAt: lastFetch.himalayas };
  };
  assert.deepEqual(await ask(60 * 60 - 1), { called: false, updatedAt: NOW - 3599 });
  assert.deepEqual(await ask(60 * 60), { called: true, updatedAt: NOW });
});
