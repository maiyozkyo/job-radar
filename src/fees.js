// Freelancer.com fees (freelancer.com/feesandcharges, checked 2026-11-16):
// fixed price 10% or $5, whichever is greater; hourly 10%.

const round2 = (n) => Math.round(n * 100) / 100;
const afterFees = (amount, budgetType) =>
  round2(budgetType === 'hourly' ? amount * 0.9 : amount - Math.max(amount * 0.1, 5));

/** @param {import('./job.js').Job} job @returns {number|null} */
export function netUsd(job) {
  if (job.source !== 'freelancer' || job.budgetMaxUsd == null) return null;
  return afterFees(job.budgetMaxUsd, job.budgetType);
}

/**
 * A bid for a Freelancer job from Claude's hours estimate: hours × rate (fixed)
 * or the rate (hourly), kept inside the client's range. `days` assumes evening
 * work at `hoursPerDay` plus one day of slack. `underpaid` means the work is
 * worth more than the client's maximum. `discount` (e.g. 0.75) lowers the bid
 * below the rate to win the first reviews; `wantUsd` stays at the full rate.
 * `floorUsd` is the lowest bid allowed (config `minFixedUsd`); `lowballHourlyUsd` and `lowballFactorOfAvg` lower fixed bids (see below).
 * @param {{ rate: number, hoursPerDay: number, discount?: number, floorUsd?: number, lowballHourlyUsd?: number, lowballFactorOfAvg?: number }} opts
 */
export function suggestBid(job, hours, { rate, hoursPerDay, discount = 1, floorUsd = 0, lowballHourlyUsd = 0, lowballFactorOfAvg = 0.9 }) {
  if (job.source !== 'freelancer' || job.budgetMaxUsd == null || !(hours > 0)) return null;
  const min = job.budgetMinUsd ?? 0;
  const max = job.budgetMaxUsd;
  const hourly = job.budgetType === 'hourly';
  const wantUsd = hourly ? rate : Math.round(hours * rate * 100) / 100;
  const off = discount > 0 && discount < 1 ? discount : 1;
  const clamp = (n) => Math.min(Math.max(n, min), max);
  const atRate = (k) => clamp(hourly ? Math.round(rate * k * 100) / 100 : Math.round((wantUsd * k) / 5) * 5);
  let amountUsd = atRate(off);
  // Fixed price, low bid for the first reviews: max(floor, hours x lowballHourlyUsd), never above
  // the price computed above, 0.9 x the project's current average bid (when known; the average
  // is converted at the project's own rate), or the client's maximum; never below the floor or
  // the client's minimum. Off when lowballHourlyUsd is not set.
  let capped = false;
  if (!hourly && lowballHourlyUsd > 0) {
    let target = Math.min(Math.max(floorUsd, Math.round(hours * lowballHourlyUsd)), amountUsd);
    if (job.avgBidUsd > 0) target = Math.min(target, Math.round(job.avgBidUsd * lowballFactorOfAvg));
    target = Math.min(Math.max(target, floorUsd, min), max);
    capped = target < amountUsd;
    amountUsd = target;
  }
  return {
    amountUsd,
    unit: hourly ? '/h' : '',
    hours,
    days: Math.ceil(hours / hoursPerDay) + 1,
    netUsd: afterFees(amountUsd, job.budgetType),
    wantUsd,
    underpaid: wantUsd > max,
    discounted: !capped && amountUsd < atRate(1),
    capped,
  };
}

/**
 * A provisional bid when Claude gave no hours (the post names no volume): a bit
 * under the average bid, or mid-budget when nobody has bid yet; hourly jobs use
 * the rate. The alert labels it, and nothing is sent until the owner taps.
 */
export function provisionalBid(job, { rate, hoursPerDay, floorUsd = 0, lowballFactorOfAvg = 0.9 }) {
  if (job.source !== 'freelancer' || job.budgetMaxUsd == null) return null;
  const hourly = job.budgetType === 'hourly';
  const min = job.budgetMinUsd ?? 0;
  const guess = hourly ? rate : Math.round(job.avgBidUsd > 0 ? job.avgBidUsd * lowballFactorOfAvg : (min + job.budgetMaxUsd) / 2);
  const amountUsd = Math.min(Math.max(guess, min, hourly ? 0 : floorUsd), job.budgetMaxUsd);
  const days = hourly ? 7 : Math.ceil(amountUsd / rate / hoursPerDay) + 1;
  return { amountUsd, unit: hourly ? '/h' : '', hours: null, days, netUsd: afterFees(amountUsd, job.budgetType), wantUsd: amountUsd, underpaid: false, discounted: false, capped: false, provisional: true };
}

/**
 * Splits a fixed-price bid over Claude's milestone names: one milestone takes
 * the whole amount; two take about 40% / 60% in whole dollars, always adding
 * up to the bid. Hourly bids and missing names give [].
 * @param {ReturnType<typeof suggestBid>} bid
 * @param {string[]} names
 * @returns {{ name: string, amountUsd: number }[]}
 */
export function splitMilestones(bid, names) {
  if (!bid || bid.unit !== '' || !names?.length) return [];
  if (names.length === 1 || bid.amountUsd < 20) return [{ name: names[0], amountUsd: bid.amountUsd }];
  const first = Math.round(bid.amountUsd * 0.4);
  return [{ name: names[0], amountUsd: first }, { name: names[1], amountUsd: Math.round((bid.amountUsd - first) * 100) / 100 }];
}
