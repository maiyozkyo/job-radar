import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { scoreJobs } from '../src/claude.js';
import { makeJob } from '../src/job.js';

process.env.PROFILE_FILE = fileURLToPath(new URL('../profile.example.md', import.meta.url));

const jobs = [makeJob({ source: 'hn', id: 2, title: 'SEEKING FREELANCER LLM' })];
const good = [{ key: 'hn:2', score: 8, reasonVi: 'Hợp', proposalEn: 'Hi' }];
const geminiReply = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const opts = { draftMin: 7, provider: 'gemini', geminiModel: 'm', env: { GEMINI_API_KEY: 'k' } };
const claudeRunner = () => {
  const f = async () => { f.calls++; return JSON.stringify([{ ...good[0], proposalEn: 'from claude' }]); };
  f.calls = 0;
  return f;
};
const noFetch = async () => { throw new Error('should not be called'); };

test('gemini success: Claude is not called', async () => {
  const claude = claudeRunner();
  let url, init;
  const fetchFn = async (u, i) => { url = u; init = i; return geminiReply(JSON.stringify(good)); };
  const [s] = await scoreJobs(jobs, { ...opts, fetchFn }, claude);
  assert.equal(s.proposalEn, 'Hi');
  assert.equal(claude.calls, 0);
  assert.match(url, /models\/m:generateContent$/);
  assert.equal(JSON.parse(init.body).generationConfig.responseMimeType, 'application/json');
});

test('429 falls back to Claude', async () => {
  const claude = claudeRunner();
  const [s] = await scoreJobs(jobs, { ...opts, fetchFn: async () => ({ ok: false, status: 429 }) }, claude);
  assert.equal(s.proposalEn, 'from claude');
  assert.equal(claude.calls, 1);
});

test('bad JSON falls back to Claude', async () => {
  const claude = claudeRunner();
  const [s] = await scoreJobs(jobs, { ...opts, fetchFn: async () => geminiReply('not json at all') }, claude);
  assert.equal(s.proposalEn, 'from claude');
  assert.equal(claude.calls, 1);
});

test('network error falls back to Claude', async () => {
  const claude = claudeRunner();
  await scoreJobs(jobs, { ...opts, fetchFn: async () => { throw new Error('boom'); } }, claude);
  assert.equal(claude.calls, 1);
});

test('no key uses Claude without calling fetch', async () => {
  const claude = claudeRunner();
  await scoreJobs(jobs, { ...opts, env: {}, fetchFn: noFetch }, claude);
  assert.equal(claude.calls, 1);
});

test('provider claude ignores the key', async () => {
  const claude = claudeRunner();
  await scoreJobs(jobs, { ...opts, provider: 'claude', fetchFn: noFetch }, claude);
  assert.equal(claude.calls, 1);
});
