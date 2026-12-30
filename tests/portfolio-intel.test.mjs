import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePortfolioIntel,
  resolveEntity,
  normalizeSector,
  buildDataFreshnessStatus,
  buildRadarTrimPlan
} from '../tools/stock-tracker/portfolio-intel.js';
import {
  buildStockPortfolioMetrics,
  buildAiAdvisorPrompt
} from '../core/ai-advisor.js';

const MOCK_TW_STOCKS = [
  {
    code: '2330',
    name: '台積電',
    industry: '半導體業',
    price: 900,
    sixAvg: 3.5,
    fairValue: 1050,
    marginOfSafetyPct: 14.3
  },
  {
    code: '3711',
    name: '日月光投控',
    industry: '半導體業',
    price: 150,
    sixAvg: 1.7, // low score -> bearish & red alert when high weight
    fairValue: 140,
    marginOfSafetyPct: -7.1
  }
];

const MOCK_US_STOCKS = [
  {
    code: 'TSM',
    name: 'Taiwan Semiconductor',
    sector: 'Technology',
    industry: 'Semiconductors',
    price: 180,
    finHealth: { avgScore: 4.4, healthColor: 'GREEN' },
    fairValueEval: { fairValue: 220, marginOfSafetyPct: 18.2 }
  },
  {
    code: 'GOOG',
    name: 'Alphabet Class C',
    sector: 'Communication Services',
    industry: 'Internet Content & Information',
    price: 175,
    finHealth: { avgScore: 4.5, healthColor: 'GREEN' },
    fairValueEval: { fairValue: 210, marginOfSafetyPct: 16.7 }
  },
  {
    code: 'GOOGL',
    name: 'Alphabet Class A',
    sector: 'Communication Services',
    industry: 'Internet Content & Information',
    price: 174,
    finHealth: { avgScore: 4.5, healthColor: 'GREEN' },
    fairValueEval: { fairValue: 210, marginOfSafetyPct: 17.1 }
  },
  {
    code: 'MEME',
    name: 'Meme Speculative Corp',
    sector: 'Consumer Cyclical',
    industry: 'Specialty Retail',
    price: 12,
    finHealth: { avgScore: 1.5, healthColor: 'RED' },
    fairValueEval: { fairValue: 8, marginOfSafetyPct: -50.0 }
  }
];

const MOCK_STATE = {
  stock: {
    overview: [
      { 代號: '2330.TW', 名稱: '台積電', 市場: 'TW', 類型: '核心', 剩餘股數: 1000, '市值(TWD)': 300000, '成本(TWD)': 250000, '未實現(TWD)': 50000 },
      { 代號: 'TSM', 名稱: 'TSMC ADR', 市場: 'US', 類型: '核心', 剩餘股數: 50, '市值(TWD)': 200000, '成本(TWD)': 180000, '未實現(TWD)': 20000 },
      { 代號: '3711.TW', 名稱: '日月光投控', 市場: 'TW', 類型: '核心', 剩餘股數: 1000, '市值(TWD)': 150000, '成本(TWD)': 160000, '未實現(TWD)': -10000 },
      { 代號: 'GOOG', 名稱: 'Alphabet C', 市場: 'US', 類型: '成長', 剩餘股數: 30, '市值(TWD)': 150000, '成本(TWD)': 140000, '未實現(TWD)': 10000 },
      { 代號: 'GOOGL', 名稱: 'Alphabet A', 市場: 'US', 類型: '成長', 剩餘股數: 20, '市值(TWD)': 150000, '成本(TWD)': 140000, '未實現(TWD)': 10000 },
      { 代號: 'MEME', 名稱: 'Meme Corp', 市場: 'US', 類型: '樂透型', 剩餘股數: 100, '市值(TWD)': 50000, '成本(TWD)': 80000, '未實現(TWD)': -30000 }
    ]
  }
};

test('Entity Grouping merges 2330.TW + TSM and GOOG + GOOGL and exposes true Entity HHI > nominal HHI', () => {
  assert.equal(resolveEntity('2330.TW').entityId, 'TSMC');
  assert.equal(resolveEntity('TSM').entityId, 'TSMC');
  assert.equal(resolveEntity('GOOG').entityId, 'ALPHABET');
  assert.equal(resolveEntity('GOOGL').entityId, 'ALPHABET');
  assert.equal(resolveEntity('3711.TW').entityId, 'ASE');
  assert.equal(resolveEntity('ASX').entityId, 'ASE');

  const intel = analyzePortfolioIntel(MOCK_STATE, {
    twStocks: MOCK_TW_STOCKS,
    usStocks: MOCK_US_STOCKS
  });

  // Total = 1,000,000: TSMC = 50% (30% + 20%), Alphabet = 30% (15% + 15%), ASE = 15%, MEME = 5%
  assert.equal(intel.holdingCount, 6);
  assert.equal(intel.entityCount, 4);
  assert.equal(intel.mergedEntities.length, 2);
  assert.equal(intel.entityConcentration.top1WeightPct, 50);
  // Nominal HHI = 30^2 + 20^2 + 15^2 + 15^2 + 15^2 + 5^2 = 900+400+225+225+225+25 = 2000
  // Entity HHI  = 50^2 + 30^2 + 15^2 + 5^2 = 2500 + 900 + 225 + 25 = 3650
  assert.equal(intel.nominalHhi, 2000);
  assert.equal(intel.entityHhi, 3650);
  assert.ok(intel.hhiDelta > 1500);
});

test('Sector Exposure accurately sums cross-market Semiconductor exposure (2330 + TSM + 3711 = 65%)', () => {
  assert.equal(normalizeSector('', '半導體業', '2330', 'TW'), '半導體');
  assert.equal(normalizeSector('Technology', 'Semiconductors', 'TSM', 'US'), '半導體');
  assert.equal(normalizeSector('', '', 'SMH', 'US'), '半導體');
  assert.equal(normalizeSector('', '', '0050', 'TW'), 'ETF／大盤指數');

  const intel = analyzePortfolioIntel(MOCK_STATE, {
    twStocks: MOCK_TW_STOCKS,
    usStocks: MOCK_US_STOCKS
  });

  const semi = intel.sectorExposure.find((s) => s.sector === '半導體');
  assert.ok(semi);
  assert.equal(semi.weightPct, 65);
  assert.equal(semi.count, 3);
});

test('Automatic Red-Light Alerts trigger for High Weight + Low Score AND Lottery Deep Loss', () => {
  const intel = analyzePortfolioIntel(MOCK_STATE, {
    twStocks: MOCK_TW_STOCKS,
    usStocks: MOCK_US_STOCKS
  });

  // 3711 (15% weight, 1.7/4 score) -> HIGH_WEIGHT_LOW_SCORE
  const ase = intel.getHoldingIntel('3711.TW', 'TW');
  assert.equal(ase.hasRedAlert, true);
  assert.ok(ase.redAlerts.some((a) => a.code === 'HIGH_WEIGHT_LOW_SCORE'));

  // MEME (5% weight, 樂透型, -37.5% ROI) -> LOTTERY_DEEP_LOSS
  const meme = intel.getHoldingIntel('MEME', 'US');
  assert.equal(meme.hasRedAlert, true);
  assert.ok(meme.redAlerts.some((a) => a.code === 'LOTTERY_DEEP_LOSS'));

  // 2330 (30% weight, 3.5/4 score) -> NO red alert
  const tsmc = intel.getHoldingIntel('2330.TW', 'TW');
  assert.equal(tsmc.hasRedAlert, false);

  assert.equal(intel.redAlertCount, 2);
});

test('AI Advisor receives non-zero sopCrossCheck, entityConcentration, sectorExposure, and respects privacy masking', () => {
  const intel = analyzePortfolioIntel(MOCK_STATE, {
    twStocks: MOCK_TW_STOCKS,
    usStocks: MOCK_US_STOCKS
  });

  const metricsMasked = buildStockPortfolioMetrics(MOCK_STATE, {
    maskAmounts: true,
    portfolioIntel: intel
  });

  assert.equal(metricsMasked.sopCrossCheck.bullishCount, 4); // 2330, TSM, GOOG, GOOGL
  assert.equal(metricsMasked.sopCrossCheck.bearishCount, 2); // 3711, MEME
  assert.equal(metricsMasked.entityConcentration.entityHhi, 3650);
  assert.equal(metricsMasked.redAlertCount, 2);
  assert.ok(Array.isArray(metricsMasked.sectorExposure) && metricsMasked.sectorExposure.length > 0);
  // Privacy check: no marketTwd leaked in sectorExposure when maskAmounts=true
  assert.equal(metricsMasked.sectorExposure[0].marketTwd, undefined);

  const built = buildAiAdvisorPrompt(MOCK_STATE, {
    scope: 'stock',
    maskAmounts: true,
    portfolioIntel: intel
  });
  assert.ok(built.prompt.includes('entityConcentration'));
  assert.ok(built.prompt.includes('sectorExposure'));
  assert.ok(built.prompt.includes('"bullishCount": 4'));
});

test('buildDataFreshnessStatus detects missing US/TW GoodStock indices and degrades cleanly', () => {
  const degradedIntel = analyzePortfolioIntel(MOCK_STATE, { twStocks: MOCK_TW_STOCKS, usStocks: [] });
  const fresh = buildDataFreshnessStatus(degradedIntel, MOCK_STATE);
  assert.equal(fresh.isDegraded, true);
  assert.ok(fresh.reasons.some((r) => r.includes('美股')));

  const fullIntel = analyzePortfolioIntel(MOCK_STATE, { twStocks: MOCK_TW_STOCKS, usStocks: MOCK_US_STOCKS });
  const okFresh = buildDataFreshnessStatus(fullIntel, MOCK_STATE);
  assert.equal(okFresh.isDegraded, false);
});

test('buildRadarTrimPlan prioritizes Red Alerts & Low Scores and lowers Entity HHI under Yellow/Red stress test', () => {
  const intel = analyzePortfolioIntel(MOCK_STATE, { twStocks: MOCK_TW_STOCKS, usStocks: MOCK_US_STOCKS });
  const yellowPlan = buildRadarTrimPlan(MOCK_STATE, intel, { simulateMode: 'YELLOW' });
  assert.equal(yellowPlan.targetPosPct, 55);
  assert.equal(yellowPlan.recommendedTrimTwd, 450000);
  assert.ok(yellowPlan.suggestions.length >= 2);
  // First two priority trims should be 3711 (High weight + low score red alert) and MEME (Lottery deep loss red alert)
  const top2Codes = yellowPlan.suggestions.slice(0, 2).map((s) => s.code);
  assert.ok(top2Codes.includes('3711.TW'));
  assert.ok(top2Codes.includes('MEME'));

  const liveGreen = buildRadarTrimPlan(MOCK_STATE, intel, { radarSummary: { score: 20, targetPos: 100 } });
  assert.equal(liveGreen.recommendedTrimTwd, 0);
  assert.equal(liveGreen.suggestions.length, 0);
});
