import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTwQuarterAnnounceDate,
  classifyEventConsistency,
  evaluateTimeMachine,
  buildTwRevenueTimeMachine,
  getNextEarningsInfo
} from '../tools/goodstock/time-machine.js';
import { GoodStockCore } from '../tools/goodstock/core.js';
import { UsGoodStockCore } from '../tools/goodstock/us-core.js';

test('getTwQuarterAnnounceDate maps TW statutory deadlines accurately', () => {
  assert.equal(getTwQuarterAnnounceDate('2025Q1'), '2025-05-15');
  assert.equal(getTwQuarterAnnounceDate('2025Q2'), '2025-08-14');
  assert.equal(getTwQuarterAnnounceDate('2025Q3'), '2025-11-14');
  assert.equal(getTwQuarterAnnounceDate('2025Q4'), '2026-03-31');
  assert.equal(getTwQuarterAnnounceDate('INVALID'), null);
});

test('classifyEventConsistency categorizes all 4 quadrants + pending cleanly', () => {
  assert.equal(classifyEventConsistency(0.6, 15.0).key, 'aligned');
  assert.equal(classifyEventConsistency(-0.5, -12.0).key, 'aligned');
  assert.equal(classifyEventConsistency(0.5, 1.0).key, 'lagging');
  assert.equal(classifyEventConsistency(0.0, 10.0).key, 'leading');
  assert.equal(classifyEventConsistency(0.8, -14.0).key, 'divergent');
  assert.equal(classifyEventConsistency(-0.8, 18.0).key, 'divergent');
  assert.equal(classifyEventConsistency(null, 10.0).key, 'pending');
});

test('evaluateTimeMachine computes high consistency score for aligned US stock', () => {
  const mockUsStock = {
    code: 'TESTUS',
    name: 'Test Corp',
    finHealth: {
      yearlyHistory: [
        { fy: 2022, avgScore: 2.5, healthColor: 'YELLOW' },
        { fy: 2023, avgScore: 3.2, healthColor: 'GREEN' },
        { fy: 2024, avgScore: 3.9, healthColor: 'GREEN' },
        { fy: 2025, avgScore: 4.4, healthColor: 'GREEN' }
      ]
    },
    eventBacktest: [
      { period: 'FY2023', announceDate: '2024-02-28', priceAtT0: 100, priceT60: 122, retT60: 22.0, excessT60: 15.0, priceT20: 108, retT20: 8.0 },
      { period: 'FY2024', announceDate: '2025-02-28', priceAtT0: 130, priceT60: 162.5, retT60: 25.0, excessT60: 18.0, priceT20: 140, retT20: 7.7 },
      { period: 'FY2025', announceDate: '2026-02-28', priceAtT0: 170, priceT60: 195.5, retT60: 15.0, excessT60: 10.0, priceT20: 178, retT20: 4.7 }
    ]
  };

  const rep = UsGoodStockCore.getTimeMachineReport(mockUsStock, { horizon: 'T60' });
  assert.equal(rep.market, 'US');
  assert.equal(rep.validCount, 3);
  assert.equal(rep.counts.aligned, 3);
  assert.ok(rep.consistencyScore >= 80, `Expected >= 80, got ${rep.consistencyScore}`);
  assert.equal(rep.grade.tone, 'emerald');
  assert.equal(rep.events[0].period, 'FY2025'); // newest first
});

test('evaluateTimeMachine returns low consistency score for divergent stock & graceful degradation for <2 events', () => {
  const divergentStock = {
    code: 'DIVG',
    quarters: [{ q: '2024Q4' }, { q: '2025Q1' }, { q: '2025Q2' }],
    eventBacktest: [
      { period: '2025Q1', announceDate: '2025-05-15', priceAtT0: 100, priceT60: 80, retT60: -20.0 },
      { period: '2025Q2', announceDate: '2025-08-14', priceAtT0: 80, priceT60: 110, retT60: 37.5 }
    ]
  };
  const rep = evaluateTimeMachine(divergentStock, {
    market: 'TW',
    horizon: 'T60',
    twScoreSeries: [
      { period: '2024Q4', score: 2.0 },
      { period: '2025Q1', score: 3.5 },
      { period: '2025Q2', score: 1.5 }
    ]
  });
  assert.equal(rep.counts.divergent, 2);
  assert.ok(rep.consistencyScore < 30, `Expected < 30, got ${rep.consistencyScore}`);
  assert.equal(rep.grade.tone, 'rose');

  // Insufficient data (<2 valid events) -> null score, no crash
  const emptyRep = evaluateTimeMachine({ code: 'NEW', quarters: [] }, { market: 'TW' });
  assert.equal(emptyRep.consistencyScore, null);
  assert.equal(emptyRep.grade.label, '資料不足');
});

test('buildTwRevenueTimeMachine truncates at cutoffYm, applies forecastYoY, and back-calculates full-year YoY%', () => {
  const monthlyRevenues = [];
  // 2025 full year: 100M per month = 1200M
  for (let m = 1; m <= 12; m++) {
    monthlyRevenues.push({ ym: `2025-${String(m).padStart(2, '0')}`, revM: 100, mom: 0, yoy: 10, cumYoY: 10 });
  }
  // 2026 Jan-Dec actuals exist, but we truncate at 2026-09 (150M/month)
  for (let m = 1; m <= 12; m++) {
    monthlyRevenues.push({ ym: `2026-${String(m).padStart(2, '0')}`, revM: 150, mom: 0, yoy: 50, cumYoY: 50 });
  }
  const stock = { code: '2383', monthlyRevenues };

  // 1) Truncate at 2026-09 without forecast -> 9 published, 3 missing
  const tm1 = GoodStockCore.getRevenueTimeMachine(stock, '2026-09');
  assert.equal(tm1.publishedCount, 9);
  assert.equal(tm1.estimatedCount, 0);
  assert.equal(tm1.missingCount, 3);
  assert.equal(tm1.prevYearTotalM, 1200);
  assert.equal(tm1.combinedTotalM, 1350);
  assert.equal(tm1.impliedFullYearYoYPct, null);

  // 2) Apply forecastYoYPct = 20% for Oct-Dec (100 * 1.2 = 120M * 3 = 360M; total = 1710M; YoY = +42.5%)
  const tm2 = GoodStockCore.getRevenueTimeMachine(stock, '2026-09', { forecastYoYPct: 20 });
  assert.equal(tm2.publishedCount, 9);
  assert.equal(tm2.estimatedCount, 3);
  assert.equal(tm2.missingCount, 0);
  assert.equal(tm2.combinedTotalM, 1710);
  assert.equal(tm2.impliedFullYearYoYPct, 42.5);

  // 3) Manual override for 2026-12 = 200M -> total = 1350 + 120 + 120 + 200 = 1790M
  const tm3 = buildTwRevenueTimeMachine(stock, '2026-09', {
    forecastYoYPct: 20,
    manualForecasts: { '2026-12': 200 }
  });
  assert.equal(tm3.combinedTotalM, 1790);
  assert.equal(tm3.impliedFullYearYoYPct, 49.17);
});

test('GoodStockUI renders TW & US Time Machine blocks including blind-test mode cleanly', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();

  const twStock = {
    code: '2383',
    name: '台光電',
    quarters: [
      { q: '2024Q2', opMargin: 15, eps: 5, revYoY: 30, netProfitYoY: 35, invTurnover: 4, fcfM: 500 },
      { q: '2024Q3', opMargin: 16, eps: 6, revYoY: 40, netProfitYoY: 45, invTurnover: 4.2, fcfM: 600 },
      { q: '2024Q4', opMargin: 17, eps: 7, revYoY: 50, netProfitYoY: 55, invTurnover: 4.5, fcfM: 700 },
      { q: '2025Q1', opMargin: 18, eps: 8, revYoY: 60, netProfitYoY: 65, invTurnover: 4.8, fcfM: 800 },
      { q: '2025Q2', opMargin: 19, eps: 9, revYoY: 70, netProfitYoY: 75, invTurnover: 5.0, fcfM: 900 }
    ],
    monthlyRevenues: [
      { ym: '2025-01', revM: 1000, mom: 5, yoy: 20, cumYoY: 20 },
      { ym: '2025-02', revM: 1100, mom: 10, yoy: 25, cumYoY: 22 }
    ],
    eventBacktest: [
      { period: '2025Q1', announceDate: '2025-05-15', priceAtT0: 500, priceT60: 620, retT60: 24.0 },
      { period: '2025Q2', announceDate: '2025-08-14', priceAtT0: 630, priceT60: 756, retT60: 20.0 }
    ]
  };

  const twHtml = ui._renderTimeMachineBlock(twStock, 'TW');
  assert.ok(twHtml.includes('時光機驗證'));
  assert.ok(twHtml.includes('月營收時光機'));
  assert.ok(twHtml.includes('2025Q2'));

  ui.tmBlindMode = true;
  const usStock = {
    code: 'NVDA',
    name: 'NVIDIA',
    finHealth: {
      yearlyHistory: [
        { fy: 2023, avgScore: 3.8, healthColor: 'GREEN' },
        { fy: 2024, avgScore: 4.6, healthColor: 'GREEN' }
      ]
    },
    eventBacktest: [
      { period: 'FY2024', announceDate: '2025-02-28', priceAtT0: 120, priceT60: 150, retT60: 25.0, excessT60: 18.0 }
    ]
  };
  const usBlindHtml = ui._renderTimeMachineBlock(usStock, 'US', { embedded: true });
  assert.ok(usBlindHtml.includes('揭曉未來股價'));
  assert.ok(!usBlindHtml.includes('+25.0%'));
  assert.ok(usBlindHtml.includes('下一次財報倒數'));
});

test('getNextEarningsInfo computes countdown and imminent alert for both US and TW', () => {
  const fixedNow = new Date('2026-05-10T00:00:00Z');

  // US imminent (5 days left -> alert)
  const usImm = getNextEarningsInfo({ nextEarningsDate: '2026-05-15' }, 'US', fixedNow);
  assert.equal(usImm.dateStr, '2026-05-15');
  assert.equal(usImm.daysLeft, 5);
  assert.equal(usImm.isImminent, true);

  // US missing
  const usMiss = getNextEarningsInfo({}, 'US', fixedNow);
  assert.equal(usMiss.dateStr, null);
  assert.equal(usMiss.isImminent, false);

  // TW statutory Q1 deadline (2026-05-15 -> 5 days left) + monthly revenue (2026-05-10 -> 0 days)
  const twInfo = getNextEarningsInfo({}, 'TW', fixedNow);
  assert.equal(twInfo.periodLabel, '2026Q1 季報');
  assert.equal(twInfo.dateStr, '2026-05-15');
  assert.equal(twInfo.daysLeft, 5);
  assert.equal(twInfo.isImminent, true);
  assert.equal(twInfo.nextRevDateStr, '2026-05-10');
});
