import { test } from 'node:test';
import assert from 'node:assert/strict';
import { netUsd } from '../src/fees.js';
import { loadConfig } from '../src/job.js';

const fl = (budgetType, budgetMaxUsd) => ({ source: 'freelancer', budgetType, budgetMaxUsd });

test('fixed price takes 10% or $5, whichever is greater', () => {
  assert.equal(netUsd(fl('fixed', 30)), 25);
  assert.equal(netUsd(fl('fixed', 40)), 35);
  assert.equal(netUsd(fl('fixed', 100)), 90);
});

test('hourly takes 10%', () => {
  assert.equal(netUsd(fl('hourly', 20)), 18);
});

test('unknown budget or non-Freelancer source has no net', () => {
  assert.equal(netUsd(fl('fixed', null)), null);
  assert.equal(netUsd({ source: 'remoteok', budgetType: 'salary', budgetMaxUsd: 5000 }), null);
});

test('config holds the spec floors and thresholds', () => {
  const c = loadConfig();
  assert.equal(c.minFixedUsd, 30);
  assert.equal(c.minHourlyUsd, 15);
  assert.equal(c.maxBidCount, 15);
  assert.equal(c.alertScore, 7);
  assert.equal(c.freelancerAlertScore, 6);
  assert.equal(c.digestDraftScore, 8);
});

import { provisionalBid, suggestBid } from '../src/fees.js';

test('provisionalBid: average, mid-budget, limits, hourly, other sources', () => {
  const o = { rate: 25, hoursPerDay: 5, floorUsd: 15 };
  const j = (min, max, avgBidUsd = null, budgetType = 'fixed') => ({ source: 'freelancer', budgetType, budgetMinUsd: min, budgetMaxUsd: max, avgBidUsd });
  const b = provisionalBid(j(30, 250, 90), o);
  assert.deepEqual([b.amountUsd, b.days, b.hours, b.provisional], [81, 2, null, true]);
  assert.equal(provisionalBid(j(30, 250), o).amountUsd, 140, 'no bids yet: mid-budget');
  assert.equal(provisionalBid(j(30, 250, 20), o).amountUsd, 30, 'client minimum');
  assert.equal(provisionalBid(j(5, 250, 6), o).amountUsd, 15, 'our floor');
  assert.equal(provisionalBid(j(30, 60, 400), o).amountUsd, 60, 'client maximum');
  const h = provisionalBid(j(10, 20, 15, 'hourly'), o);
  assert.deepEqual([h.amountUsd, h.unit, h.days], [20, '/h', 7]);
  assert.equal(provisionalBid({ ...j(30, 250), source: 'remoteok' }, o), null);
  assert.equal(provisionalBid(j(null, null), o), null);
});

const opts = { rate: 20, hoursPerDay: 2 };
const job = (budgetType, budgetMinUsd, budgetMaxUsd, source = 'freelancer') => ({ source, budgetType, budgetMinUsd, budgetMaxUsd });

test('fixed bid = hours × rate inside the client range, with net and evening days', () => {
  assert.deepEqual(suggestBid(job('fixed', 30, 150), 6, opts),
    { amountUsd: 120, unit: '', hours: 6, days: 4, netUsd: 108, wantUsd: 120, underpaid: false, discounted: false, capped: false });
});

test('fixed bid is capped at the budget and flagged when the work is worth more', () => {
  const b = suggestBid(job('fixed', 50, 100), 8, opts);
  assert.equal(b.amountUsd, 100);
  assert.equal(b.wantUsd, 160);
  assert.equal(b.underpaid, true);
});

test('fixed bid is raised to the client minimum and rounded to $5', () => {
  assert.equal(suggestBid(job('fixed', 200, 400), 3, opts).amountUsd, 200);
  assert.equal(suggestBid(job('fixed', 10, 400), 3.3, opts).amountUsd, 65);
});

test('hourly bid is the rate inside the range', () => {
  const b = suggestBid(job('hourly', 15, 25), 10, opts);
  assert.equal(b.amountUsd, 20);
  assert.equal(b.unit, '/h');
  assert.equal(b.netUsd, 18);
  assert.equal(b.underpaid, false);
  assert.equal(suggestBid(job('hourly', 10, 15), 10, opts).underpaid, true);
});

test('no bid without hours, budget or a Freelancer job', () => {
  assert.equal(suggestBid(job('fixed', 30, 150), null, opts), null);
  assert.equal(suggestBid(job('fixed', null, null), 5, opts), null);
  assert.equal(suggestBid(job('salary', null, 90000, 'remoteok'), 5, opts), null);
});

import { splitMilestones } from '../src/fees.js';

test('two milestones split about 40/60 and add up to the bid', () => {
  const bid = suggestBid(job('fixed', 250, 750), 14, opts); // $280
  assert.deepEqual(splitMilestones(bid, ['Demo', 'Hand-over']),
    [{ name: 'Demo', amountUsd: 112 }, { name: 'Hand-over', amountUsd: 168 }]);
  const odd = splitMilestones({ ...bid, amountUsd: 65 }, ['a', 'b']);
  assert.equal(odd[0].amountUsd + odd[1].amountUsd, 65);
});

test('one milestone takes the whole bid; hourly or no names give none', () => {
  const bid = suggestBid(job('fixed', 30, 150), 6, opts);
  assert.deepEqual(splitMilestones(bid, ['Fix']), [{ name: 'Fix', amountUsd: 120 }]);
  assert.deepEqual(splitMilestones(suggestBid(job('hourly', 15, 25), 10, opts), ['x']), []);
  assert.deepEqual(splitMilestones(bid, []), []);
  assert.deepEqual(splitMilestones(null, ['x']), []);
});

test('first-job discount lowers the bid, keeps the full value, stays in budget', () => {
  const d = { ...opts, discount: 0.75 };
  const b = suggestBid(job('fixed', 30, 400), 10, d);
  assert.equal(b.amountUsd, 150);
  assert.equal(b.wantUsd, 200);
  assert.equal(b.discounted, true);
  assert.equal(suggestBid(job('fixed', 30, 400), 10, opts).discounted, false);
  // the client's minimum wins over the discount
  assert.equal(suggestBid(job('fixed', 200, 400), 10, d).discounted, false);
  assert.equal(suggestBid(job('hourly', 10, 25), 10, d).amountUsd, 15);
});

test('config starts with the first-job discount on', () => {
  assert.equal(loadConfig().firstJobDiscount, 0.75);
});

test('low first-review bid: floor, hours, average, budget max, unknown average, hourly', () => {
  const o = { ...opts, floorUsd: 15, lowballHourlyUsd: 10, lowballFactorOfAvg: 0.9, discount: 0.75 };
  const j = (min, max, avg = null) => ({ ...job('fixed', min, max), avgBidUsd: avg });
  assert.equal(suggestBid(j(10, 400), 1, o).amountUsd, 15, 'floor wins over 1 h x 10');
  assert.equal(suggestBid(j(10, 400), 3, o).amountUsd, 30, 'hours-based price wins (3 x 10)');
  const a = suggestBid(j(10, 400, 18), 3, o);
  assert.equal(a.amountUsd, 16, 'average cap wins (0.9 x 18)');
  assert.equal(a.capped, true);
  assert.equal(suggestBid(j(10, 25), 8, o).amountUsd, 25, 'budget max');
  assert.equal(suggestBid(j(10, 400, 250), 12, o).amountUsd, 120, 'large job: 12 x 10');
  assert.equal(suggestBid(j(10, 400, 5), 3, o).amountUsd, 15, 'tiny average never goes below the floor');
  assert.equal(suggestBid(j(40, 400, 20), 3, o).amountUsd, 40, 'client minimum');
  assert.equal(suggestBid(j(10, 400, 0), 3, o).amountUsd, 30, '0 average ignored');
  assert.equal(suggestBid(j(10, 400), 1, { ...o, lowballHourlyUsd: 0 }).amountUsd, 15, 'off: computed price (1 h x 20 x 0.75 = 15)');
  assert.equal(suggestBid(j(10, 400), null, o), null, 'unknown hours: no suggested bid at all (existing behaviour)');
  assert.equal(suggestBid({ ...job('hourly', 10, 60), avgBidUsd: 12 }, 8, o).amountUsd, 15, 'hourly unchanged: 20 x 0.75');
});

test('non-USD project: the average is compared at the project own rate', () => {
  const o = { ...opts, floorUsd: 15, lowballHourlyUsd: 10 };
  // avg 3000 INR at 0.012 USD = 36 USD; 0.9 x 36 = 32; hours part 5 x 10 = 50
  assert.equal(suggestBid({ ...job('fixed', 10, 400), avgBidUsd: 36 }, 5, o).amountUsd, 32);
});
