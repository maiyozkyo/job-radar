import { pathToFileURL } from 'node:url';
import { loadConfig } from './job.js';
import { fetchAll } from './sources/index.js';
import { filterJob, isUrgent } from './filter.js';
import { appendLog, loadState, saveState, takeNew, prune } from './state.js';
import { isVnBoard, scoreJobs } from './claude.js';
import { scoringOpts } from './gemini.js';
import { formatAlertHtml, formatDigest, formatUnscored, sendMessage } from './telegram.js';
import { fetchFreelancerStatus } from './sources/freelancer.js';
import { dayGmt7, isQuiet } from './night.js';
import { clientAdjustedScore, clientDropReport, clientQualityDrop } from './client.js';
import { agyAlive, agyOpts, applyScores, loadQueue, parsePayload, queueJobs, saveQueue, takeFallback } from './agy.js';

const MAX_DIGEST = 10;
const MAX_DIGEST_SCORING = 40;
const MAX_PENDING = 200;
const MAX_NIGHT = 150;
const MAX_MORNING = 10;
// Night scoring writes no proposals (state.json is on a public branch): no score reaches this.
const NO_DRAFT = 11;
// Cost guard: board jobs scored per poll (newest first); the rest wait for the next poll.
const MAX_BOARD_SCORING = 15;

const claudeWarning = (err) => `Claude lỗi: ${err.message.slice(0, 120)}, chưa chấm điểm`;
const newestFirst = (a, b) => b.postedAt - a.postedAt;
const bidOpts = (config) => ({ rate: config.hourlyRateUsd ?? 20, hoursPerDay: config.hoursPerDay ?? 2, discount: config.firstJobDiscount ?? 1, floorUsd: config.minFixedUsd ?? 0, lowballHourlyUsd: config.lowballHourlyUsd ?? 0, lowballFactorOfAvg: config.lowballFactorOfAvg ?? 0.9, vnHourlyVnd: config.vnHourlyVnd });
// Urgent alerts only: their proposals go out on one tap.
/** Freelancer and Vietnamese boards can alert lower than the general `alertScore`. */
const alertMin = (config, job) => {
  if (isVnBoard(job)) return config.vnAlertScore ?? config.alertScore;
  if (job.source === 'freelancer') return config.freelancerAlertScore ?? config.alertScore;
  return config.alertScore;
};
const redraftOpts = (config) => ({ redraftMin: config.opusRedraftScore ?? null });

const stamp = (now) => new Date(now * 1000).toISOString().slice(0, 16) + 'Z';

/**
 * One line per scored job, so thresholds can be tuned from real scores: in the
 * Actions log and in `log` (saved to scores.log). Job titles and URLs are
 * public; proposals are never logged.
 */
function logScores(jobs, scored, log, now) {
  jobs.forEach((job, i) => {
    const s = scored[i];
    const line = `score ${s ? s.score : '-'} ${s?.hours != null ? `${s.hours}h` : '-'} ${job.key} | ${job.title.slice(0, 80)} | ${job.url}`;
    console.log(line);
    log.push(`${stamp(now)} ${line}`);
  });
}

/** Counts of why fresh jobs were dropped, most common first, e.g. "no stack keyword=12". */
function dropSummary(results) {
  const counts = {};
  for (const r of results) {
    if (r.keep) continue;
    const why = r.reason.split(':')[0];
    counts[why] = (counts[why] ?? 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(', ');
}

/** Per-source drop reasons, e.g. "freelancer[no stack keyword=3, too many bids=2] remoteok[location=4]". */
export function dropBySource(jobs, results) {
  const by = {};
  results.forEach((r, i) => {
    if (r.keep) return;
    const src = jobs[i].source;
    const why = r.reason.split(':')[0];
    by[src] ??= {};
    by[src][why] = (by[src][why] ?? 0) + 1;
  });
  return Object.entries(by)
    .map(([src, c]) => `${src}[${Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(', ')}]`)
    .join(' ');
}

const MAX_DROP_LINES = 30;
/** Freelancer drops, one line each: `drop freelancer:<id> <reason> | <title>` (max 30 per run). */
export function freelancerDropLines(jobs, results) {
  const lines = [];
  results.forEach((r, i) => {
    if (r.keep || jobs[i].source !== 'freelancer' || lines.length >= MAX_DROP_LINES) return;
    lines.push(`drop ${jobs[i].key} ${r.reason} | ${jobs[i].title.slice(0, 80)}`);
  });
  return lines;
}

/**
 * Scores urgent and remote-board jobs: alerts at >= alertScore, every scored
 * job by key (`byKey`), and the ones Claude skipped or could not score.
 * `opts` overrides the scoreJobs options (night: no drafts; morning: drafts for all).
 */
async function scoreUrgent(jobs, deps, log, opts = {}) {
  const { config, now } = deps;
  const alerts = [];
  const byKey = new Map();
  let unscored = [];
  let warning = 'Claude bỏ sót, chưa chấm điểm';
  if (!jobs.length) return { alerts, byKey, unscored, warning };
  try {
    const scored = (await deps.scoreJobs(jobs, {
      draftMin: config.alertScore,
      vnDraftMin: config.vnAlertScore ?? config.alertScore,
      freelancerDraftMin: config.freelancerAlertScore ?? config.alertScore,
      ...bidOpts(config), ...redraftOpts(config), ...scoringOpts(config), ...opts,
    }))
      .map((s, i) => (s ? { ...s, score: clientAdjustedScore(s.score, jobs[i].client) } : s));
    logScores(jobs, scored, log, now);
    jobs.forEach((job, i) => {
      if (!scored[i]) { unscored.push(job); return; }
      byKey.set(job.key, scored[i]);
      if (scored[i].score >= alertMin(config, job)) alerts.push({ job, scored: scored[i] });
    });
  } catch (err) {
    unscored = jobs;
    warning = claudeWarning(err);
  }
  return { alerts, byKey, unscored, warning };
}

/**
 * Quiet hours: urgent jobs are scored as they arrive, in the same kind of
 * Claude call as a normal poll but without proposals. Jobs at or above the
 * alert score wait in state.nightAlerts; jobs Claude could not score wait in
 * state.night. Nothing is sent. Returns how many were scored.
 */
async function holdNight(state, urgent, deps, log) {
  const { alerts, unscored } = await scoreUrgent(urgent, deps, log, { draftMin: NO_DRAFT, vnDraftMin: NO_DRAFT, freelancerDraftMin: NO_DRAFT, redraftMin: null });
  state.nightAlerts = [...state.nightAlerts, ...alerts.map((a) => ({ job: a.job, score: a.scored.score }))].slice(-MAX_NIGHT);
  state.night = [...state.night, ...unscored].slice(-MAX_NIGHT);
  return urgent.length - unscored.length;
}

/**
 * Asks Freelancer which night jobs are still open, with their bid count now.
 * Other sources pass. A failed check keeps every job and says so.
 */
async function openNow(jobs, deps) {
  const ids = jobs.filter((j) => j.source === 'freelancer').map((j) => j.id);
  if (!ids.length || !deps.freelancerStatus) return { jobs, note: '' };
  try {
    const status = await deps.freelancerStatus(ids);
    return {
      jobs: jobs.flatMap((j) => {
        if (j.source !== 'freelancer') return [j];
        const st = status.get(String(j.id));
        return st?.open ? [{ ...j, bidCount: st.bidCount ?? j.bidCount, avgBidUsd: st.avgBidUsd ?? j.avgBidUsd, client: st.client ?? j.client }] : [];
      }),
      note: '',
    };
  } catch {
    return { jobs, note: '\n⚠️ Không kiểm tra được job nào còn mở.' };
  }
}

/**
 * The first poll after quiet hours sends a header and the night's jobs that
 * scored >= the alert score when they were found and are still open, best
 * first (at most MAX_MORNING). They are not filtered on bid count again: they
 * were within the limit when scored, and the alert shows the bid count now.
 * One Claude call drafts their proposals. Jobs Claude could not score at night
 * are filtered and scored as before. Each alert has its ✅ Bid button; nothing
 * is bid without the user's tap.
 */
async function morningBatch(state, deps, log) {
  const { config, now } = deps;
  const held = state.nightAlerts;
  const raw = state.night;
  const checked = await openNow([...held.map((h) => h.job), ...raw], deps);
  const note = checked.note;
  const open = new Map(checked.jobs.map((j) => [j.key, j]));
  const nightScore = new Map(held.map((h) => [h.job.key, h.score]));
  const heldOpen = held.filter((h) => open.has(h.job.key)).map((h) => open.get(h.job.key))
    .filter((j) => j.source !== 'freelancer' || !clientQualityDrop(j.client))
    .sort((a, b) => nightScore.get(b.key) - nightScore.get(a.key) || newestFirst(a, b));
  const picks = heldOpen.slice(0, MAX_MORNING);
  const rawOpen = raw.filter((j) => open.has(j.key)).map((j) => open.get(j.key))
    .filter((j) => (note ? true : filterJob(j, config, now).keep));

  // draftMin 1: these passed at night, so each one gets a proposal now and is
  // sent whatever the new score; the alert shows the score and bid count now.
  const drafted = await scoreUrgent(picks, deps, log, { draftMin: 1, vnDraftMin: 1, freelancerDraftMin: 1 });
  const sendable = picks.filter((j) => drafted.byKey.has(j.key));
  const late = await scoreUrgent(rawOpen, deps, log);
  late.alerts.sort((a, b) => b.scored.score - a.scored.score);
  const lateTop = late.alerts.slice(0, Math.max(0, MAX_MORNING - sendable.length));

  const more = heldOpen.length > picks.length ? ` (gửi ${picks.length} job tốt nhất)` : '';
  const lateLine = raw.length ? ` ${raw.length} job chưa chấm được, ${rawOpen.length} còn mở, ${late.alerts.length} job ≥ ${config.alertScore}.` : '';
  log.push(`${stamp(now)} run morning held=${held.length} open=${heldOpen.length} night=${raw.length} nightOpen=${rawOpen.length} alerts=${sendable.length + late.alerts.length} sent=${sendable.length + lateTop.length}`);
  state.nightAlerts = [];
  state.night = [];
  const unscored = [...drafted.unscored, ...late.unscored];
  const warning = drafted.unscored.length ? drafted.warning : late.warning;
  return [
    `🌙 Job đêm qua: ${held.length} job ≥ ${config.alertScore} lúc đăng, ${heldOpen.length} còn mở${more}.${lateLine}${note}`,
    ...sendable.map((j) => formatAlertHtml(j, drafted.byKey.get(j.key), undefined, now)),
    ...lateTop.map((a) => formatAlertHtml(a.job, a.scored, undefined, now)),
    ...(unscored.length ? [formatUnscored(unscored.slice(0, 15), warning)] : []),
  ];
}

/**
 * Counts today's client drops by reason. On the first run of a new day
 * (GMT+7) outside quiet hours returns the report for the day before, so it
 * goes out once a morning; drops at night count toward the day before.
 */
function countClientDrops(state, results, now, quiet) {
  const today = dayGmt7(now);
  let report = null;
  if (!state.clientDrops.day || (!quiet && state.clientDrops.day !== today)) {
    report = state.clientDrops.day ? clientDropReport(state.clientDrops) : null;
    state.clientDrops = { day: today, reasons: {} };
  }
  for (const r of results) {
    if (r.keep || !r.reason.startsWith('client: ')) continue;
    const why = r.reason.slice('client: '.length);
    state.clientDrops.reasons[why] = (state.clientDrops.reasons[why] ?? 0) + 1;
  }
  return report;
}

/**
 * Takes the newest remote-board jobs (at most MAX_BOARD_SCORING) out of
 * state.pending to be scored in this poll. A job alerted now is gone from the
 * queue, so the digest never sends it again; one scored below alertScore is
 * dropped, since the digest would not show it either. Jobs a poll already
 * tried (`polled`) are left for the digest.
 */
function takeBoardBatch(state) {
  const picks = state.pending.filter((j) => !j.polled).sort(newestFirst).slice(0, MAX_BOARD_SCORING);
  const taken = new Set(picks.map((j) => j.key));
  state.pending = state.pending.filter((j) => !taken.has(j.key));
  return picks;
}

/**
 * agy first pass (src/agy.js), when `q` is given: new Freelancer jobs wait in
 * the queue while the laptop's agy scorer is alive (shadow: a copy waits and
 * Claude scores as before). Returns the urgent jobs Claude scores in this run:
 * the others, plus queued jobs past graceMin (or all, agy down), re-checked.
 */
async function agyRoute(q, urgent, deps, log) {
  const { config, now } = deps;
  const opts = agyOpts(config);
  const fl = urgent.filter((j) => j.source === 'freelancer');
  if (!opts.enabled) {
    queueJobs(q, fl, now, opts);
    const { expired } = takeFallback(q, now, { ...opts, maxClaudeFallback: 0 }, true);
    return { jobs: urgent, note: ` agy=shadow queued=${fl.length} waiting=${q.jobs.length}${expired.length ? ` expired=${expired.length}` : ''}` };
  }
  const alive = agyAlive(q, now, opts);
  let rest = urgent;
  if (alive) {
    queueJobs(q, fl, now, opts);
    rest = urgent.filter((j) => j.source !== 'freelancer');
  }
  const fb = takeFallback(q, now, opts, alive);
  for (const j of fb.expired) log.push(`${stamp(now)} agy expired ${j.key} | ${j.title.slice(0, 80)}`);
  let fallback = fb.jobs;
  if (fallback.length) {
    const checked = await openNow(fallback, deps);
    fallback = checked.jobs.filter((j) => filterJob(j, config, now).keep);
  }
  return { jobs: [...rest, ...fallback], note: ` agy=${alive ? 'alive' : 'down'} queued=${alive ? fl.length : 0} fallback=${fallback.length}/${fb.jobs.length} waiting=${q.jobs.length}${fb.expired.length ? ` expired=${fb.expired.length}` : ''}` };
}

async function poll(state, deps, log, q = null, collect = false) {
  const { config, now } = deps;
  state.lastFetch ??= {};
  // collect (Worker-started while agy scoring is on): Freelancer only; the cron poll covers the other sources.
  const { jobs, errors, okSources } = await deps.fetchAll(config, undefined, now, state.lastFetch, undefined, collect ? ['freelancer'] : undefined);
  const { fresh, firstRun } = takeNew(state, jobs, now, okSources);
  if (firstRun) {
    await deps.sendMessage('✅ Job radar đã chạy lần đầu, bắt đầu theo dõi.');
    return 1;
  }

  const results = fresh.map((j) => filterJob(j, config, now));
  const kept = fresh.filter((_, i) => results[i].keep);
  const routed = q ? await agyRoute(q, kept.filter(isUrgent), deps, log) : { jobs: kept.filter(isUrgent), note: '' };
  const urgent = routed.jobs;
  state.pending = [...state.pending, ...kept.filter((j) => !isUrgent(j))].sort(newestFirst).slice(0, MAX_PENDING);

  // Quiet hours: urgent jobs are scored now and the good ones held for the
  // morning batch instead of alerting (see holdNight); board jobs stay in
  // state.pending for the first polls after quiet hours.
  const quiet = isQuiet(config, now);
  const report = countClientDrops(state, results, now, quiet);
  const nightScored = quiet ? await holdNight(state, urgent, deps, log) : 0;
  const morning = !quiet && (state.night.length || state.nightAlerts.length) ? await morningBatch(state, deps, log) : [];
  const boards = quiet || collect ? [] : takeBoardBatch(state);
  // One Claude call for both: board jobs alert at the same score as urgent ones.
  const scoredRun = await scoreUrgent(quiet ? [] : [...urgent, ...boards], deps, log);
  const { alerts, warning: unscoredWarning } = scoredRun;
  const unscored = scoredRun.unscored.filter(isUrgent);
  // A board job Claude skipped or could not score goes back to the digest, marked so the polls do not retry it.
  const retry = scoredRun.unscored.filter((j) => !isUrgent(j)).map((j) => ({ ...j, polled: true }));
  state.pending = [...state.pending, ...retry].sort(newestFirst).slice(0, MAX_PENDING);

  const messages = [
    ...(report ? [report] : []),
    ...morning,
    ...alerts.map((a) => formatAlertHtml(a.job, a.scored, undefined, now)),
    ...(unscored.length ? [formatUnscored(unscored, unscoredWarning)] : []),
  ];
  if (messages.length && errors.length) messages[0] += `\n\n⚠️ Nguồn lỗi: ${errors.join('; ')}`;
  for (const text of messages) await deps.sendMessage(text);
  log.push(`${stamp(now)} run ${collect ? 'collect' : 'poll'}${quiet ? ' quiet' : ''}${routed.note} fresh=${fresh.length} kept=${kept.length} night=${state.night.length} held=${state.nightAlerts.length} boards=${boards.length} scored=${quiet ? nightScored : urgent.length + boards.length - scoredRun.unscored.length} unscored=${scoredRun.unscored.length} alerts=${alerts.length} sent=${messages.length}`
    + `${errors.length ? ` errors=${errors.join('; ')}` : ''}${results.length > kept.length ? ` dropped: ${dropSummary(results)} by source: ${dropBySource(fresh, results)}` : ''}`);
  for (const line of freelancerDropLines(fresh, results)) log.push(`${stamp(now)} ${line}`);
  return messages.length;
}

/**
 * Mode `scored`: agy's first-pass scores from the laptop (deps.payload). Every
 * scored job leaves the queue and is logged as an `agyscore` line; jobs at or
 * above agyMinScore that are still open and within the bid limit are scored
 * again by Claude, who writes the proposal, and alert at alertMin (freelancerAlertScore) with the
 * ✅ Bid button as in a poll (quiet hours: held for the morning). Shadow: logged only.
 */
async function scoredMode(state, deps, log, q) {
  const { config, now } = deps;
  const opts = agyOpts(config);
  const payload = parsePayload(deps.payload);
  if (!payload) { log.push(`${stamp(now)} run scored bad payload`); return 0; }
  if (!opts.enabled && !opts.shadow) { log.push(`${stamp(now)} run scored off (agyScoring disabled) scores=${payload.scores.length}`); return 0; }
  const { candidates, lines, unknown } = applyScores(q, payload, now, opts);
  for (const l of lines) { console.log(l); log.push(`${stamp(now)} ${l}`); }
  const head = `${stamp(now)} run scored${opts.enabled ? '' : ' shadow'} scores=${payload.scores.length} known=${lines.length} unknown=${unknown} candidates=${candidates.length}`;
  if (!opts.enabled || !candidates.length) { log.push(head); return 0; }

  const checked = await openNow(candidates.map((c) => c.job), deps);
  const jobs = checked.jobs.filter((j) => filterJob(j, config, now).keep);
  if (isQuiet(config, now)) {
    const n = await holdNight(state, jobs, deps, log);
    log.push(`${head} open=${jobs.length} quiet scored=${n} held=${state.nightAlerts.length}`);
    return 0;
  }
  const { alerts, unscored, warning } = await scoreUrgent(jobs, deps, log);
  const messages = [
    ...alerts.map((a) => formatAlertHtml(a.job, a.scored, undefined, now)),
    ...(unscored.length ? [formatUnscored(unscored, warning)] : []),
  ];
  for (const text of messages) await deps.sendMessage(text);
  log.push(`${head} open=${jobs.length}${checked.note ? ' status=unchecked' : ''} alerts=${alerts.length} unscored=${unscored.length} sent=${messages.length}`);
  return messages.length;
}

async function digest(state, deps, log) {
  const { config, now } = deps;
  if (!state.pending.length) { log.push(`${stamp(now)} run digest pending=0 sent=0`); return 0; }
  const pending = [...state.pending].sort(newestFirst).slice(0, MAX_DIGEST_SCORING);

  let scored;
  try {
    scored = await deps.scoreJobs(pending, { draftMin: config.digestDraftScore, ...bidOpts(config), ...scoringOpts(config) });
    logScores(pending, scored, log, now);
  } catch (err) {
    // Keep the queue: the next digest retries instead of dropping the jobs.
    await deps.sendMessage(`⚠️ ${claudeWarning(err)}. ${state.pending.length} job remote để lại cho lần tổng hợp sau.`);
    log.push(`${stamp(now)} run digest pending=${pending.length} claude error, kept for next digest`);
    return 1;
  }

  const items = pending
    .map((job, i) => ({ job, scored: scored[i] }))
    .filter((it) => it.scored && it.scored.score >= config.alertScore)
    .sort((a, b) => b.scored.score - a.scored.score);
  const text = formatDigest(items.slice(0, MAX_DIGEST));
  if (text) await deps.sendMessage(text);
  log.push(`${stamp(now)} run digest pending=${pending.length} alerts=${items.length} sent=${text ? 1 : 0}`);
  state.pending = [];
  return text ? 1 : 0;
}

/**
 * State is saved only after every message went out, so a Telegram outage
 * means the next run retries instead of losing jobs.
 * pending.json (agy queue) is read and written only while agyScoring is on (enabled or shadow).
 * @param {'poll'|'digest'|'collect'|'scored'} mode
 */
export async function run(mode, deps) {
  const state = loadState(deps.stateDir);
  const opts = agyOpts(deps.config);
  const q = opts.enabled || opts.shadow ? loadQueue(deps.stateDir) : null;
  const log = [];
  let sent;
  if (mode === 'digest') sent = await digest(state, deps, log);
  else if (mode === 'scored') sent = await scoredMode(state, deps, log, q ?? loadQueue(deps.stateDir));
  else sent = await poll(state, deps, log, q, mode === 'collect');
  prune(state, deps.now);
  saveState(deps.stateDir, state);
  if (q) saveQueue(deps.stateDir, q);
  appendLog(deps.stateDir, log);
  return { sent };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const mode = ['digest', 'collect', 'scored'].includes(process.argv[2]) ? process.argv[2] : 'poll';
  const env = process.env;
  for (const name of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) {
    if (!env[name]) { console.error(`missing ${name}`); process.exit(1); }
  }
  run(mode, {
    stateDir: 'state',
    config: loadConfig(),
    env,
    now: Math.floor(Date.now() / 1000),
    // Mode scored: agy's scores from the laptop, given as workflow input (never pasted into a script).
    payload: env.PAYLOAD,
    fetchAll,
    scoreJobs,
    freelancerStatus: (ids) => fetchFreelancerStatus(ids),
    sendMessage: (message) => sendMessage(message, env),
  }).then(
    ({ sent }) => console.log(`${mode}: sent ${sent} message(s)`),
    (err) => { console.error(`${mode} failed: ${err.message}`); process.exit(1); },
  );
}
