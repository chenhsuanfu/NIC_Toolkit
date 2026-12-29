import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { GoodStockCore } from '../tools/goodstock/core.js';
import { GoodStockData } from '../tools/goodstock/data.js';
import { GoodStockUI } from '../tools/goodstock/ui.js';
import { agentBridge } from '../core/agent-bridge.js';

const ROOT = process.cwd();

test('estimateTwFairValue excludes ETFs and routes 4 archetypes cleanly', () => {
  const etf = GoodStockCore.estimateTwFairValue({ code: '0050', industry: '上市', price: 89.25 });
  assert.equal(etf.applicable, false);
  assert.equal(etf.archetype, 'ETF_OR_INVALID');

  // High-CapEx Tech in expansion year (negative FCF, strong EPS) -> 100% Fair PE protection
  const techCapex = GoodStockCore.estimateTwFairValue({
    code: '2330',
    industry: '半導體業',
    price: 950,
    marketCap: 246000,
    pe: 20,
    sixEval: { current: { avgScore: 3.6 } },
    quarters: [
      { q: '2025Q4', eps: 11.5, opMargin: 45, revYoY: 22, fcfM: -50000 },
      { q: '2026Q1', eps: 11.8, opMargin: 46, revYoY: 24, fcfM: -10000 },
      { q: '2026Q2', eps: 12.2, opMargin: 47, revYoY: 25, fcfM: -20000 },
      { q: '2026Q3', eps: 12.5, opMargin: 48, revYoY: 26, fcfM: -30000 }
    ],
    monthlyRevenues: [{ ym: '2026-11', yoy: 25 }]
  });
  assert.equal(techCapex.applicable, true);
  assert.equal(techCapex.archetype, 'TECH_CAPEX');
  assert.ok(techCapex.modelType.includes('擴廠保護'));
  assert.ok(techCapex.fairValue > 900 && techCapex.fairValue < 1200);

  // Financials -> PB + Yield (never uses FCF)
  const bank = GoodStockCore.estimateTwFairValue({
    code: '2884',
    industry: '金融保險業',
    price: 28,
    pb: 1.6,
    yield: 4.8,
    quarters: [
      { q: '2025Q4', eps: 0.45, fcfM: -99999 },
      { q: '2026Q1', eps: 0.48, fcfM: -99999 },
      { q: '2026Q2', eps: 0.50, fcfM: -99999 },
      { q: '2026Q3', eps: 0.52, fcfM: -99999 }
    ]
  });
  assert.equal(bank.applicable, true);
  assert.equal(bank.archetype, 'FIN_CONST');
  assert.ok(bank.fairValue > 15 && bank.fairValue < 40);

  // Custom fairPe & fairPb overrides change fairValue predictably
  const techCustom = GoodStockCore.estimateTwFairValue({
    code: '2330',
    industry: '半導體業',
    price: 950,
    pb: 5.0, // bvps = 190
    quarters: [
      { q: '2025Q4', eps: 11.5, opMargin: 45, fcfM: -50000 },
      { q: '2026Q1', eps: 11.8, opMargin: 46, fcfM: -10000 },
      { q: '2026Q2', eps: 12.2, opMargin: 47, fcfM: -20000 },
      { q: '2026Q3', eps: 12.5, opMargin: 48, fcfM: -30000 }
    ]
  }, { fairPe: 25, fairPb: 4.0 });
  assert.equal(techCustom.assumptions.fairPe, 25);
  assert.equal(techCustom.assumptions.fairPb, 4.0);
  // 0.7 * (48*25=1200) + 0.3 * (190*4=760) = 840 + 228 = 1068
  assert.equal(techCustom.fairValue, 1068);

  const bankCustom = GoodStockCore.estimateTwFairValue({
    code: '2884',
    industry: '金融保險業',
    price: 28,
    pb: 1.4, // bvps = 20
    quarters: [{ q: '2026Q3', eps: 0.5 }]
  }, { fairPb: 1.8 });
  assert.equal(bankCustom.assumptions.fairPb, 1.8);
  assert.equal(bankCustom.fairValue, 36);
});

test('estimateTwFairValue evaluates Cyclical Position Alert (PEAK_RISK, TROUGH_TURN, NEUTRAL)', () => {
  // Peak risk: TTM EPS (20) >> 8-quarter normalized EPS (11)
  const peakShipping = GoodStockCore.estimateTwFairValue({
    code: '2603',
    industry: '航運業',
    price: 200,
    pb: 1.5,
    quarters: [
      { q: '2024Q4', eps: 0.5, opMargin: 5 },
      { q: '2025Q1', eps: 0.5, opMargin: 6 },
      { q: '2025Q2', eps: 0.5, opMargin: 6 },
      { q: '2025Q3', eps: 0.5, opMargin: 7 },
      { q: '2025Q4', eps: 5.0, opMargin: 30 },
      { q: '2026Q1', eps: 5.0, opMargin: 32 },
      { q: '2026Q2', eps: 5.0, opMargin: 33 },
      { q: '2026Q3', eps: 5.0, opMargin: 35 }
    ],
    monthlyRevenues: [{ ym: '2026-11', yoy: 40 }]
  });
  assert.equal(peakShipping.archetype, 'CYCLICAL');
  assert.equal(peakShipping.cycleAlert?.status, 'PEAK_RISK');
  assert.ok(peakShipping.cycleAlert.label.includes('景氣高檔區'));

  // Trough turn: Low PB (0.85) + improving revenue YoY
  const troughCement = GoodStockCore.estimateTwFairValue({
    code: '1101',
    industry: '水泥工業',
    price: 24,
    pb: 0.85,
    quarters: [
      { q: '2025Q1', eps: 0.3, opMargin: 5 },
      { q: '2025Q2', eps: 0.3, opMargin: 6 },
      { q: '2025Q3', eps: 0.3, opMargin: 6 },
      { q: '2025Q4', eps: 0.3, opMargin: 7 },
      { q: '2026Q1', eps: 0.3, opMargin: 7 },
      { q: '2026Q2', eps: 0.3, opMargin: 8 },
      { q: '2026Q3', eps: 0.35, opMargin: 10 }
    ],
    monthlyRevenues: [{ ym: '2026-11', yoy: 8.5 }]
  });
  assert.equal(troughCement.archetype, 'CYCLICAL');
  assert.equal(troughCement.cycleAlert?.status, 'TROUGH_TURN');
  assert.ok(troughCement.cycleAlert.label.includes('景氣谷底轉強'));
});

test('Batch Taiwan Fair Value + 4-Step SOP runs cleanly on real 1,966-stock tw-universe-index.json and renders UI', async () => {
  const rawJson = fs.readFileSync(path.join(ROOT, 'tools/goodstock/tw-universe-index.json'), 'utf8');
  const realIndex = JSON.parse(rawJson);
  const origUniverse = GoodStockCore._universeIndex;

  try {
    GoodStockCore._universeIndex = realIndex;
    GoodStockCore.invalidateCache();
    const state = { stock: { overview: [], watchlist: [] } };

    const t0 = performance.now();
    const sop = GoodStockCore.runFourStepSop(state, { style: 'golden', limit: 30 });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1000, `1,966-stock TW SOP + Fair Value should complete quickly, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(sop.funnel.total >= 1500);

    for (const s of sop.items) {
      assert.ok(Number.isFinite(s.sopScore) && s.sopScore >= 10 && s.sopScore <= 99);
      assert.ok(s.fairValueModel && typeof s.fairValueModel.applicable === 'boolean');
      if (s.fairValueModel.applicable) {
        assert.ok(Number.isFinite(s.fairValueModel.fairValue) && s.fairValueModel.fairValue > 0);
        assert.ok(s.fairValueModel.stars >= 1 && s.fairValueModel.stars <= 5);
      }
    }

    // onlyUndervalued filter works
    const cheapSop = GoodStockCore.runFourStepSop(state, { style: 'golden', onlyUndervalued: true, limit: 20 });
    for (const s of cheapSop.items) {
      assert.equal(s.fairValueModel.applicable, true);
      assert.ok(s.fairValueModel.stars >= 4, `onlyUndervalued must return >=4★, got ${s.fairValueModel.stars}`);
    }

    // Agent Bridge batch estimateTwFairValue works on real stocks
    const batchOut = await agentBridge.invoke('goodstock', 'estimateTwFairValue', {
      tickers: ['2330', '1216', '1101', '0050']
    }, state);
    assert.equal(batchOut.ok, true);
    assert.equal(batchOut.exitCode, 0);
    assert.equal(batchOut.data.count, 4);
    assert.equal(batchOut.data.results[0].found, true); // 2330
    assert.equal(batchOut.data.results[1].applicable, true); // 1216 統一
    assert.equal(batchOut.data.results[2].archetype, 'CYCLICAL'); // 1101 台泥
    assert.equal(batchOut.data.results[3].applicable, false); // 0050 ETF

    // UI renders Taiwan SOP Fair Value column, filter checkbox, inspect modal, and detail Fair Value card
    const ui = new GoodStockUI();
    ui._universeTriggered = true;
    ui.screenerMode = 'sop_guide';
    if (sop.items.length) ui.twSopInspectCode = sop.items[0].code;
    const cSop = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(cSop, state, { getState: () => state });
    assert.ok(cSop.innerHTML.includes('id="sop-only-undervalued"'));
    assert.ok(cSop.innerHTML.includes('台股公允價 (安全邊際)'));
    if (sop.items.length) {
      assert.ok(cSop.innerHTML.includes('id="tw-sop-modal-backdrop"'));
      assert.ok(cSop.innerHTML.includes('id="btn-tw-fv-save"'));
      assert.equal(ui.handleEscape(), true);
      assert.equal(ui.twSopInspectCode, null);
    }

    ui.mainTab = 'stock_info';
    ui.selectedCode = '1101';
    const cDetail = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(cDetail, state, { getState: () => state });
    assert.ok(cDetail.innerHTML.includes('id="tw-fair-value-card"'));
    assert.ok(cDetail.innerHTML.includes('id="btn-tw-fv-save"'));
    assert.ok(cDetail.innerHTML.includes('id="tw-fv-pe"'));
    assert.ok(cDetail.innerHTML.includes('id="tw-fv-pb"'));
    assert.ok(cDetail.innerHTML.includes('台股產業分流公允價'));
    assert.ok(cDetail.innerHTML.includes('景氣'));
  } finally {
    GoodStockCore._universeIndex = origUniverse;
    GoodStockCore.invalidateCache();
  }
});
