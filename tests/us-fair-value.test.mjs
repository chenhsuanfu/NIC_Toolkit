import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  UsGoodStockCore,
  MOAT_META,
  inferEconomicMoat,
  estimateMorningstarFairValue,
  buildUsAiValuationPrompt
} from '../tools/goodstock/us-core.js';
import { GoodStockCore } from '../tools/goodstock/core.js';
import { GoodStockUI } from '../tools/goodstock/ui.js';
import { agentBridge } from '../core/agent-bridge.js';

const ROOT = process.cwd();

test('inferEconomicMoat classifies WIDE, NARROW, and NONE accurately', () => {
  const wide = inferEconomicMoat({
    operatingMarginPct: 33,
    roePct: 50,
    finHealth: { healthColor: 'GREEN', avgScore: 4.1, roicPct: 28, dims: { profitability: 5 } }
  });
  assert.equal(wide.key, 'WIDE');
  assert.equal(wide.fadeYears, 12);

  const narrow = inferEconomicMoat({
    operatingMarginPct: 14,
    roePct: 16,
    finHealth: { healthColor: 'YELLOW', avgScore: 3.0, roicPct: 12, dims: { profitability: 3 } }
  });
  assert.equal(narrow.key, 'NARROW');
  assert.equal(narrow.fadeYears, 7);

  const none = inferEconomicMoat({
    operatingMarginPct: 4,
    roePct: 5,
    finHealth: { healthColor: 'RED', avgScore: 1.5, roicPct: 3, dims: { profitability: 1 } }
  });
  assert.equal(none.key, 'NONE');
  assert.equal(none.fadeYears, 3);
});

test('estimateMorningstarFairValue computes 3-stage DCF, caps growth at 25%, and handles overrides', () => {
  const sample = {
    code: 'NVDA',
    name: 'NVIDIA Corporation',
    sector: 'Technology',
    industry: 'Semiconductors',
    price: 140,
    marketCapB: 3400,
    freeCashflowB: 85, // FCF yield 2.5%, FCF/sh = 3.50
    revenueGrowthPct: 65,
    debtToEquity: 0.15,
    operatingMarginPct: 60,
    finHealth: {
      healthColor: 'GREEN',
      avgScore: 4.4,
      roicPct: 60,
      sharesYoYPct: -1.0,
      dims: { profitability: 5, growth: 5, dividend: 2, stability: 5, capitalAlloc: 5 },
      yearlyHistory: [
        { fy: '2026', revYoYPct: 65 },
        { fy: '2025', revYoYPct: 110 }
      ]
    }
  };

  const fv = estimateMorningstarFairValue(sample);
  assert.equal(fv.applicable, true);
  assert.equal(fv.method, 'DCF_3STAGE');
  assert.equal(fv.moat.key, 'WIDE');
  assert.equal(fv.assumptions.growthRatePct, 25, 'growth must be conservatively capped at 25%');
  assert.equal(fv.assumptions.growthCapped, true);
  assert.ok(fv.fairValue > 0 && Number.isFinite(fv.fairValue));
  assert.ok(fv.stars >= 1 && fv.stars <= 5);

  // Higher WACC override must strictly reduce fair value
  const conservative = estimateMorningstarFairValue(sample, { discountRatePct: 12.0, growthRatePct: 12.0, moat: 'NARROW' });
  assert.equal(conservative.applicable, true);
  assert.equal(conservative.moat.key, 'NARROW');
  assert.ok(conservative.fairValue < fv.fairValue, 'higher WACC and lower growth must reduce fairValue');
});

test('estimateMorningstarFairValue provides calibrated fallbacks for Financials, CapEx-negative FCF, and degrades cleanly when data missing', () => {
  const bank = {
    code: 'JPM',
    sector: 'Financial Services',
    industry: 'Banks - Diversified',
    price: 300,
    marketCapB: 800,
    freeCashflowB: 40,
    roePct: 18,
    forwardPe: 12.5
  };
  const fvBank = estimateMorningstarFairValue(bank);
  assert.equal(fvBank.applicable, true);
  assert.equal(fvBank.method, 'FINANCIAL_PE');
  assert.ok(fvBank.fairValue > 300, 'JPM with 18% ROE and 12.5x Fwd PE should value above 12.5x');

  const negFcfWithHistory = {
    code: 'GOOGL',
    sector: 'Communication Services',
    industry: 'Internet Content & Information',
    price: 290,
    marketCapB: 3500,
    freeCashflowB: -1.16,
    fcfMarginPct: -0.25,
    revenueGrowthPct: 15,
    forwardPe: 19,
    finHealth: {
      healthColor: 'GREEN',
      avgScore: 3.9,
      roicPct: 22,
      dims: { profitability: 5 },
      yearlyHistory: [
        { fy: '2025', revYoYPct: 15, fcfMarginPct: 18.2 },
        { fy: '2024', revYoYPct: 14, fcfMarginPct: 20.8 }
      ]
    }
  };
  const fvCapex = estimateMorningstarFairValue(negFcfWithHistory);
  assert.equal(fvCapex.applicable, true);
  assert.equal(fvCapex.assumptions.normalizedFcfUsed, true);
  assert.ok(fvCapex.fairValue > 200);

  const unprofitable = {
    code: 'BURN',
    sector: 'Technology',
    price: 50,
    marketCapB: 10,
    freeCashflowB: -2,
    forwardPe: null
  };
  const fvBurn = estimateMorningstarFairValue(unprofitable);
  assert.equal(fvBurn.applicable, false);
  assert.equal(fvBurn.fairValue, null);
});

test('US SOP v3 scoring integrates Fair Value (35+25+25+15) and gates 1-star severely overvalued stocks', () => {
  const baseStock = {
    code: 'BASE',
    name: 'Base Corp',
    sector: 'Technology',
    industry: 'Software',
    marketCapB: 200,
    price: 100,
    ma50: 96,
    ma200: 85,
    distMa50Pct: 4.2,
    aboveMa50: true,
    aboveMa200: true,
    maBullishAligned: true,
    rsRating: 88,
    revenueGrowthPct: 14,
    operatingMarginPct: 28,
    debtToEquity: 0.3,
    nextEarningsDate: '2027-02-20',
    asOfDate: '2026-12-24',
    finHealth: {
      latestFy: '2026',
      avgScore: 4.2,
      prevAvgScore: 3.9,
      deltaYoY: 0.3,
      healthColor: 'GREEN',
      prevHealthColor: 'GREEN',
      redFlags: [],
      dims: { profitability: 5, growth: 4, dividend: 1, stability: 5, capitalAlloc: 5 },
      roicPct: 25,
      sharesYoYPct: -1.5,
      yearlyHistory: [{ fy: '2026', revYoYPct: 14 }]
    }
  };

  // Cheap 5★ stock: FCF yield 6% -> Fair Value well above $100
  const cheap = UsGoodStockCore.evaluateStock({ ...baseStock, code: 'CHEAP', freeCashflowB: 12 }, 'compounder', '2026-12-24');
  assert.equal(cheap.fairValueModel.stars, 5);
  assert.equal(cheap.sop.dimensions.fairValue, 25);
  assert.equal(cheap.sop.isSeverelyOvervalued, false);
  assert.equal(cheap.sop.isActionableFocus, true);
  assert.ok(cheap.sop.actionTag.label.includes('優先關注'));

  // Severely overvalued 1★ stock: tiny FCF yield 0.5% -> P/FV > 1.35 -> gated out of focus!
  const bubbly = UsGoodStockCore.evaluateStock({ ...baseStock, code: 'BUBBLY', freeCashflowB: 1.0 }, 'compounder', '2026-12-24');
  assert.equal(bubbly.fairValueModel.stars, 1);
  assert.equal(bubbly.sop.dimensions.fairValue, 0);
  assert.equal(bubbly.sop.isSeverelyOvervalued, true);
  assert.equal(bubbly.sop.isActionableFocus, false, '1-star severely overvalued stock must be excluded from focus');
  assert.ok(bubbly.sop.actionTag.label.includes('估值偏貴'), `expected overvalued warning tag, got ${bubbly.sop.actionTag.label}`);
  assert.ok(cheap.sop.totalScore > bubbly.sop.totalScore + 20);
});

test('Batch evaluation on real 503-stock us-universe-index.json runs fast with zero NaN and renders UI', async () => {
  const rawJson = fs.readFileSync(path.join(ROOT, 'tools/goodstock/us-universe-index.json'), 'utf8');
  const realIndex = JSON.parse(rawJson);

  try {
    UsGoodStockCore.setUniverseIndex(realIndex);
    const t0 = performance.now();
    const res = UsGoodStockCore.runUsSop({ style: 'compounder', strictTrend: false });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.loaded, true);
    assert.equal(res.funnel.total, realIndex.stocks.length);
    assert.ok(elapsedMs < 250, `Batch 503-stock DCF + SOP should run in <250ms, took ${elapsedMs.toFixed(1)}ms`);

    let dcfCount = 0;
    for (const s of res.items) {
      assert.ok(Number.isFinite(s.sop.totalScore), `totalScore finite for ${s.code}`);
      assert.ok(s.sop.totalScore >= 0 && s.sop.totalScore <= 100);
      if (s.fairValueModel.applicable) {
        dcfCount += 1;
        assert.ok(Number.isFinite(s.fairValueModel.fairValue) && s.fairValueModel.fairValue > 0);
        assert.ok(s.fairValueModel.stars >= 1 && s.fairValueModel.stars <= 5);
      }
    }
    assert.ok(dcfCount > 20, `Expected meaningful number of DCF-applicable stocks, got ${dcfCount}`);

    // onlyUndervalued filter works
    const underRes = UsGoodStockCore.runUsSop({ style: 'compounder', strictTrend: false, onlyUndervalued: true });
    for (const s of underRes.items) {
      assert.equal(s.fairValueModel.applicable, true);
      assert.ok(s.fairValueModel.stars >= 4, `onlyUndervalued must return >=4★, got ${s.fairValueModel.stars} for ${s.code}`);
    }

    // Headless Agent Bridge batch estimateFairValue works
    const batchOut = await agentBridge.invoke('goodstock-us', 'estimateFairValue', {
      tickers: ['AAPL', 'NVDA', 'JPM', 'UNKNOWN_XYZ']
    });
    assert.equal(batchOut.ok, true);
    assert.equal(batchOut.exitCode, 0);
    assert.equal(batchOut.data.count, 4);
    assert.equal(batchOut.data.results[0].found, true);
    assert.equal(batchOut.data.results[0].applicable, true);
    assert.equal(batchOut.data.results[2].applicable, true); // JPM financial PE fallback
    assert.equal(batchOut.data.results[2].method, 'FINANCIAL_PE');
    assert.equal(batchOut.data.results[3].found, false);

    // AI Valuation Prompt builders produce rich prompts for US and TW
    const usPrompt = buildUsAiValuationPrompt(realIndex.stocks[0]);
    assert.ok(usPrompt.includes('AAPL') && usPrompt.includes('護城河等級 (WIDE / NARROW / NONE)') && usPrompt.includes('現有本業現金流價值'));
    const twPrompt = GoodStockCore.buildTwAiValuationPrompt({ code: '2330', name: '台積電', industry: '半導體業', price: 1000, pe: 20 });
    assert.ok(twPrompt.includes('2330') && twPrompt.includes('景氣') || twPrompt.includes('週期'));

    // UI renders Fair Value column, filter checkbox, interactive DCF controls, and dual-track AI buttons
    const ui = new GoodStockUI();
    ui._universeTriggered = true;
    ui._usUniverseTriggered = true;
    ui.screenerMode = 'us_sop';
    ui.usSopInspectCode = 'AAPL';
    ui.usDetailTab = 'fairvalue';
    const container = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(container, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
    assert.ok(container.innerHTML.includes('id="us-sop-only-undervalued"'));
    assert.ok(container.innerHTML.includes('類晨星公允價 (安全邊際)'));
    assert.ok(container.innerHTML.includes('💎 公允價模型'));
    assert.ok(container.innerHTML.includes('id="us-fv-moat"'));
    assert.ok(container.innerHTML.includes('id="us-fv-growth"'));
    assert.ok(container.innerHTML.includes('type="number"'));
    assert.ok(container.innerHTML.includes('id="us-fv-wacc"'));
    assert.ok(container.innerHTML.includes('id="btn-us-fv-save"'));

    // Dedicated first tab (ai_cal) renders AI prompt copy, Gemini diagnose, and JSON auto-apply
    ui.usDetailTab = 'ai_cal';
    ui.render(container, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
    assert.ok(container.innerHTML.includes('data-ai-copy-prompt="US:AAPL"'));
    assert.ok(container.innerHTML.includes('data-ai-run-val="US:AAPL"'));
    assert.ok(container.innerHTML.includes('data-stock-ai-json-apply="US:AAPL"'));

    // openStockInfo routes US tickers to US SOP modal and TW tickers to TW stock_info
    const routeUi = new GoodStockUI();
    routeUi.openStockInfo('NVDA');
    assert.equal(routeUi.mainTab, 'screener');
    assert.equal(routeUi.screenerMode, 'us_sop');
    assert.equal(routeUi.usSopInspectCode, 'NVDA');
    assert.equal(routeUi.usDetailTab, 'fairvalue');

    routeUi.openStockInfo('2330.TW');
    assert.equal(routeUi.marketTab, 'TW');
    assert.equal(routeUi.twSopInspectCode, '2330');
    assert.equal(routeUi.selectedCode, '2330');
  } finally {
    UsGoodStockCore.clearUniverseIndex();
  }
});
