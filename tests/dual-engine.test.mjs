import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateDualEngine,
  summarizeDualEngineUniverse,
  buildDualEngineAiPrompt,
  buildDualEngineDiagnostics
} from '../tools/goodstock/dual-engine.js';

test('Engine A (TW): passes all 3 core layers and builds 30/30/40 pyramid plan', () => {
  const twOversoldValue = {
    code: '2330',
    name: '台積電',
    industry: '半導體業',
    price: 820,
    pe: 15.2,
    pe5yPct: 14.5,
    pb: 4.1,
    marketCap: 21000,
    ma20: 900,
    ma60: 960,
    bias60dPct: -14.58,
    rsi14: 26.4,
    bbLower20: 840,
    sixAvg: 3.4,
    quarters: [
      { q: '2025Q1', eps: 12.5, opMargin: 45, fcfM: 120000 },
      { q: '2025Q2', eps: 13.0, opMargin: 46, fcfM: 130000 },
      { q: '2025Q3', eps: 13.8, opMargin: 47, fcfM: 145000 },
      { q: '2025Q4', eps: 14.5, opMargin: 48, fcfM: 160000 }
    ],
    monthlyRevenues: [{ ym: '2026-01', yoy: 18.2 }]
  };

  const res = evaluateDualEngine(twOversoldValue, { market: 'TW' });
  assert.equal(res.verdict, 'ENGINE_A');
  assert.equal(res.engineA.passed, true);
  assert.equal(res.engineA.passCount, 3);
  assert.equal(res.cyclicalTrapWarning, false);
  assert.equal(res.meta.positionRole, '防禦底倉／估值修復');
  assert.equal(res.engineA.plan.tranches.length, 3);
  assert.deepEqual(res.engineA.plan.tranches.map((t) => t.ratioPct), [30, 30, 40]);
  assert.equal(res.engineA.plan.tranches[0].price, 820);
  assert.ok(res.engineA.plan.tranches[1].price < 820);
  assert.ok(res.engineA.plan.tranches[2].price < res.engineA.plan.tranches[1].price);
});

test('Engine A Guardrail: detects cyclical low-PE trap and blocks ENGINE_A', () => {
  const cyclicalTrap = {
    code: '2603',
    name: '景氣循環範例',
    price: 100,
    pe: 5.5,
    pe5yPct: 8.0,
    rsi14: 24.0,
    ma60: 125,
    bias60dPct: -20.0,
    sixAvg: 2.5,
    quarters: [
      { q: '2025Q1', eps: 8, opMargin: 35, fcfM: 5000 },
      { q: '2025Q2', eps: 6, opMargin: 28, fcfM: 4000 },
      { q: '2025Q3', eps: 3, opMargin: 19, fcfM: 2000 },
      { q: '2025Q4', eps: 1, opMargin: 10, fcfM: 1000 }
    ],
    monthlyRevenues: [{ ym: '2026-01', yoy: -38.5 }]
  };

  const res = evaluateDualEngine(cyclicalTrap, { market: 'TW' });
  assert.equal(res.cyclicalTrapWarning, true);
  assert.equal(res.engineA.passed, false);
  assert.equal(res.verdict, 'WAIT');
});

test('Engine A Watchlist (US): safety + DCF discount passed, RSI approaching oversold -> WATCH_A', () => {
  const usWatchA = {
    code: 'MSFT',
    name: 'Microsoft',
    sector: 'Technology',
    price: 360,
    marketCapB: 2680,
    freeCashflowB: 72.5,
    revenueGrowthPct: 14.2,
    operatingMarginPct: 44.0,
    debtToEquity: 0.35,
    trailingPe: 26.5,
    rsi14: 33.5,
    ma60: 385,
    bias60dPct: -6.5,
    finHealth: { healthColor: 'GREEN', avgScore: 4.6, deltaYoY: 0.2 },
    fairValueEval: { fairValue: 450, marginOfSafetyPct: 20.0 },
    moat: { key: 'WIDE' }
  };

  const res = evaluateDualEngine(usWatchA, { market: 'US' });
  assert.equal(res.verdict, 'WATCH_A');
  assert.equal(res.engineA.watch, true);
  assert.equal(res.engineA.passed, false);
});

test('Engine B (US): passes Minervini trend template + catalyst + breakout -> ENGINE_B with hard stop', () => {
  const usMomentum = {
    code: 'NVDA',
    name: 'NVIDIA',
    sector: 'Technology',
    price: 145,
    marketCapB: 3500,
    ma20: 138,
    ma50: 132,
    ma150: 120,
    ma200: 110,
    ma200Slope20d: 3.8,
    high52w: 150,
    low52w: 85,
    drawdown52wPct: -3.33,
    above52wLowPct: 70.59,
    high20d: 144,
    high55d: 145,
    volRatio20d: 1.85,
    atr14: 4.2,
    atrRatio: 0.92,
    earningsGrowthPct: 42.0,
    revenueGrowthPct: 38.5,
    rsRating: 94,
    finHealth: { healthColor: 'GREEN', avgScore: 4.5, deltaYoY: 0.3 }
  };

  const res = evaluateDualEngine(usMomentum, { market: 'US' });
  assert.equal(res.verdict, 'ENGINE_B');
  assert.equal(res.engineB.passed, true);
  assert.equal(res.engineB.passCount, 3);
  assert.equal(res.meta.positionRole, '動能進攻倉');
  assert.ok(res.engineB.plan.hardStop !== null && res.engineB.plan.hardStop < 145);
  assert.ok(res.engineB.plan.hardStop >= 134);
});

test('Engine B Extension Guardrail: rejects overextended breakout (bias20d > 12%)', () => {
  const overextended = {
    code: 'EXT',
    name: 'Overextended Corp',
    price: 165,
    ma20: 140, // +17.86% above 20MA (> 12% guardrail)
    ma50: 130,
    ma150: 115,
    ma200: 100,
    ma200Slope20d: 4.0,
    high52w: 165,
    low52w: 90,
    high20d: 160,
    volRatio20d: 2.2,
    atrRatio: 0.95,
    earningsGrowthPct: 30,
    rsRating: 95,
    finHealth: { healthColor: 'GREEN', avgScore: 4.2 }
  };

  const res = evaluateDualEngine(overextended, { market: 'US' });
  assert.equal(res.engineB.passed, false);
  assert.equal(res.verdict, 'WAIT');
});

test('Graceful degradation on partial TW data & fallback RSI/BB calculation from recentPrices', () => {
  const rp = [100, 99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 89, 88, 87, 86, 85, 84, 83, 82, 80];
  const partialStock = {
    code: '9999',
    name: '資料待補股',
    price: 80,
    recentPrices: rp
  };

  const res = evaluateDualEngine(partialStock, { market: 'TW' });
  assert.equal(res.dataIncomplete, true);
  assert.ok(res.metrics.rsi14 !== null && res.metrics.rsi14 < 10);
  assert.ok(res.metrics.bbLower20 !== null);
  assert.equal(res.verdict, 'WAIT');
});

test('summarizeDualEngineUniverse & buildDualEngineAiPrompt format integrity', () => {
  const summary = summarizeDualEngineUniverse([
    { dualEngine: { verdict: 'ENGINE_A', cyclicalTrapWarning: false, dataIncomplete: false } },
    { dualEngine: { verdict: 'ENGINE_B', cyclicalTrapWarning: false, dataIncomplete: false } },
    { dualEngine: { verdict: 'WATCH_B', cyclicalTrapWarning: false, dataIncomplete: false } },
    { dualEngine: { verdict: 'WAIT', cyclicalTrapWarning: true, dataIncomplete: true } }
  ]);
  assert.equal(summary.total, 4);
  assert.equal(summary.ENGINE_A, 1);
  assert.equal(summary.ENGINE_B, 1);
  assert.equal(summary.WATCH_B, 1);
  assert.equal(summary.WAIT, 1);
  assert.equal(summary.cyclicalTrapCount, 1);
  assert.equal(summary.dataIncompleteCount, 1);

  const prompt = buildDualEngineAiPrompt({ code: '2330', name: '台積電', price: 900, pe: 18 }, null, { market: 'TW' });
  assert.ok(prompt.includes('2330.TW'));
  assert.ok(prompt.includes('引擎 A：違反人性選股'));
  assert.ok(prompt.includes('引擎 B：順勢交易選股'));
  assert.ok(prompt.includes('順勢單跌破不得改為長抱攤平'));
});

test('GoodStockUI renders Dual-Engine filter bar and detail tab cleanly for both TW and US', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();
  const barHtml = ui._renderDualEngineFilterBar('TW', { total: 10, ENGINE_A: 2, ENGINE_B: 1, WATCH_A: 1, WATCH_B: 2 }, 'ALL');
  assert.ok(barHtml.includes('雙引擎策略分流'));
  assert.ok(barHtml.includes('引擎 A 左側'));
  assert.ok(barHtml.includes('引擎 B 右側'));

  const detailHtml = ui._renderDualEngineDetailTab({
    code: 'NVDA',
    name: 'NVIDIA',
    price: 145,
    ma20: 138,
    ma50: 132,
    ma150: 120,
    ma200: 110,
    ma200Slope20d: 3.8,
    high52w: 150,
    low52w: 85,
    high20d: 144,
    volRatio20d: 1.85,
    atrRatio: 0.92,
    earningsGrowthPct: 42,
    rsRating: 94,
    finHealth: { healthColor: 'GREEN', avgScore: 4.5 }
  }, 'US');
  assert.ok(detailHtml.includes('引擎 B：順勢右側'));
  assert.ok(detailHtml.includes('動能進攻倉'));
  assert.ok(detailHtml.includes('複製 AI 雙引擎複核 Prompt'));
});

test('buildDualEngineDiagnostics breaks down missing fields and Engine A/B filter funnels accurately', () => {
  const diag = buildDualEngineDiagnostics([
    { code: 'A1', price: 100 }, // missing 200MA, RSI, 5Y PE, FCF, 52W, volRatio
    {
      code: 'B1',
      price: 145,
      ma20: 138,
      ma50: 132,
      ma150: 120,
      ma200: 110,
      ma200Slope20d: 3.8,
      high52w: 150,
      low52w: 85,
      high20d: 144,
      volRatio20d: 1.85,
      atrRatio: 0.92,
      earningsGrowthPct: 42,
      rsRating: 94,
      freeCashflowB: 20,
      finHealth: { healthColor: 'GREEN', avgScore: 4.5 }
    }
  ], { market: 'US' });

  assert.equal(diag.completeness.total, 2);
  assert.equal(diag.completeness.missingBreakdown.ma200, 1);
  assert.equal(diag.completeness.isDegraded, true);
  assert.equal(diag.funnelB.passTrend, 1);
  assert.equal(diag.funnelB.triggeredB, 1);
});
