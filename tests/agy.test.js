import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGY_DEFAULTS, agyAlive, applyScores, loadQueue, parsePayload, queueJobs, saveQueue, takeFallback } from '../src/agy.js';
import { run } from '../src/main.js';
import { loadConfig, makeJob } from '../src/job.js';
import { loadState, saveState } from '../src/state.js';
import config from '../config.json' with { type: 'json' };
import { fastPoll } from '../worker/index.js';

const NOW = 1794300000;
const NIGHT = Date.UTC(2026, 10, 19, 18, 0) / 1000; // 01:00 GMT+7
const opts = { ...AGY_DEFAULTS, enabled: true };
const fl = (id, extra = {}) => makeJob({ source: 'freelancer', id, title: 'Angular fix', url: `https://f/${id}`, budgetType: 'fixed', budgetMaxUsd: 50, bidCount: 1, postedAt: NOW - 60, description: 'x'.repeat(4000), ...extra });
const hn = (id) => makeJob({ source: 'hn', id, title: 'Angular contract', url: `https://hn/${id}`, postedAt: NOW - 60, description: 'Remote contract Angular role' });

// --- pure functions ---

test('parsePayload keeps only Freelancer keys, integer scores 1-10 and sane hours; bad JSON is null', () => {
  assert.equal(parsePayload('not json'), null);
  assert.equal(parsePayload(''), null);
  const p = parsePayload(JSON.stringify({ aliveAt: NOW, scores: [
    { k: 'freelancer:1', s: 7, h: 4 }, { k: 'freelancer:1', s: 9 }, { k: 'upwork:2', s: 9 }, { k: 'freelancer:3', s: 7.5 },
    { k: 'freelancer:4', s: 11 }, { k: 'freelancer:5', s: 3, h: 'lots', reasonVi: 'free text is dropped' }, { k: 'freelancer:6; rm -rf', s: 8 },
  ] }));
  assert.equal(p.aliveAt, NOW);
  assert.deepEqual(p.scores, [{ key: 'freelancer:1', score: 7, hours: 4 }, { key: 'freelancer:5', score: 3, hours: null }]);
});

test('queueJobs adds each key once, cuts the description and caps the queue', () => {
  const q = { agyAliveAt: 0, jobs: [] };
  queueJobs(q, [fl(1), fl(1), fl(2)], NOW, opts);
  queueJobs(q, [fl(2)], NOW + 60, opts);
  assert.deepEqual(q.jobs.map((e) => [e.job.key, e.queuedAt]), [['freelancer:1', NOW], ['freelancer:2', NOW]]);
  assert.equal(q.jobs[0].job.description.length, 2500);
  queueJobs(q, [fl(3), fl(4)], NOW, { ...opts, maxQueue: 3 });
  assert.deepEqual(q.jobs.map((e) => e.job.key), ['freelancer:2', 'freelancer:3', 'freelancer:4']);
});

test('heartbeat: alive within heartbeatMin, down after, down when never seen', () => {
  assert.equal(agyAlive({ agyAliveAt: 0 }, NOW, opts), false);
  assert.equal(agyAlive({ agyAliveAt: NOW - 15 * 60 }, NOW, opts), true);
  assert.equal(agyAlive({ agyAliveAt: NOW - 15 * 60 - 1 }, NOW, opts), false);
});

test('takeFallback: agy alive takes only jobs past graceMin; agy down takes all; capped; old ones expire', () => {
  const mk = () => ({ agyAliveAt: NOW, jobs: [
    { job: fl(1), queuedAt: NOW - 2 * 60 }, { job: fl(2), queuedAt: NOW - 9 * 60 }, { job: fl(3), queuedAt: NOW - 200 * 60 },
  ] });
  let q = mk();
  let r = takeFallback(q, NOW, opts, true);
  assert.deepEqual(r.jobs.map((j) => j.key), ['freelancer:2']);
  assert.deepEqual(r.expired.map((j) => j.key), ['freelancer:3']);
  assert.deepEqual(q.jobs.map((e) => e.job.key), ['freelancer:1']);
  q = mk();
  r = takeFallback(q, NOW, opts, false);
  assert.deepEqual(r.jobs.map((j) => j.key).sort(), ['freelancer:1', 'freelancer:2']);
  assert.equal(q.jobs.length, 0);
  q = mk();
  r = takeFallback(q, NOW, { ...opts, maxClaudeFallback: 1 }, false);
  assert.equal(r.jobs.length, 1);
  assert.equal(q.jobs.length, 1, 'the rest waits for the next run');
});

test('applyScores removes every scored job (no second scoring), returns >= agyMinScore, ignores unknown keys, clamps the heartbeat', () => {
  const q = { agyAliveAt: 0, jobs: [{ job: fl(1), queuedAt: NOW - 120 }, { job: fl(2), queuedAt: NOW - 120 }, { job: fl(3), queuedAt: NOW - 120 }] };
  const r = applyScores(q, { aliveAt: NOW + 9999, scores: [{ key: 'freelancer:1', score: 6, hours: 3 }, { key: 'freelancer:2', score: 4, hours: null }, { key: 'freelancer:9', score: 9, hours: 1 }] }, NOW, opts);
  assert.deepEqual(r.candidates.map((c) => [c.job.key, c.agyScore]), [['freelancer:1', 6]]);
  assert.equal(r.unknown, 1);
  assert.deepEqual(q.jobs.map((e) => e.job.key), ['freelancer:3']);
  assert.equal(q.agyAliveAt, NOW, 'never in the future');
  assert.match(r.lines[0], /^agyscore 6 3h freelancer:1 wait=2m \| Angular fix \| https:\/\/f\/1$/);
  // A second payload for the same jobs does nothing.
  const again = applyScores(q, { aliveAt: NOW, scores: [{ key: 'freelancer:1', score: 9, hours: 1 }] }, NOW, opts);
  assert.equal(again.candidates.length, 0);
});

test('loadQueue survives a missing or corrupt file; saveQueue round-trips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agyq-'));
  assert.deepEqual(loadQueue(dir), { agyAliveAt: 0, jobs: [] });
  saveQueue(dir, { agyAliveAt: NOW, jobs: [{ job: fl(1), queuedAt: NOW }] });
  assert.equal(loadQueue(dir).jobs[0].job.key, 'freelancer:1');
});

// --- the radar run with agy scoring ---

function setup({ jobs = [], agy = { enabled: true }, queue = null, scores = {}, status = null } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'radar-agy-'));
  saveState(stateDir, { initialized: true, seeded: { freelancer: true, hn: true }, seen: {}, pending: [] });
  if (queue) saveQueue(stateDir, queue);
  const sent = [];
  const calls = [];
  const fetchCalls = [];
  const deps = {
    stateDir, config: { ...loadConfig(), agyScoring: { ...AGY_DEFAULTS, ...agy } }, env: {}, now: NOW,
    fetchAll: async (...args) => { fetchCalls.push(args); return { jobs, errors: [], okSources: ['freelancer', 'hn'] }; },
    scoreJobs: async (list, o) => { calls.push({ keys: list.map((j) => j.key), draftMin: o.draftMin, freelancerDraftMin: o.freelancerDraftMin }); return list.map((j) => ({ key: j.key, score: scores[j.key] ?? 8, reasonVi: 'ok', proposalEn: 'Hi there proposal', bid: { amountUsd: 40, unit: '', hours: 2, days: 1, netUsd: 35, wantUsd: 40, underpaid: false, discounted: false, capped: false } })); },
    freelancerStatus: async (ids) => new Map(ids.map((id) => [String(id), status?.[id] ?? { open: true, bidCount: 2 }])),
    sendMessage: async (text) => { sent.push(text); },
  };
  return { deps, sent, calls, fetchCalls, stateDir };
}
const log = (dir) => readFileSync(join(dir, 'scores.log'), 'utf8');

test('off (default): no pending.json, Claude scores Freelancer jobs as before', async () => {
  const { deps, calls, sent, stateDir } = setup({ jobs: [fl(1)], agy: { enabled: false } });
  await run('poll', deps);
  assert.deepEqual(calls.map((c) => c.keys), [['freelancer:1']]);
  assert.equal(sent.length, 1);
  assert.equal(existsSync(join(stateDir, 'pending.json')), false);
});

test('agy alive: new Freelancer jobs wait in pending.json, other urgent jobs still go to Claude', async () => {
  const { deps, calls, sent, stateDir } = setup({ jobs: [fl(1), hn(2)], queue: { agyAliveAt: NOW - 60, jobs: [] } });
  await run('poll', deps);
  assert.deepEqual(calls.map((c) => c.keys), [['hn:2']]);
  assert.equal(sent.length, 1);
  const q = loadQueue(stateDir);
  assert.deepEqual(q.jobs.map((e) => [e.job.key, e.queuedAt]), [['freelancer:1', NOW]]);
  assert.doesNotMatch(readFileSync(join(stateDir, 'pending.json'), 'utf8'), /Hi there proposal/, 'no proposal in the public branch');
  assert.match(log(stateDir), /run poll agy=alive queued=1 fallback=0\/0 waiting=1 fresh=2/);
});

test('agy down (stale heartbeat): Claude scores new jobs and the waiting ones at once', async () => {
  const { deps, calls, sent, stateDir } = setup({ jobs: [fl(1)], queue: { agyAliveAt: NOW - 16 * 60, jobs: [{ job: fl(5), queuedAt: NOW - 60 }] } });
  await run('poll', deps);
  assert.deepEqual(calls.map((c) => c.keys.sort()), [['freelancer:1', 'freelancer:5']]);
  assert.equal(sent.length, 2);
  assert.equal(loadQueue(stateDir).jobs.length, 0);
  assert.match(log(stateDir), /agy=down queued=0 fallback=1\/1 waiting=0/);
});

test('agy alive but a job waited past graceMin: Claude scores it, re-checked for bid count first', async () => {
  const queue = { agyAliveAt: NOW - 60, jobs: [{ job: fl(5), queuedAt: NOW - 9 * 60 }, { job: fl(6), queuedAt: NOW - 9 * 60 }, { job: fl(7), queuedAt: NOW - 60 }] };
  const { deps, calls, stateDir } = setup({ queue, status: { 6: { open: true, bidCount: 99 } } });
  await run('poll', deps);
  assert.deepEqual(calls.map((c) => c.keys), [['freelancer:5']]);
  assert.deepEqual(loadQueue(stateDir).jobs.map((e) => e.job.key), ['freelancer:7']);
});

test('collect mode fetches Freelancer only and skips board scoring', async () => {
  const { deps, fetchCalls, stateDir } = setup({ jobs: [fl(1)], queue: { agyAliveAt: NOW - 60, jobs: [] } });
  await run('collect', deps);
  assert.deepEqual(fetchCalls[0][5], ['freelancer']);
  assert.match(log(stateDir), /run collect agy=alive queued=1/);
});

test('scored mode: >= 5 re-scored by Claude with proposals, >= freelancerAlertScore (6) alerted with the bid button; below 6 dropped; heartbeat saved', async () => {
  const queue = { agyAliveAt: 0, jobs: [1, 2, 3, 4].map((id) => ({ job: fl(id), queuedAt: NOW - 120 })) };
  const { deps, calls, sent, stateDir } = setup({ queue, scores: { 'freelancer:2': 6, 'freelancer:4': 5 } });
  deps.payload = JSON.stringify({ aliveAt: NOW - 5, scores: [{ k: 'freelancer:1', s: 7, h: 3 }, { k: 'freelancer:2', s: 6, h: 2 }, { k: 'freelancer:3', s: 4, h: 2 }, { k: 'freelancer:4', s: 5, h: 2 }] });
  await run('scored', deps);
  assert.deepEqual(calls, [{ keys: ['freelancer:1', 'freelancer:2', 'freelancer:4'], draftMin: deps.config.alertScore, freelancerDraftMin: deps.config.freelancerAlertScore }]);
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /https:\/\/f\/1/);
  assert.match(sent[1].text, /https:\/\/f\/2/);
  assert.ok(sent[0].buttons.length && sent[1].buttons.length, 'both 7+ and 6 alerts have the ✅ Bid button');
  const q = loadQueue(stateDir);
  assert.equal(q.jobs.length, 0);
  assert.equal(q.agyAliveAt, NOW - 5);
  const l = log(stateDir);
  assert.match(l, /agyscore 4 2h freelancer:3/);
  assert.match(l, /run scored scores=4 known=4 unknown=0 candidates=3 open=3 alerts=2/);
  assert.doesNotMatch(readFileSync(join(stateDir, 'pending.json'), 'utf8') + readFileSync(join(stateDir, 'state.json'), 'utf8'), /Hi there proposal/);
});

test('scored mode drops candidates that closed or passed the bid limit before Claude', async () => {
  const queue = { agyAliveAt: 0, jobs: [1, 2].map((id) => ({ job: fl(id), queuedAt: NOW - 120 })) };
  const { deps, calls, sent } = setup({ queue, status: { 1: { open: false }, 2: { open: true, bidCount: 40 } } });
  deps.payload = JSON.stringify({ aliveAt: NOW, scores: [{ k: 'freelancer:1', s: 9 }, { k: 'freelancer:2', s: 9 }] });
  await run('scored', deps);
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
});

test('scored mode in quiet hours: Claude scores without proposals and holds >= 7 for the morning', async () => {
  const queue = { agyAliveAt: 0, jobs: [{ job: fl(1, { postedAt: NIGHT - 60 }), queuedAt: NIGHT - 120 }] };
  const { deps, calls, sent, stateDir } = setup({ queue });
  deps.now = NIGHT;
  deps.payload = JSON.stringify({ aliveAt: NIGHT, scores: [{ k: 'freelancer:1', s: 8 }] });
  await run('scored', deps);
  assert.equal(sent.length, 0);
  assert.equal(calls[0].draftMin, 11);
  assert.deepEqual(loadState(stateDir).nightAlerts.map((h) => h.job.key), ['freelancer:1']);
});

test('scored mode: bad payload or scoring off changes nothing and never crashes', async () => {
  const { deps, calls, sent, stateDir } = setup({ queue: { agyAliveAt: 0, jobs: [{ job: fl(1), queuedAt: NOW }] } });
  deps.payload = '{oops';
  await run('scored', deps);
  assert.match(log(stateDir), /run scored bad payload/);
  const off = setup({ agy: { enabled: false } });
  off.deps.payload = JSON.stringify({ aliveAt: NOW, scores: [{ k: 'freelancer:1', s: 9 }] });
  await run('scored', off.deps);
  assert.match(log(off.stateDir), /run scored off/);
  assert.equal(existsSync(join(off.stateDir, 'pending.json')), false);
  assert.equal(calls.length + sent.length + off.calls.length + off.sent.length, 0);
});

test('shadow: Claude scores as before, a copy waits for agy, agy scores are only logged', async () => {
  const { deps, calls, sent, stateDir } = setup({ jobs: [fl(1)], agy: { enabled: false, shadow: true } });
  await run('poll', deps);
  assert.deepEqual(calls.map((c) => c.keys), [['freelancer:1']]);
  assert.equal(sent.length, 1);
  assert.equal(loadQueue(stateDir).jobs.length, 1);
  deps.payload = JSON.stringify({ aliveAt: NOW, scores: [{ k: 'freelancer:1', s: 9, h: 2 }] });
  await run('scored', deps);
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 1);
  assert.match(log(stateDir), /agyscore 9 2h freelancer:1[\s\S]*run scored shadow scores=1 known=1/);
});

// --- Worker ---

const kv = () => { const data = {}; return { data, get: async (k) => data[k] ?? null, put: async (k, v) => { data[k] = v; } }; };
const project = (id) => ({ id, title: 'Angular dashboard fix', seo_url: `angular/fix-${id}`, type: 'fixed', budget: { minimum: 30, maximum: 100 }, currency: { code: 'USD', exchange_rate: 1 }, preview_description: 'Fix charts', bid_stats: { bid_count: 1 }, time_submitted: NOW - 60, jobs: [{ name: 'Angular' }] });

test('Worker: with agy scoring on, dispatches collect at most every collectMinDispatchMin', async () => {
  const saved = config.agyScoring;
  config.agyScoring = { ...saved, enabled: true, collectMinDispatchMin: 6 };
  try {
    const bodies = [];
    const fetchFn = async (url, init = {}) => {
      if (url.includes('api.github.com')) { bodies.push(JSON.parse(init.body)); return { ok: true, status: 204 }; }
      return { ok: true, status: 200, json: async () => ({ result: { projects: [project(bodies.length + 1)] } }) };
    };
    const e = { RADAR_KV: kv(), GH_REPO: 'me/job-radar', GH_DISPATCH_TOKEN: 'GH' };
    assert.equal(await fastPoll(e, fetchFn, NOW), 1);
    assert.deepEqual(bodies[0].inputs, { mode: 'collect' });
    assert.equal(await fastPoll(e, fetchFn, NOW + 5 * 60), 0);
    assert.equal(await fastPoll(e, fetchFn, NOW + 6 * 60), 1);
  } finally {
    config.agyScoring = saved;
  }
});
