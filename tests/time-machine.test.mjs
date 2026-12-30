import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTwQuarterAnnounceDate,
  classifyEventConsistency,
  evaluateTimeMachine,
  buildTwRevenueTimeMachine,
  getNextEarningsInfo,
  getSopCalibrationSchema,
  normalizeSopParams,
  classifySopSignal,
  evaluateSopAccuracy,
  evaluateMarketSopAccuracy,
  compareSopParams,
  buildSopCalibrationPrompt,
  parseAiSopCalibrationResponse,
  previewSopFilteredStocks,
  parseAiStockValuationResponse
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

test('normalizeSopParams enforces TW/US guardrails and non-overlapping thresholds', () => {
  const twSchema = getSopCalibrationSchema('TW');
  assert.equal(twSchema.market, 'TW');
  assert.equal(twSchema.defaults.bullishMinScore, 3.0);

  // Out-of-bounds values get clamped cleanly
  const twNorm = normalizeSopParams('TW', { bullishMinScore: 9.9, bearishMaxScore: 0.1 });
  assert.equal(twNorm.params.bullishMinScore, 3.8);
  assert.equal(twNorm.params.bearishMaxScore, 0.5);
  assert.equal(twNorm.clampedFields.length, 2);

  // Overlapping thresholds get separated (bearishMaxScore <= bullishMinScore - 0.2)
  const usOverlap = normalizeSopParams('US', { bullishMinScore: 2.6, bearishMaxScore: 2.9 });
  assert.ok(usOverlap.params.bearishMaxScore <= usOverlap.params.bullishMinScore - 0.2);
  assert.ok(usOverlap.clampedFields.some((c) => c.reason === 'must_be_below_bullishMinScore'));
});

test('classifySopSignal and evaluateSopAccuracy compute TW & US signal win rates and low-confidence warnings', () => {
  const mockUs = {
    code: 'MOCKUS',
    finHealth: {
      yearlyHistory: [
        { fy: 2022, avgScore: 3.6, healthColor: 'GREEN' },
        { fy: 2023, avgScore: 4.1, healthColor: 'GREEN' },
        { fy: 2024, avgScore: 2.8, healthColor: 'YELLOW' },
        { fy: 2025, avgScore: 1.9, healthColor: 'RED' }
      ]
    },
    eventBacktest: [
      { period: 'FY2023', announceDate: '2024-02-28', priceAtT0: 100, priceT60: 120, retT60: 20.0, excessT60: 12.0 },
      { period: 'FY2024', announceDate: '2025-02-28', priceAtT0: 120, priceT60: 126, retT60: 5.0, excessT60: -1.0 },
      { period: 'FY2025', announceDate: '2026-02-28', priceAtT0: 126, priceT60: 100, retT60: -20.6, excessT60: -25.0 }
    ]
  };

  assert.equal(classifySopSignal({ currScore: 4.1, scoreDelta: 0.5, healthColor: 'GREEN' }, 'US').key, 'bullish');
  assert.equal(classifySopSignal({ currScore: 1.9, scoreDelta: -0.9, healthColor: 'RED' }, 'US').key, 'bearish');
  assert.equal(classifySopSignal({ currScore: 2.8, scoreDelta: -1.3, healthColor: 'YELLOW' }, 'US').key, 'neutral');

  const acc = evaluateSopAccuracy(mockUs, { market: 'US', horizon: 'T60' });
  assert.equal(acc.sampleCount, 3);
  assert.equal(acc.lowConfidence, true); // 3 < 4
  assert.equal(acc.bullish.count, 1);
  assert.equal(acc.bullish.winRatePct, 100);
  assert.equal(acc.bullish.avgExcessPct, 12.0);
  assert.equal(acc.bearish.count, 1);
  assert.equal(acc.bearish.avoidRatePct, 100);
  assert.equal(acc.neutral.count, 1);
  assert.equal(acc.directional.accuracyPct, 100);
});

test('evaluateMarketSopAccuracy and compareSopParams evaluate separate markets and AI parameter calibration', () => {
  const twStocks = [
    {
      code: 'TW01',
      eventBacktest: [
        { period: '2025Q1', currScore: 3.4, prevScore: 3.0, retT60: 15.0 },
        { period: '2025Q2', currScore: 3.2, prevScore: 3.4, retT60: -10.0 },
        { period: '2025Q3', currScore: 3.6, prevScore: 3.2, retT60: 18.0 },
        { period: '2025Q4', currScore: 1.5, prevScore: 2.2, retT60: -12.0 }
      ]
    },
    {
      code: 'TW02',
      eventBacktest: [
        { period: '2025Q1', currScore: 3.5, prevScore: 3.1, retT60: 12.0 },
        { period: '2025Q2', currScore: 3.1, prevScore: 3.5, retT60: -8.0 },
        { period: '2025Q3', currScore: 1.4, prevScore: 2.0, retT60: -9.0 }
      ]
    }
  ];

  // Baseline (bullishMinDelta=0) catches 2025Q2 (declining score -> negative return)
  const mktBase = evaluateMarketSopAccuracy(twStocks, { market: 'TW', horizon: 'T60' });
  assert.equal(mktBase.market, 'TW');
  assert.equal(mktBase.stocksWithEvents, 2);
  assert.equal(mktBase.totalEvents, 7);
  assert.equal(mktBase.bullish.count, 5);
  assert.equal(mktBase.bullish.winRatePct, 60); // 3 of 5
  assert.equal(mktBase.bearish.count, 2);
  assert.equal(mktBase.bearish.avoidRatePct, 100);

  // AI Candidate: require positive momentum (bullishMinDelta = 0.2) -> filters out declining quarters!
  const cmp = compareSopParams(twStocks, {}, { bullishMinDelta: 0.2 }, { market: 'TW', horizon: 'T60' });
  assert.equal(cmp.candidate.bullish.count, 3);
  assert.equal(cmp.candidate.bullish.winRatePct, 100);
  assert.equal(cmp.delta.bullishWinRateDelta, 40);
  assert.equal(cmp.verdict, 'improved');
});

test('buildSopCalibrationPrompt and parseAiSopCalibrationResponse support fenced/prose JSON, guardrails, and market check', () => {
  const prompt = buildSopCalibrationPrompt({
    market: 'US',
    macroContext: 'VIX=18 | US10Y=4.3%',
    benchmarkT60: {
      stocksWithEvents: 440,
      totalEvents: 1653,
      signalCoveragePct: 47.2,
      calibrationScore: 50.39,
      directional: { accuracyPct: 47.0, hitCount: 367, count: 780 },
      bullish: { count: 358, winRatePct: 54.5, avgRetPct: 3.2, avgExcessPct: -2.8 },
      bearish: { count: 422, avoidRatePct: 40.8, avgRetPct: 6.0 },
      neutral: { count: 873, avgRetPct: 2.2 }
    }
  });
  assert.ok(prompt.includes('美股'));
  assert.ok(prompt.includes('VIX=18'));
  assert.ok(prompt.includes('bullishMinScore'));
  assert.ok(prompt.includes('"market": "US"'));

  // Markdown fenced JSON with out-of-bounds value -> parsed & clamped
  const aiReply = [
    '根據目前利率與美股財報表現，建議如下：',
    '```json',
    '{"market":"US","regime":"高利率震盪","rationale":"提高偏多門檻以聚焦高品質複利股","params":{"bullishMinScore":9.5,"bullishMinDelta":0.15,"requireGreenForBullish":true}}',
    '```'
  ].join('\n');
  const parsed = parseAiSopCalibrationResponse(aiReply, 'US');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.regime, '高利率震盪');
  assert.equal(parsed.params.bullishMinScore, 4.5); // clamped from 9.5 to max 4.5
  assert.equal(parsed.params.bullishMinDelta, 0.15);
  assert.equal(parsed.clampedFields.length, 1);

  // Market mismatch rejected cleanly
  const mismatch = parseAiSopCalibrationResponse(aiReply, 'TW');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes('市場不符'));

  // Invalid text rejected cleanly
  const invalid = parseAiSopCalibrationResponse('沒有任何 JSON', 'TW');
  assert.equal(invalid.ok, false);
});

test('previewSopFilteredStocks shows added/kept/removed stock diffs and UI renders AI calibration preview cleanly', async () => {
  const usStocks = [
    { code: 'AAA', name: 'Alpha', sector: 'Tech', price: 100, finHealth: { avgScore: 4.3, prevAvgScore: 3.9, healthColor: 'GREEN' } },
    { code: 'BBB', name: 'Beta', sector: 'Tech', price: 80, finHealth: { avgScore: 3.6, prevAvgScore: 3.8, healthColor: 'GREEN' } },
    { code: 'CCC', name: 'Gamma', sector: 'Health', price: 50, finHealth: { avgScore: 3.3, prevAvgScore: 3.0, healthColor: 'GREEN' } },
    { code: 'DDD', name: 'Delta', sector: 'Retail', price: 20, finHealth: { avgScore: 1.8, prevAvgScore: 2.3, healthColor: 'RED' } }
  ];

  // Candidate raises bullishMinScore to 4.0 -> AAA kept, BBB removed from bullish, DDD bearish
  const prevTighter = previewSopFilteredStocks(usStocks, { bullishMinScore: 4.0 }, { market: 'US' });
  assert.equal(prevTighter.counts.bullishCount, 1);
  assert.equal(prevTighter.bullishList[0].code, 'AAA');
  assert.equal(prevTighter.bullishList[0].diffTag, 'kept');
  assert.equal(prevTighter.counts.removedBullishCount, 1);
  assert.equal(prevTighter.removedFromBullish[0].code, 'BBB');
  assert.equal(prevTighter.counts.bearishCount, 1);
  assert.equal(prevTighter.bearishList[0].code, 'DDD');

  // Candidate lowers bullishMinScore to 3.2 -> CCC newly added!
  const prevLooser = previewSopFilteredStocks(usStocks, { bullishMinScore: 3.2 }, { market: 'US' });
  assert.equal(prevLooser.counts.bullishCount, 3);
  assert.equal(prevLooser.counts.addedBullishCount, 1);
  assert.equal(prevLooser.bullishList.find((r) => r.code === 'CCC')?.diffTag, 'added');

  // UI renders AI calibration & preview panel cleanly
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();
  ui.sopCalPanelOpen.US = true;
  ui.sopCalTrial.US = {
    parsed: { ok: true, regime: '高利率震盪', rationale: '聚焦高分股', params: prevTighter.candidateParams, clampedFields: [] },
    compare: compareSopParams([], {}, prevTighter.candidateParams, { market: 'US' }),
    preview: prevTighter
  };
  const html = ui._renderAiSopCalibrationBlock('US');
  assert.ok(html.includes('複製 AI 校準 Prompt'));
  assert.ok(html.includes('套用 AI 參數後的標的清單預覽'));
  assert.ok(html.includes('AAA'));
  assert.ok(html.includes('確認套用至 美股 SOP'));
});

test('GoodStockUI renders unified TW modal across all 5 tabs cleanly and splits TW/US market views', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();

  const sampleTw = {
    code: '2330',
    name: '台積電',
    industry: '半導體業',
    price: 1000,
    pe: 22,
    peBands: [15, 20, 25],
    quarters: [
      { q: '2024Q2', revM: 600000, opMargin: 42, eps: 9.5, revYoY: 32, netProfitYoY: 36, invTurnover: 5, fcfM: 120000 },
      { q: '2024Q3', revM: 650000, opMargin: 45, eps: 10.5, revYoY: 35, netProfitYoY: 40, invTurnover: 5.2, fcfM: 150000 },
      { q: '2024Q4', revM: 700000, opMargin: 47, eps: 12.0, revYoY: 38, netProfitYoY: 45, invTurnover: 5.4, fcfM: 180000 },
      { q: '2025Q1', revM: 720000, opMargin: 48, eps: 12.5, revYoY: 40, netProfitYoY: 48, invTurnover: 5.5, fcfM: 190000 }
    ],
    monthlyRevenues: [
      { ym: '2025-01', revM: 250000, mom: 5, yoy: 35, cumYoY: 35 },
      { ym: '2025-02', revM: 260000, mom: 4, yoy: 38, cumYoY: 36 }
    ],
    eventBacktest: [
      { period: '2025Q1', announceDate: '2025-05-15', priceAtT0: 900, priceT60: 1050, retT60: 16.7 }
    ]
  };

  for (const tab of ['fairvalue', 'ai_cal', 'six', 'timemachine', 'financials']) {
    ui.twModalTab = tab;
    const modalHtml = ui._renderTwSopInspectModal(sampleTw, ['2330']);
    assert.ok(modalHtml.includes('tw-sop-modal-dialog'), `Tab ${tab} should render modal`);
    assert.ok(!modalHtml.includes('↗ 完整健診頁'), 'Should not render redundant full-page jump button');
  }

  // openStockInfo routes TW codes to unified TW modal and US tickers to US market modal
  ui.openStockInfo('2330', 'health');
  assert.equal(ui.marketTab, 'TW');
  assert.equal(ui.twSopInspectCode, '2330');
  assert.equal(ui.twModalTab, 'six');

  ui.openStockInfo('NVDA');
  assert.equal(ui.marketTab, 'US');
  assert.equal(ui.usSopInspectCode, 'NVDA');
  assert.equal(ui.twSopInspectCode, null);
});

test('AI calibrated sopParams directly control official TW runFourStepSop and US runUsSop filtering', () => {
  // TW: raising bullishMinScore to 3.8 narrows official runFourStepSop results vs default 3.0
  const twDefault = GoodStockCore.runFourStepSop({}, { style: 'golden', limit: 100 });
  const twStrict = GoodStockCore.runFourStepSop({}, { style: 'golden', sopParams: { bullishMinScore: 3.8 }, limit: 100 });
  assert.ok(twStrict.items.length <= twDefault.items.length);

  // US: evaluateStock respects minAvgScoreOverride & minDeltaOverride
  const mockUs = {
    code: 'TESTSOP',
    name: 'Test SOP',
    sector: 'Technology',
    price: 100,
    marketCapB: 50,
    rsRating: 85,
    aboveMa200: true,
    aboveMa50: true,
    distMa50Pct: 2,
    finHealth: { avgScore: 3.7, prevAvgScore: 3.7, deltaYoY: 0.0, healthColor: 'GREEN', dims: { cap: 4 } }
  };
  const evDefault = UsGoodStockCore.evaluateStock(mockUs, 'compounder');
  const evStrict = UsGoodStockCore.evaluateStock(mockUs, 'compounder', null, { minAvgScoreOverride: 4.0 });
  assert.equal(evDefault.sop.passStep2, true);
  assert.equal(evStrict.sop.passStep2, false);
});

test('parseAiStockValuationResponse parses TW/US AI valuation JSON, enforces bounds, and rejects code mismatch', () => {
  const twReply = [
    '綜合產業週期與獲利動能，建議參數如下：',
    '```json',
    '{"market":"TW","code":"2330","fairPe":22,"fairPb":5.5,"growthRatePct":18,"discountRatePct":9.0,"peBands":[16,22,28],"forecastYoY":25,"aiRemark":"AI估 $1100-$1350 · 擴張期"}',
    '```'
  ].join('\n');
  const twRes = parseAiStockValuationResponse(twReply, 'TW', '2330');
  assert.equal(twRes.ok, true);
  assert.equal(twRes.overrides.fairPe, 22);
  assert.equal(twRes.overrides.fairPb, 5.5);
  assert.deepEqual(twRes.peBands, [16, 22, 28]);
  assert.equal(twRes.forecastYoY, 25);
  assert.ok(twRes.overrides.aiRemark.includes('擴張期'));

  // Code mismatch rejected cleanly
  const mismatch = parseAiStockValuationResponse(twReply, 'TW', '2317');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes('代號不符'));

  // US out-of-bounds clamped cleanly
  const usRes = parseAiStockValuationResponse('{"market":"US","code":"NVDA","moat":"WIDE","growthRatePct":80,"discountRatePct":2.0,"aiRemark":"寬護城河"}', 'US', 'NVDA');
  assert.equal(usRes.ok, true);
  assert.equal(usRes.overrides.moat, 'WIDE');
  assert.equal(usRes.overrides.growthRatePct, 35); // clamped max
  assert.equal(usRes.overrides.discountRatePct, 5.5); // clamped min
  assert.equal(usRes.clampedFields.length, 2);
});
