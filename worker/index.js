// Cloudflare Worker (free plan) with three jobs:
// 1. Every minute: look for new matching Freelancer projects and, if any,
//    start the radar workflow at once (it scores and alerts as usual; with
//    agyScoring on, in collect mode: the jobs wait for the laptop's agy score).
// 2. Telegram webhook, taps: when the user taps ✅ on an alert, place that
//    bid through the official Freelancer API. Nothing is bid without a tap.
//    ❌ deletes the alert.
// 3. Telegram webhook, messages: a Freelancer link is scored and drafted by
//    the workflow in job mode. Any other text goes to job mode too, where
//    Claude scores it if it is a job post (any platform) or answers it as
//    chat. The text waits in KV for a day and is read back through
//    /paste/<key> with PASTE_TOKEN, so it never shows in the public Actions log.
import config from '../config.json' with { type: 'json' };
import { fetchFreelancer, fetchFreelancerClient, fetchFreelancerStatus } from '../src/sources/freelancer.js';
import { clientLines } from '../src/client.js';
import { pickFresh, querySlice } from '../src/fastpoll.js';
import { extractProposal, parseCallback, placeBid, skipCallback } from '../src/bid.js';
import { findFreelancerLink, MAX_PASTE } from '../src/paste.js';
import { fetchMyBids, formatBids, isBidsCommand } from '../src/mybids.js';
import { bidsJson, logBid } from '../src/bidlog.js';

/** The owner's Telegram user id: TELEGRAM_OWNER_ID, else TELEGRAM_CHAT_ID (the DM case, where both are the same). */
const ownerId = (env) => String(env.TELEGRAM_OWNER_ID || env.TELEGRAM_CHAT_ID);
const threadId = (env) => { const n = Number(String(env.TELEGRAM_THREAD_ID ?? '').trim()); return Number.isInteger(n) && n > 0 ? n : null; };

/**
 * Where a message or tap may come from. Only the owner, and either in the
 * configured chat (with TELEGRAM_THREAD_ID set: only in that topic) or in his
 * own DM. Everything else (other users, other topics, other groups) is ignored.
 */
export function fromOwnerPlace(from, chat, threadOfMsg, env) {
  if (String(from?.id) !== ownerId(env)) return false;
  if (String(chat?.id) === ownerId(env)) return true; // DM
  if (String(chat?.id) !== String(env.TELEGRAM_CHAT_ID)) return false;
  const t = threadId(env);
  return t == null || Number(threadOfMsg) === t;
}

/** Replies stay in the topic the message came from. */
const inThread = (msg, env) => (threadId(env) != null && String(msg.chat?.id) === String(env.TELEGRAM_CHAT_ID) && String(msg.chat?.id) !== ownerId(env) ? { message_thread_id: threadId(env) } : {});

const nowSec = () => Math.floor(Date.now() / 1000);

/** Starts radar.yml in poll mode when a new matching project appears. KV is written only then (free plan: 1,000 writes a day). */
export async function fastPoll(env, fetchFn = fetch, now = nowSec()) {
  // At most one run per `workerMinDispatchMin` minutes. Skipped projects are not marked seen here,
  // and the poll run (cron-job.org every 10 min) dedupes on its own state, so nothing is lost.
  // agy scoring on: a cheap `collect` run (Freelancer only, no Claude unless agy is down) every
  // collectMinDispatchMin, so jobs reach the laptop's agy scorer while their bid slots are open.
  const agy = config.agyScoring?.enabled === true;
  const gap = (agy ? config.agyScoring.collectMinDispatchMin ?? 6 : config.workerMinDispatchMin ?? 20) * 60;
  const last = Number(await env.RADAR_KV.get('lastDispatch')) || 0;
  if (now - last < gap) return 0;
  const queries = querySlice(config.freelancerQueries, now);
  const jobs = await fetchFreelancer({ ...config, freelancerQueries: queries }, fetchFn, { limit: 10, full: false });
  const seen = JSON.parse((await env.RADAR_KV.get('seen')) ?? '{}');
  const { fresh, seen: next } = pickFresh(jobs, seen, now, config);
  if (!fresh.length) return 0;
  await dispatch(env, { mode: agy ? 'collect' : 'poll' }, fetchFn);
  await env.RADAR_KV.put('seen', JSON.stringify(next));
  await env.RADAR_KV.put('lastDispatch', String(now));
  return fresh.length;
}

/** Starts radar.yml with these inputs. */
async function dispatch(env, inputs, fetchFn) {
  const res = await fetchFn(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/radar.yml/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'job-radar-worker',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main', inputs }),
  });
  if (res.status !== 204) throw new Error(`workflow dispatch failed: HTTP ${res.status}`);
}

const telegram = (env, fetchFn) => async (method, body) => {
  const res = await fetchFn(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // Never log the URL: it contains the bot token.
  if (!res.ok) console.warn(`telegram ${method}: HTTP ${res.status}`);
  return res.ok;
};

const JOB_URL = /https:\/\/www\.freelancer\.com\/projects\/\S+/;

/** Handles one tap on an alert's buttons. Only the owner's taps count. */
export async function onTap(cq, env, fetchFn = fetch) {
  const tg = telegram(env, fetchFn);
  const answer = (text, alert = false) => tg('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert });
  if (!fromOwnerPlace(cq.from, cq.message?.chat, cq.message?.message_thread_id, env)) return answer('Không có quyền');
  const action = parseCallback(cq.data);
  const msg = cq.message;
  if (!action || !msg) return answer('');

  // Alerts link the job under "🔗 Mở job"; older ones print the URL.
  const linked = (msg.entities ?? []).find((e) => e.type === 'text_link' && JOB_URL.test(e.url))?.url;
  const url = linked ?? msg.text?.match(JOB_URL)?.[0];
  const status = (text) => tg('editMessageReplyMarkup', {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    reply_markup: { inline_keyboard: [[url ? { text, url } : { text, callback_data: 'noop' }]] },
  });

  if (action.action === 'check') {
    let st;
    try { st = (await fetchFreelancerStatus([action.projectId], fetchFn, env.FREELANCER_TOKEN)).get(String(action.projectId)); } catch {
      return answer('Không kiểm tra được, đại ca thử lại sau', true);
    }
    if (st?.open) {
      // The client's record goes in a reply: a popup holds only 200 characters.
      let lines = ['👤 Freelancer không cho xem tài khoản khách của job này'];
      if (st.client) lines = clientLines(st.client);
      else if (st.ownerId) {
        try {
          const client = await fetchFreelancerClient(st.ownerId, fetchFn);
          if (client) lines = clientLines(client);
        } catch { /* keep the fallback line */ }
      }
      const red = lines.filter((l) => l.startsWith('🚩')).length;
      await answer(`✅ Job còn mở · ${st.bidCount ?? '?'} bid${red ? `\n🚩 ${red} cờ đỏ về khách, xem tin trả lời` : ''}`, true);
      await tg('sendMessage', { chat_id: msg.chat.id, ...inThread(msg, env), reply_to_message_id: msg.message_id, text: lines.join('\n') });
      return;
    }
    // Closed: drop ✅ so a bid is not tried on it; keep the link.
    await answer('🔒 Job đã đóng, không bid được nữa', true);
    return status('🔒 Job đã đóng · mở job');
  }

  if (action.action === 'skip') {
    await answer('Đã bỏ qua');
    // Gone from the chat; Telegram refuses to delete bot messages older than
    // 48 h, and then only the buttons are swapped.
    if (await tg('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id })) return;
    return status('❌ Đã bỏ qua');
  }

  const description = extractProposal(msg);
  if (!description) return answer('Không thấy proposal trong tin, đại ca bid tay nhé');

  // Swap the buttons out first, so a double tap cannot send a second bid.
  await answer('Đang bid…');
  await status('⏳ Đang bid…');
  // One read of the project for the bid log, taken before the bid so its bid count is the one we met. Never blocks the bid.
  let project = null;
  try { project = (await fetchFreelancerStatus([action.projectId], fetchFn, env.FREELANCER_TOKEN)).get(String(action.projectId)) ?? null; } catch { /* log without it */ }
  try {
    const { bidId } = await placeBid({ ...action, description }, env.FREELANCER_TOKEN, fetchFn);
    // Record it for the owner's dashboard (never throws).
    await logBid(env.RADAR_KV, { bidId, projectId: action.projectId, title: (msg.text ?? '').split('\n').find((l) => l.trim())?.trim(), url, amount: action.amount, period: action.days, project });
    await status(`✅ Đã bid${bidId ? ` #${bidId}` : ''} · mở job`);
  } catch (err) {
    // 🔄 sends the same bid again, still only on the owner's tap. Freelancer
    // refuses a second bid on one project, so a retry cannot double-bid.
    await tg('editMessageReplyMarkup', {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔄 Thử lại', callback_data: cq.data }, { text: '❌ Bỏ', callback_data: skipCallback(action.projectId) }],
          [url ? { text: '⚠️ Bid lỗi · mở job để bid tay', url } : { text: '⚠️ Bid lỗi', callback_data: 'noop' }],
        ],
      },
    });
    await tg('sendMessage', { chat_id: msg.chat.id, ...inThread(msg, env), reply_to_message_id: msg.message_id, text: `⚠️ Bid lỗi: ${String(err.message).slice(0, 300)}` });
  }
}

const HELP = 'Đại ca gửi em link job Freelancer, hoặc dán/chuyển tiếp nội dung job (Upwork, Contra, Fiverr, LinkedIn…) gồm mô tả và ngân sách. Khoảng 1 phút sau em gửi điểm, proposal và giá gợi ý. /bids: xem các bid Freelancer và trạng thái. Đại ca nhắn gì khác thì em trả lời như chat bình thường.';

/** A message from the owner goes to job mode: a Freelancer link as is, other text as paste:<key>. Others are ignored. */
export async function onMessage(msg, env, fetchFn = fetch) {
  if (!fromOwnerPlace(msg.from, msg.chat, msg.message_thread_id, env)) return;
  const tg = telegram(env, fetchFn);
  // remove_keyboard: the desk bot once shared this token and left a reply
  // keyboard (📝 Xem đơn / ❌ Bỏ) in this chat; this bot never uses one.
  const reply = (text) => tg('sendMessage', { chat_id: msg.chat.id, ...inThread(msg, env), reply_to_message_id: msg.message_id, text, reply_markup: { remove_keyboard: true } });
  const text = String(msg.text ?? msg.caption ?? '').trim();
  if (isBidsCommand(text)) {
    try {
      const { text: body, entities } = formatBids(await fetchMyBids(env.FREELANCER_TOKEN, fetchFn));
      return tg('sendMessage', { chat_id: msg.chat.id, ...inThread(msg, env), reply_to_message_id: msg.message_id, text: body, entities, link_preview_options: { is_disabled: true }, reply_markup: { remove_keyboard: true } });
    } catch (err) {
      return reply(`⚠️ Không đọc được bid Freelancer: ${String(err.message).slice(0, 200)}`);
    }
  }
  if (!text || text.startsWith('/')) return reply(HELP);

  let job = findFreelancerLink(text);
  const ack = job ? '⏳ Đại ca chờ em chấm và viết proposal, khoảng 1 phút…' : '⏳ Đại ca chờ em đọc tin, khoảng 1 phút…';
  if (!job) {
    // Job post or chat: Claude decides in job mode.
    const key = crypto.randomUUID();
    await env.RADAR_KV.put(`paste:${key}`, text.slice(0, MAX_PASTE), { expirationTtl: 86400 });
    job = `paste:${key}`;
  }
  try {
    await dispatch(env, { mode: 'job', job }, fetchFn);
    await reply(ack);
  } catch (err) {
    await reply(`⚠️ Không chạy được: ${String(err.message).slice(0, 200)}`);
  }
}

/** GET /paste/<key> for the workflow: the pasted text, only with PASTE_TOKEN. */
async function readPaste(request, env, key) {
  if (!env.PASTE_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.PASTE_TOKEN}`) return new Response('forbidden', { status: 403 });
  const text = await env.RADAR_KV.get(`paste:${key}`);
  return text == null ? new Response('not found', { status: 404 }) : new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

/**
 * Secrets pasted in a terminal or the dashboard can carry a newline or a stray
 * space, which makes fetch throw "Invalid header value". Trim string values,
 * and say which secret still has a character no header can carry.
 */
export function cleanEnv(env) {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') continue;
    out[k] = v.trim();
    if (/[^\x20-\x7e]/.test(out[k])) throw new Error(`${k} có ký tự lạ (độ dài ${out[k].length}), đặt lại secret này`);
  }
  return out;
}

export default {
  async scheduled(_event, rawEnv) {
    await fastPoll(cleanEnv(rawEnv));
  },

  async fetch(request, rawEnv) {
    const env = cleanEnv(rawEnv);
    const { pathname } = new URL(request.url);
    const paste = pathname.match(/^\/paste\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && paste) return readPaste(request, env, paste[1]);
    if (request.method === 'GET' && pathname === '/bids.json') return bidsJson(request, env);
    if (request.method !== 'POST' || pathname !== '/telegram') return new Response('not found', { status: 404 });
    // Telegram sends the secret given to setWebhook; anything else is not Telegram.
    if (!env.TG_WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    const update = await request.json().catch(() => null);
    if (update?.callback_query) await onTap(update.callback_query, env);
    else if (update?.message) await onMessage(update.message, env);
    return new Response('ok');
  },
};
