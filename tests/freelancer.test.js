import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseFreelancer, fetchFreelancer } from '../src/sources/freelancer.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/freelancer.json', import.meta.url)));
const config = { freelancerQueries: ['angular', 'docker'] };
const okResponse = (body) => ({ ok: true, status: 200, json: async () => body });

test('converts a non-USD budget with exchange_rate', () => {
  const [inr] = parseFreelancer(fixture);
  assert.equal(inr.key, 'freelancer:40816417');
  assert.equal(inr.budgetMaxUsd, 1061.8);
  assert.equal(inr.budgetMinUsd, 132.73);
  assert.equal(inr.url, 'https://www.freelancer.com/projects/angular/Angular-dashboard-fix');
  assert.equal(inr.bidCount, 6);
  assert.equal(inr.postedAt, 1794564778);
  assert.deepEqual(inr.tags, ['Angular', 'TypeScript']);
});

test('is_escrow_project marks the job; anything else does not', () => {
  const [a, b] = parseFreelancer({ result: { projects: [{ ...fixture.result.projects[0], is_escrow_project: true }, fixture.result.projects[0]] } });
  assert.equal(a.escrow, true);
  assert.equal(b.escrow, false);
});

test('hourly job keeps type and falls back to preview_description', () => {
  const hourly = parseFreelancer(fixture)[1];
  assert.equal(hourly.budgetType, 'hourly');
  assert.equal(hourly.budgetMaxUsd, 25);
  assert.equal(hourly.description, 'Build an ASP.NET Core API');
});

test('missing exchange_rate gives null budget', () => {
  const eur = parseFreelancer(fixture)[2];
  assert.equal(eur.budgetMaxUsd, null);
  assert.equal(eur.budgetMinUsd, null);
});

test('the same project from two queries is returned once', async () => {
  const fetchFn = async () => okResponse(fixture);
  const jobs = await fetchFreelancer(config, fetchFn);
  assert.equal(jobs.length, 3);
});

test('a failing query does not stop the others', async () => {
  const fetchFn = async (url) => {
    if (url.includes('query=angular')) throw new Error('boom');
    return okResponse(fixture);
  };
  const jobs = await fetchFreelancer(config, fetchFn);
  assert.equal(jobs.length, 3);
});

test('all queries failing rejects so the source is reported', async () => {
  const fetchFn = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(fetchFreelancer(config, fetchFn), /403/);
});

test('requests send a User-Agent and a timeout', async () => {
  let init;
  await fetchFreelancer({ freelancerQueries: ['angular'] }, async (url, i) => { init = i; return okResponse(fixture); });
  assert.match(init.headers['User-Agent'], /job-radar/);
  assert.ok(init.signal);
});

test('the Worker can ask for fewer, shorter projects', async () => {
  let url;
  await fetchFreelancer({ freelancerQueries: ['angular'] }, async (u) => { url = u; return okResponse(fixture); }, { limit: 10, full: false });
  assert.match(url, /limit=10&full_description=false/);
});

test('owner_info becomes the client record; every query asks for it', async () => {
  const { ownerClient } = await import('../src/sources/freelancer.js');
  const p = { owner_info: { country: { name: 'India' }, registration_date: 100, status: { payment_verified: false, deposit_made: false, identity_verified: false }, reputation: { entire_history: { overall: 4.5, reviews: 3, complete: 4 } } } };
  assert.deepEqual(ownerClient(p), { paymentVerified: false, depositMade: false, identityVerified: false, registeredAt: 100, reviews: 3, rating: 4.5, completed: 4, country: 'India' });
  assert.equal(ownerClient({}), null);
  let url;
  await fetchFreelancer({ freelancerQueries: ['angular'] }, async (u) => { url = u; return okResponse(fixture); });
  assert.match(url, /owner_info=true/);
});

test('the average bid is read in project currency and USD (null when missing)', async () => {
  const { parseFreelancer } = await import('../src/sources/freelancer.js');
  const p = (bid_stats) => ({ id: 1, seo_url: 'a/b', title: 't', bid_stats, currency: { code: 'EUR', exchange_rate: 1.1 }, budget: { minimum: 10, maximum: 100 } });
  const [a] = parseFreelancer({ result: { projects: [p({ bid_count: 3, bid_avg: 50 })] } });
  assert.equal(a.avgBid, 50);
  assert.equal(a.avgBidUsd, 55);
  const [b] = parseFreelancer({ result: { projects: [p({ bid_count: 0 })] } });
  assert.equal(b.avgBid, null);
  assert.equal(b.avgBidUsd, null);
});

test('upgrades and hireme are mapped when present, null when missing; queries ask for upgrade_details', async () => {
  const base = fixture.result.projects[0];
  const [withUpgrades, withHireme, plain] = parseFreelancer({
    result: {
      projects: [
        { ...base, upgrades: { pf_only: true, qualified: false, NDA: true, sealed: true, nonpublic: false, featured: true, recruiter: false }, hireme: false },
        { ...base, hireme: true },
        base,
      ],
    },
  });
  assert.deepEqual(withUpgrades.upgrades, {
    pfOnly: true, qualified: false, nda: true, sealed: true, nonpublic: false, featured: true, recruiter: false, hireme: false,
  });
  assert.equal(withHireme.upgrades?.hireme, true);
  assert.equal(withHireme.upgrades?.pfOnly, false);
  assert.equal(plain.upgrades, null);

  let url;
  await fetchFreelancer({ freelancerQueries: ['angular'] }, async (u) => { url = u; return okResponse(fixture); });
  assert.match(url, /upgrade_details=true/);
});
