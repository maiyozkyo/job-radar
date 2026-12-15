import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, dropBySource, freelancerDropLines } from '../src/main.js';
import { loadConfig, makeJob } from '../src/job.js';
import { appendLog, loadState, saveState } from '../src/state.js';

const config = loadConfig();
// These tests cover the plain Claude path; agy scoring has its own tests (tests/agy.test.js).
config.agyScoring = { ...config.agyScoring, enabled: false };
const NOW = 1794300000;
const urgent = (id) => makeJob({ source: 'freelancer', id, title: 'Angular fix', url: `https://f/${id}`, budgetType: 'fixed', budgetMaxUsd: 50, bidCount: 1 });
const board = (id) => makeJob({ source: 'remoteok', id, title: 'Contract Angular dev', url: `https://r/${id}`, location: 'Worldwide' });

function setup({ jobs = [], errors = [], initialized = true, pending = [], scores = {}, scoreFails = false, sendFails = false } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'radar-'));
  if (initialized) saveState(stateDir, { initialized: true, seeded: { freelancer: true, hn: true, wwr: true, remoteok: true, himalayas: true }, seen: {}, pending });
  const sent = [];
  const deps = {
    stateDir, config, env: {}, now: NOW,
    fetchAll: async () => ({ jobs, errors, okSources: ['freelancer', 'hn', 'wwr', 'remoteok', 'himalayas'] }),
    scoreJobs: async (list) => {
      if (scoreFails) throw new Error('token expired');
      return list.map((j) => ({ key: j.key, score: scores[j.key] ?? 8, reasonVi: 'ok', proposalEn: 'Hi' }));
    },
    sendMessage: async (text) => { if (sendFails) throw new Error('telegram down'); sent.push(text); },
  };
  return { deps, sent, stateDir };
}

test('first run sends only the start message and initializes state', async () => {
  const { deps, sent, stateDir } = setup({ initialized: false, jobs: [urgent(1), urgent(2)] });
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /✅ Job radar đã chạy lần đầu/);
  assert.equal(loadState(stateDir).initialized, true);
});

test('urgent job scored 8 is alerted, scored 5 is not', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1), urgent(2)], scores: { 'freelancer:2': 5 } });
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].html, true);
  assert.match(sent[0].text, /https:\/\/f\/1/);
});

test('Claude failure sends every kept urgent job in one warning message', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1), urgent(2)], scoreFails: true });
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /⚠️ Claude lỗi/);
  assert.match(sent[0], /https:\/\/f\/1/);
  assert.match(sent[0], /https:\/\/f\/2/);
});

test('a job Claude skipped is sent unscored, not lost', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1)] });
  deps.scoreJobs = async (list) => list.map(() => null);
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /https:\/\/f\/1/);
});

test('digest keeps pending when Claude fails', async () => {
  const { deps, sent, stateDir } = setup({ pending: [board(1)], scoreFails: true });
  await run('digest', deps);
  assert.equal(loadState(stateDir).pending.length, 1);
  assert.match(sent[0], /Claude lỗi/);
});

test('board job scored 8 is alerted at poll time, without bid buttons, and not again in the digest', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [board(1), board(2)], scores: { 'remoteok:2': 6 } });
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].html, true);
  assert.match(sent[0].text, /https:\/\/r\/1/);
  assert.match(sent[0].text, /\[remoteok\]/);
  assert.deepEqual(sent[0].buttons, []);
  // Scored 6: dropped, as the digest would not show it either.
  assert.equal(loadState(stateDir).pending.length, 0);
  await run('digest', deps);
  assert.equal(sent.length, 1);
});

test('urgent and board jobs are scored in one Claude call', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1), board(1)] });
  const calls = [];
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list, opts) => { calls.push({ keys: list.map((j) => j.key), draftMin: opts.draftMin }); return score(list); };
  await run('poll', deps);
  assert.deepEqual(calls, [{ keys: ['freelancer:1', 'remoteok:1'], draftMin: config.alertScore }]);
  assert.equal(sent.length, 2);
});

test('poll scores at most 15 board jobs, newest first; the rest wait in pending', async () => {
  const jobs = Array.from({ length: 20 }, (_, i) => ({ ...board(i + 1), postedAt: NOW - (20 - i) * 60 }));
  const { deps, stateDir } = setup({ jobs, scores: Object.fromEntries(jobs.map((j) => [j.key, 3])) });
  const scored = [];
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list) => { scored.push(...list.map((j) => j.key)); return score(list); };
  await run('poll', deps);
  assert.equal(scored.length, 15);
  assert.ok(scored.includes('remoteok:20') && !scored.includes('remoteok:5'));
  assert.deepEqual(loadState(stateDir).pending.map((j) => j.key).sort(), ['remoteok:1', 'remoteok:2', 'remoteok:3', 'remoteok:4', 'remoteok:5']);
  scored.length = 0;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: [] });
  await run('poll', deps);
  assert.equal(scored.length, 5);
  assert.equal(loadState(stateDir).pending.length, 0);
});

test('board jobs Claude could not score go to the digest, and later polls do not retry them', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [urgent(1), board(1)], scoreFails: true });
  await run('poll', deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /https:\/\/f\/1/);
  assert.doesNotMatch(sent[0], /https:\/\/r\/1/);
  assert.deepEqual(loadState(stateDir).pending.map((j) => [j.key, j.polled]), [['remoteok:1', true]]);

  let calls = 0;
  deps.scoreJobs = async (list) => { calls += 1; return list.map((j) => ({ key: j.key, score: 9, reasonVi: 'ok', proposalEn: 'Hi' })); };
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: [] });
  await run('poll', deps);
  assert.equal(calls, 0);
  await run('digest', deps);
  assert.equal(calls, 1);
  assert.match(sent.at(-1), /https:\/\/r\/1/);
  assert.equal(loadState(stateDir).pending.length, 0);
});

test('the same job is not alerted twice across runs', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1)] });
  await run('poll', deps);
  await run('poll', deps);
  assert.equal(sent.length, 1);
});

test('source errors ride on the first alert', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1)], errors: ['remoteok: HTTP 403'] });
  await run('poll', deps);
  assert.match(sent[0], /remoteok: HTTP 403/);
});

test('digest sends only good jobs and clears pending', async () => {
  const { deps, sent, stateDir } = setup({ pending: [board(1), board(2)], scores: { 'remoteok:1': 9, 'remoteok:2': 5 } });
  await run('digest', deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /https:\/\/r\/1/);
  assert.doesNotMatch(sent[0], /https:\/\/r\/2/);
  assert.equal(loadState(stateDir).pending.length, 0);
});

test('digest keeps pending when Telegram fails', async () => {
  const { deps, stateDir } = setup({ pending: [board(1)], sendFails: true });
  await assert.rejects(run('digest', deps), /telegram down/);
  assert.equal(loadState(stateDir).pending.length, 1);
});

test('digest with nothing pending sends nothing', async () => {
  const { deps, sent } = setup();
  await run('digest', deps);
  assert.equal(sent.length, 0);
});

test('poll passes the saved rate-limit times to fetchAll and keeps the updated ones', async () => {
  const { deps, stateDir } = setup({ jobs: [] });
  const s = loadState(stateDir);
  s.lastFetch = { remotive: NOW - 60 };
  saveState(stateDir, s);
  let seen;
  deps.fetchAll = async (cfg, fetchFn, now, lastFetch) => {
    seen = { ...lastFetch };
    lastFetch.jobicy = now;
    return { jobs: [], errors: [], okSources: ['jobicy'] };
  };
  await run('poll', deps);
  assert.deepEqual(seen, { remotive: NOW - 60 });
  assert.deepEqual(loadState(stateDir).lastFetch, { remotive: NOW - 60, jobicy: NOW });
});

test('scores are logged with key and title, proposals are not', async () => {
  const { deps } = setup({ jobs: [urgent(1)] });
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  try { await run('poll', deps); } finally { console.log = orig; }
  const line = lines.find((l) => l.startsWith('score '));
  assert.match(line, /^score 8 - freelancer:1 \| Angular fix \| https:\/\/f\/1$/);
  assert.ok(!lines.some((l) => l.includes('Hi')), 'proposal text leaked into the log');
});

test('poll writes each score and a run summary with drop reasons to scores.log', async () => {
  const offStack = makeJob({ source: 'freelancer', id: 9, title: 'Cooking recipes', url: 'https://f/9', budgetType: 'fixed', budgetMaxUsd: 50, bidCount: 1 });
  const { deps, stateDir } = setup({ jobs: [urgent(1), urgent(2), offStack], scores: { 'freelancer:2': 5 } });
  await run('poll', deps);
  const lines = readFileSync(join(stateDir, 'scores.log'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^2026-\d\d-\d\dT\d\d:\d\dZ score 8 - freelancer:1 \| Angular fix \| https:\/\/f\/1$/);
  assert.match(lines[1], /score 5 - freelancer:2/);
  assert.match(lines[2], /run poll fresh=3 kept=2 night=0 held=0 boards=0 scored=2 unscored=0 alerts=1 sent=1 dropped: not in Freelancer stack=1 by source: freelancer\[not in Freelancer stack=1\]$/);
  assert.match(lines[3], /^2026-\d\d-\d\dT\d\d:\d\dZ drop freelancer:9 not in Freelancer stack.* \| Cooking recipes$/);
  assert.doesNotMatch(lines.join('\n'), /Hi/); // no proposals
});

test('scores.log appends across runs, keeps the newest lines and stays one line per entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-'));
  appendLog(dir, ['a', 'b\nc']);
  appendLog(dir, []);
  appendLog(dir, ['d']);
  assert.equal(readFileSync(join(dir, 'scores.log'), 'utf8'), 'a\nb c\nd\n');
});

// 2026-11-20 00:30 and 07:10 GMT+7 (17:30 and 00:10 UTC).
const NIGHT = Date.UTC(2026, 10, 19, 17, 30) / 1000;
const MORNING = Date.UTC(2026, 10, 20, 0, 10) / 1000;

test('quiet hours: urgent jobs are scored without proposals, the good ones held, nothing sent', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [urgent(1), urgent(2)], scores: { 'freelancer:2': 5 } });
  const calls = [];
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list, opts) => { calls.push({ n: list.length, draftMin: opts.draftMin, freelancerDraftMin: opts.freelancerDraftMin, vnDraftMin: opts.vnDraftMin, redraftMin: opts.redraftMin }); return score(list, opts); };
  deps.now = NIGHT;
  await run('poll', deps);
  assert.equal(sent.length, 0);
  assert.deepEqual(calls, [{ n: 2, draftMin: 11, freelancerDraftMin: 11, vnDraftMin: 11, redraftMin: null }], 'one call, no drafts, no Opus');
  const state = loadState(stateDir);
  assert.deepEqual(state.nightAlerts.map((h) => [h.job.key, h.score]), [['freelancer:1', 8]]);
  assert.deepEqual(state.night, []);
  assert.doesNotMatch(JSON.stringify(state), /"Hi"/, 'no proposal in the public state');
  assert.match(readFileSync(join(stateDir, 'scores.log'), 'utf8'), /run poll quiet fresh=2 kept=2 night=0 held=1 boards=0 scored=2/);
});

test('quiet hours: jobs Claude could not score wait in state.night for the morning', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [urgent(1)], scoreFails: true });
  deps.now = NIGHT;
  await run('poll', deps);
  assert.equal(sent.length, 0);
  assert.deepEqual(loadState(stateDir).night.map((j) => j.key), ['freelancer:1']);
  assert.deepEqual(loadState(stateDir).nightAlerts, []);
});

test('quiet hours: board jobs stay in pending, unscored, for the first polls after quiet hours', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [board(1)] });
  let scoredCount = 0;
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list) => { scoredCount += list.length; return score(list); };
  deps.now = NIGHT;
  await run('poll', deps);
  assert.equal(sent.length, 0);
  assert.equal(scoredCount, 0);
  assert.deepEqual(loadState(stateDir).pending.map((j) => j.key), ['remoteok:1']);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: [] });
  await run('poll', deps);
  assert.equal(scoredCount, 1);
  assert.match(sent.at(-1).text, /https:\/\/r\/1/);
});

test('first poll after quiet hours sends the open held jobs, best first, with proposals, then clears the queue', async () => {
  const { deps, sent, stateDir } = setup({ jobs: [urgent(1), urgent(2), urgent(3), urgent(4)], scores: { 'freelancer:2': 9, 'freelancer:4': 5 } });
  deps.now = NIGHT;
  await run('poll', deps);
  assert.equal(loadState(stateDir).nightAlerts.length, 3, '1, 2 and 3 held; 4 scored 5');
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  // 1 and 2 open; 3 closed.
  deps.freelancerStatus = async (ids) => {
    assert.deepEqual(ids, ['1', '2', '3']);
    return new Map([['1', { open: true, bidCount: 3 }], ['2', { open: true, bidCount: 2 }], ['3', { open: false, bidCount: 9 }]]);
  };
  const calls = [];
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list, opts) => { calls.push({ keys: list.map((j) => j.key), draftMin: opts.draftMin }); return score(list, opts); };
  await run('poll', deps);
  assert.deepEqual(calls, [{ keys: ['freelancer:2', 'freelancer:1'], draftMin: 1 }]);
  assert.equal(sent.length, 3);
  assert.match(sent[0], /🌙 Job đêm qua: 3 job ≥ 7 lúc đăng, 2 còn mở\./);
  assert.match(sent[1].text, /https:\/\/f\/2/);
  assert.match(sent[1].text, /Hi/, 'proposal drafted in the morning');
  assert.match(sent[2].text, /https:\/\/f\/1/);
  assert.match(sent[2].text, /👥 3 bid/, 'bid count now');
  assert.equal(loadState(stateDir).nightAlerts.length, 0);
  await run('poll', deps);
  assert.equal(sent.length, 3, 'the batch goes out once');
});

test('morning batch keeps held jobs that filled up with bids, since they were within the limit when scored', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1)] });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  deps.freelancerStatus = async () => new Map([['1', { open: true, bidCount: config.maxBidCount + 20 }]]);
  await run('poll', deps);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, new RegExp(`👥 ${config.maxBidCount + 20} bid`));
});

test('morning batch drops held Freelancer jobs whose client turns out unverified or unreviewed', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1), urgent(2)], scores: { 'freelancer:1': 8, 'freelancer:2': 8 } });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  const c = { depositMade: true, registeredAt: NOW - 400 * 86400, rating: 4.9, completed: 3 };
  deps.freelancerStatus = async () => new Map([
    ['1', { open: true, bidCount: 3, client: { ...c, paymentVerified: false, reviews: 3 } }],
    ['2', { open: true, bidCount: 3, client: { ...c, paymentVerified: true, reviews: 3 } }],
  ]);
  await run('poll', deps);
  const alerts = sent.filter((m) => m.text);
  assert.equal(alerts.filter((m) => m.text.includes("https://f/1")).length, 0);
  assert.equal(alerts.filter((m) => m.text.includes("https://f/2")).length, 1);
});
test('morning batch sends at most 10 held jobs, best first', async () => {
  const jobs = Array.from({ length: 14 }, (_, i) => urgent(i + 1));
  const { deps, sent } = setup({ jobs, scores: { 'freelancer:14': 9 } });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  await run('poll', deps);
  assert.equal(sent.length, 11);
  assert.match(sent[0], /14 job ≥ 7 lúc đăng, 14 còn mở \(gửi 10 job tốt nhất\)/);
  assert.match(sent[1].text, /https:\/\/f\/14/);
});

test('jobs Claude could not score at night are filtered and scored in the morning, bid limit included', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1), urgent(2)], scoreFails: true });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  deps.freelancerStatus = async () => new Map([['1', { open: true, bidCount: 2 }], ['2', { open: true, bidCount: config.maxBidCount + 1 }]]);
  let scoredKeys = [];
  deps.scoreJobs = async (list) => { scoredKeys = list.map((j) => j.key); return list.map((j) => ({ key: j.key, score: 8, reasonVi: 'ok', proposalEn: 'Hi' })); };
  await run('poll', deps);
  assert.deepEqual(scoredKeys, ['freelancer:1']);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /2 job chưa chấm được, 1 còn mở, 1 job ≥ 7/);
  assert.match(sent[1].text, /https:\/\/f\/1/);
});

test('morning batch still goes out when the status check fails', async () => {
  const { deps, sent } = setup({ jobs: [urgent(1)] });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  deps.freelancerStatus = async () => { throw new Error('HTTP 503'); };
  await run('poll', deps);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Không kiểm tra được/);
});

test('morning batch is kept when Telegram fails', async () => {
  const { deps, stateDir } = setup({ jobs: [urgent(1)] });
  deps.now = NIGHT;
  await run('poll', deps);
  deps.now = MORNING;
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  deps.sendMessage = async () => { throw new Error('telegram down'); };
  await assert.rejects(run('poll', deps));
  assert.equal(loadState(stateDir).nightAlerts.length, 1);
});

test('jobs dropped for their client are counted and reported once, on the next morning', async () => {
  const junk = (id) => ({ ...urgent(id), client: { paymentVerified: false, depositMade: false, registeredAt: Date.UTC(2026, 10, 18) / 1000, reviews: 0, rating: 0, completed: 0 } });
  const DAY1 = Date.UTC(2026, 10, 19, 5, 0) / 1000;
  const { deps, sent, stateDir } = setup({ jobs: [junk(1), junk(2), urgent(3)] });
  deps.now = DAY1;
  await run('poll', deps);
  assert.equal(sent.length, 1, 'only the good job');
  assert.deepEqual(loadState(stateDir).clientDrops, { day: '2026-11-19', reasons: { 'no deposit, new account': 2 } });
  deps.fetchAll = async () => ({ jobs: [], errors: [], okSources: ['freelancer'] });
  deps.now = NIGHT;
  await run('poll', deps);
  assert.equal(sent.length, 1, 'no report in quiet hours');
  deps.now = MORNING;
  await run('poll', deps);
  assert.equal(sent[1], '🧹 Ngày 2026-11-19: bot loại 2 job Freelancer vì khách (chưa nạp tiền, tài khoản mới: 2).');
  await run('poll', deps);
  assert.equal(sent.length, 2, 'the report goes out once');
});

test('Vietnamese boards alert from vnAlertScore (6); HN still needs alertScore (7)', async () => {
  const vn = makeJob({ source: 'vlance', id: 5, title: 'Thiết kế slide', url: 'https://www.vlance.vn/viec-freelance/a' });
  const hn = makeJob({ source: 'hn', id: 1, title: 'SEEKING FREELANCER Angular', url: 'https://news.ycombinator.com/item?id=1' });
  const { deps, sent } = setup({ jobs: [vn, hn], scores: { 'vlance:5': 6, 'hn:1': 6 } });
  deps.fetchAll = async () => ({ jobs: [vn, hn], errors: [], okSources: ['hn', 'vlance'] });
  saveState(deps.stateDir, { initialized: true, seeded: { hn: true, vlance: true }, seen: {}, pending: [] });
  let opts;
  const score = deps.scoreJobs;
  deps.scoreJobs = async (list, o) => { opts = o; return score(list, o); };
  await run('poll', deps);
  assert.equal(config.vnAlertScore, 6);
  assert.equal(opts.vnDraftMin, 6, 'proposals are drafted from 6 on the Vietnamese boards');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /vlance\.vn/);
});

test('Freelancer alerts from freelancerAlertScore (6) with proposal and bid button; HN 6 does not; fallback to alertScore when unset', async () => {
  const fl = urgent(1);
  const hn = makeJob({ source: 'hn', id: 2, title: 'SEEKING FREELANCER Angular', url: 'https://news.ycombinator.com/item?id=2' });
  const vn = makeJob({ source: 'vlance', id: 3, title: 'Thiết kế slide', url: 'https://www.vlance.vn/viec-freelance/b' });
  const { deps, sent } = setup({ jobs: [fl, hn, vn] });
  deps.fetchAll = async () => ({ jobs: [fl, hn, vn], errors: [], okSources: ['freelancer', 'hn', 'vlance'] });
  saveState(deps.stateDir, { initialized: true, seeded: { freelancer: true, hn: true, vlance: true }, seen: {}, pending: [] });
  let opts;
  deps.scoreJobs = async (list, o) => {
    opts = o;
    return list.map((j) => ({
      key: j.key,
      score: 6,
      reasonVi: 'Ổn',
      proposalEn: j.source === 'hn' ? null : 'Hi, I can fix this.',
      hours: 2,
      bid: j.source === 'freelancer' ? { amountUsd: 40, unit: '', hours: 2, days: 1, netUsd: 35, wantUsd: 40, underpaid: false, discounted: false, capped: false } : null,
      milestones: [],
    }));
  };
  await run('poll', deps);
  assert.equal(config.freelancerAlertScore, 6);
  assert.equal(opts.draftMin, 7);
  assert.equal(opts.freelancerDraftMin, 6);
  assert.equal(opts.vnDraftMin, 6);
  assert.equal(sent.length, 2);
  assert.ok(sent.some((m) => m.text.includes('https://f/1') && m.text.includes('Hi, I can fix this.') && m.buttons.length > 0), 'Freelancer 6 alerts with proposal and bid button');
  assert.ok(sent.some((m) => m.text.includes('vlance.vn')), 'VN 6 still alerts');
  assert.ok(sent.every((m) => !m.text.includes('news.ycombinator.com')), 'HN 6 does not alert');

  // Without freelancerAlertScore, Freelancer falls back to alertScore (7).
  const noFlConfig = { ...config };
  delete noFlConfig.freelancerAlertScore;
  const fallback = setup({ jobs: [urgent(9)], scores: { 'freelancer:9': 6 } });
  fallback.deps.config = noFlConfig;
  let fbOpts;
  const fbScore = fallback.deps.scoreJobs;
  fallback.deps.scoreJobs = async (list, o) => { fbOpts = o; return fbScore(list, o); };
  await run('poll', fallback.deps);
  assert.equal(fbOpts.freelancerDraftMin, 7);
  assert.equal(fallback.sent.length, 0);
});

test('Freelancer clients without verified payment are dropped; verified ones alert with the bid button, with or without reviews (RULES 3.18)', async () => {
  const base = { depositMade: true, registeredAt: NOW - 400 * 86400, rating: 4.9, completed: 3 };
  const withClient = (id, client) => ({ ...urgent(id), client: { ...base, ...client } });
  const { deps, sent } = setup({
    jobs: [withClient(1, { paymentVerified: false, reviews: 3 }), withClient(2, { paymentVerified: true, reviews: 0 }), withClient(3, { paymentVerified: true, reviews: 3 })],
    scores: { 'freelancer:1': 8, 'freelancer:2': 8, 'freelancer:3': 8 },
  });
  await run('poll', deps);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((m) => !/https:\/\/f\/1/.test(m.text)), 'unverified client dropped');
  assert.ok(sent.some((m) => /https:\/\/f\/2/.test(m.text)) && sent.some((m) => /https:\/\/f\/3/.test(m.text)));
});

test('dropBySource groups drop reasons per source, most common first', () => {
  const jobs = [urgent(1), urgent(2), urgent(3), board(4), board(5)];
  const results = [
    { keep: false, reason: 'too many bids: 40' }, { keep: false, reason: 'no stack keyword' }, { keep: false, reason: 'no stack keyword' },
    { keep: false, reason: 'location: US only' }, { keep: true, reason: '' },
  ];
  assert.equal(dropBySource(jobs, results), 'freelancer[no stack keyword=2, too many bids=1] remoteok[location=1]');
});

test('freelancerDropLines logs only freelancer drops, titles cut to 80, max 30', () => {
  const long = makeJob({ source: 'freelancer', id: 7, title: 'x'.repeat(120), url: 'https://f/7' });
  const jobs = [long, board(8), ...Array.from({ length: 40 }, (_, i) => urgent(100 + i))];
  const results = jobs.map(() => ({ keep: false, reason: 'no stack keyword' }));
  const lines = freelancerDropLines(jobs, results);
  assert.equal(lines.length, 30);
  assert.equal(lines[0], `drop freelancer:7 no stack keyword | ${'x'.repeat(80)}`);
  assert.ok(lines.every((l) => l.startsWith('drop freelancer:')));
});
