import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * agy first-pass scoring of Freelancer jobs (off until `agyScoring.enabled`).
 *
 * While the laptop's agy scorer is alive, new Freelancer jobs that pass the
 * cheap filters are not scored by Claude at once: they wait in pending.json on
 * the public `state` branch. The laptop (freelance desk/agy-freelancer.mjs,
 * agy account acc3, no tools) reads that file, scores the jobs with the same
 * profile.md + prompts/score.md, and starts this workflow in mode `scored`
 * with `{ aliveAt, scores: [{ k, s, h }] }`. Jobs agy scored >= agyMinScore
 * are re-scored by Claude, who writes the proposal; >= freelancerAlertScore (or alertScore) alert as
 * before. Jobs that wait longer than graceMin, or every job when the laptop's
 * heartbeat is older than heartbeatMin, are scored by Claude (fallback, at
 * most maxClaudeFallback a run). pending.json holds job data only (public, like
 * state.json): never proposals or tokens.
 * @typedef {{ agyAliveAt: number, jobs: { job: import('./job.js').Job, queuedAt: number }[] }} AgyQueue
 */

export const AGY_DEFAULTS = { enabled: false, graceMin: 8, heartbeatMin: 15, maxClaudeFallback: 10, agyMinScore: 5, maxQueueMin: 180, maxQueue: 300, collectMinDispatchMin: 5 };
const MAX_DESCRIPTION = 2500; // the scoring prompt's own cut
const MAX_SCORES = 60;
const KEY = /^freelancer:\d{1,15}$/;

export const agyOpts = (config) => ({ ...AGY_DEFAULTS, ...(config?.agyScoring ?? {}) });

const file = (dir) => join(dir, 'pending.json');

/** @returns {AgyQueue} */
export function loadQueue(dir) {
  if (!existsSync(file(dir))) return { agyAliveAt: 0, jobs: [] };
  try {
    const q = JSON.parse(readFileSync(file(dir), 'utf8'));
    return { agyAliveAt: Number(q.agyAliveAt) || 0, jobs: Array.isArray(q.jobs) ? q.jobs.filter((e) => e?.job?.key && Number.isFinite(e.queuedAt)) : [] };
  } catch {
    console.warn('pending.json is corrupt, starting over');
    return { agyAliveAt: 0, jobs: [] };
  }
}

export function saveQueue(dir, q) {
  mkdirSync(dir, { recursive: true });
  const tmp = `${file(dir)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ note: 'Freelancer jobs waiting for the agy first-pass score. Job data only.', agyAliveAt: q.agyAliveAt, jobs: q.jobs }, null, 1) + '\n');
  renameSync(tmp, file(dir));
}

/** True when the laptop's agy scorer reported within heartbeatMin. */
export const agyAlive = (q, now, opts) => q.agyAliveAt > 0 && now - q.agyAliveAt <= opts.heartbeatMin * 60;

/** Adds jobs to the queue (once per key), description cut, oldest dropped past maxQueue. */
export function queueJobs(q, jobs, now, opts) {
  const have = new Set(q.jobs.map((e) => e.job.key));
  for (const job of jobs) {
    if (have.has(job.key)) continue;
    have.add(job.key);
    q.jobs.push({ job: { ...job, description: String(job.description ?? '').slice(0, MAX_DESCRIPTION) }, queuedAt: now });
  }
  q.jobs = q.jobs.slice(-opts.maxQueue);
  return q;
}

/**
 * Takes out the jobs Claude must score now: waiting longer than graceMin (or
 * any waiting job when agy is not alive), newest first, at most
 * maxClaudeFallback. Jobs waiting past maxQueueMin are dropped (returned in
 * `expired`), since their bid slots are long gone.
 */
export function takeFallback(q, now, opts, alive) {
  const expired = q.jobs.filter((e) => now - e.queuedAt > opts.maxQueueMin * 60);
  const live = q.jobs.filter((e) => now - e.queuedAt <= opts.maxQueueMin * 60);
  const due = live.filter((e) => !alive || now - e.queuedAt >= opts.graceMin * 60)
    .sort((a, b) => (b.job.postedAt ?? 0) - (a.job.postedAt ?? 0))
    .slice(0, Math.max(0, opts.maxClaudeFallback));
  const taken = new Set(due.map((e) => e.job.key));
  q.jobs = live.filter((e) => !taken.has(e.job.key));
  return { jobs: due.map((e) => e.job), expired: expired.map((e) => e.job) };
}

/**
 * The `scored` workflow input, validated: only Freelancer keys, integer scores
 * 1-10, hours a positive number or null. Anything else is dropped; a payload
 * that is not JSON gives null. No free text is kept.
 * @returns {{ aliveAt: number, scores: { key: string, score: number, hours: number|null }[] } | null}
 */
export function parsePayload(text) {
  let p;
  try { p = JSON.parse(String(text ?? '')); } catch { return null; }
  if (!p || typeof p !== 'object') return null;
  const aliveAt = Number(p.aliveAt);
  const scores = [];
  const seen = new Set();
  for (const r of Array.isArray(p.scores) ? p.scores.slice(0, MAX_SCORES) : []) {
    const key = String(r?.k ?? '');
    const score = Number(r?.s);
    if (!KEY.test(key) || seen.has(key) || !Number.isInteger(score) || score < 1 || score > 10) continue;
    seen.add(key);
    const h = Number(r?.h);
    scores.push({ key, score, hours: r?.h != null && Number.isFinite(h) && h > 0 && h <= 500 ? h : null });
  }
  return { aliveAt: Number.isFinite(aliveAt) ? aliveAt : 0, scores };
}

/**
 * Applies agy's scores: every scored job leaves the queue (so nothing is
 * scored twice); the ones at or above agyMinScore come back as candidates for
 * Claude. A key not in the queue (already scored by the Claude fallback, or
 * expired) is ignored. The heartbeat is the payload's time, kept within the
 * last hour and never in the future.
 */
export function applyScores(q, payload, now, opts) {
  if (payload.aliveAt) q.agyAliveAt = Math.max(q.agyAliveAt, Math.min(now, Math.max(now - 3600, payload.aliveAt)));
  const byKey = new Map(q.jobs.map((e) => [e.job.key, e]));
  const candidates = [];
  const lines = [];
  let unknown = 0;
  for (const s of payload.scores) {
    const e = byKey.get(s.key);
    if (!e) { unknown++; continue; }
    byKey.delete(s.key);
    lines.push(`agyscore ${s.score} ${s.hours != null ? `${s.hours}h` : '-'} ${s.key} wait=${Math.round((now - e.queuedAt) / 60)}m | ${e.job.title.slice(0, 80)} | ${e.job.url}`);
    if (s.score >= opts.agyMinScore) candidates.push({ job: e.job, agyScore: s.score });
  }
  q.jobs = [...byKey.values()];
  return { candidates, lines, unknown };
}
