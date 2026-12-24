import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const ROOT = process.cwd();

function loadGasContext(overrides = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'backend-gas/Code.gs'), 'utf8');
  const memCache = new Map();
  const mockCache = {
    get: (k) => (memCache.has(k) ? memCache.get(k) : null),
    getAll: (ks) => {
      const out = {};
      for (const k of ks) {
        if (memCache.has(k)) out[k] = memCache.get(k);
      }
      return out;
    },
    putAll: (entries) => {
      for (const [k, v] of Object.entries(entries)) {
        if (String(v).length > 100000) {
          throw new Error(`Cache value for ${k} exceeds GAS 100KB limit (${String(v).length})`);
        }
        memCache.set(k, String(v));
      }
    },
    removeAll: (ks) => {
      for (const k of ks) memCache.delete(k);
    }
  };

  const ctx = {
    Utilities: {
      gzip: (b) => ({ getBytes: () => zlib.gzipSync(Buffer.from(b.str, 'utf8')) }),
      ungzip: (b) => ({ getDataAsString: () => zlib.gunzipSync(b.buf).toString('utf8') }),
      newBlob: (d) => (typeof d === 'string' ? { str: d } : { buf: d }),
      base64Encode: (b) => Buffer.from(b).toString('base64'),
      base64Decode: (s) => Buffer.from(s, 'base64'),
      getUuid: () => 'test-uuid-1234'
    },
    CacheService: {
      getScriptCache: () => mockCache
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => ({
          API_SECRET_TOKEN: 'TEST_SECRET_TOKEN',
          STOCK_SHEET_ID: 'STOCK_ID',
          ASSET_SHEET_ID: 'ASSET_ID'
        }[k] || null)
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (str) => ({
        _text: str,
        setMimeType() { return this; }
      })
    },
    ...overrides
  };

  vm.runInNewContext(src, ctx);
  return { ctx, memCache, mockCache };
}

test('app-meta.js defines version and all coreAssets exist on disk', () => {
  const src = fs.readFileSync(path.join(ROOT, 'core/app-meta.js'), 'utf8');
  const sandbox = { self: {} };
  vm.runInNewContext(src, sandbox);
  const meta = sandbox.self.NIC_APP_META;

  assert.ok(meta && /^v\d+$/.test(meta.version), 'version should match v<number>');
  assert.ok(Array.isArray(meta.coreAssets) && meta.coreAssets.length > 10);
  for (const rel of meta.coreAssets) {
    const full = path.join(ROOT, rel.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(full), `Missing coreAsset: ${rel}`);
  }
});

test('GAS chunked cache compresses large JSON under 100KB per key and round-trips cleanly', () => {
  const { ctx, memCache, mockCache } = loadGasContext();
  const payload = {
    generatedAt: '2026-11-21T00:00:00.000Z',
    rows: Array.from({ length: 2500 }, (_, i) => ({
      id: `LOG_${i}`,
      date: '2026-11-21',
      note: '重複文字測試壓縮率與完整還原',
      amount: i * 100
    }))
  };
  assert.ok(JSON.stringify(payload).length > 120000, 'Test payload should exceed 100KB raw');

  const ok = ctx.writeChunkedCache_(mockCache, 'SNAP_TEST', payload, 300);
  assert.equal(ok, true);
  assert.ok(memCache.size >= 2);

  const restored = JSON.parse(JSON.stringify(ctx.readChunkedCache_(mockCache, 'SNAP_TEST')));
  assert.deepEqual(restored, payload);

  ctx.removeChunkedCache_(mockCache, 'SNAP_TEST');
  assert.equal(memCache.size, 0);
});

test('GAS doPost snapshot verifies token and uses chunked cache', () => {
  let buildCount = 0;
  const { ctx } = loadGasContext();
  ctx.buildFullSnapshot_ = () => {
    buildCount++;
    return { generatedAt: '2026-11-21T00:00:00.000Z', count: buildCount };
  };

  // Unauthorized
  const badRes = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'snapshot', token: 'WRONG' }) } })._text);
  assert.equal(badRes.ok, false);

  // First call -> cache miss
  const r1 = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'snapshot', token: 'TEST_SECRET_TOKEN', refresh: false }) } })._text);
  assert.equal(r1.ok, true);
  assert.equal(r1.fromCache, false);
  assert.equal(r1.data.count, 1);

  // Second call -> cache hit
  const r2 = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'snapshot', token: 'TEST_SECRET_TOKEN', refresh: false }) } })._text);
  assert.equal(r2.ok, true);
  assert.equal(r2.fromCache, true);
  assert.equal(r2.data.count, 1);

  // Force refresh -> cache bypass
  const r3 = JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'snapshot', token: 'TEST_SECRET_TOKEN', refresh: true }) } })._text);
  assert.equal(r3.ok, true);
  assert.equal(r3.fromCache, false);
  assert.equal(r3.data.count, 2);
});

test('GAS updateStockPrices_ batch-writes 行情 and 總攬 without touching formula columns', () => {
  const { ctx } = loadGasContext();
  const quoteWrites = [];
  const ovWrites = [];

  const mockQuoteSheet = {
    getLastRow: () => 3,
    getRange: (row, col, numRows, numCols) => ({
      getValues: () => [
        ['2330', 'TW', 900, '', '=IF(D2<>"",D2,C2)', 'old'],
        ['NVDA', 'US', 120, '', '=IF(D3<>"",D3,C3)', 'old']
      ],
      setValues: (vals) => quoteWrites.push({ row, col, numRows, numCols, vals })
    })
  };

  const mockOvSheet = {
    getLastRow: () => 3,
    getRange: (row, col, numRows, numCols) => ({
      getValues: () => [
        // A, B(sym), C(mkt), D, E(shares), F, G(price), H(costUsd), I(costTwd), J..N
        ['', '2330.TW', 'TW', '', 1000, '', 900, 28125, 900000, 0, 0, 0, 0, 0],
        ['', 'NVDA', 'US', '', 10, '', 120, 1000, 32000, 0, 0, 0, 0, 0]
      ],
      setValues: (vals) => ovWrites.push({ row, col, numRows, numCols, vals })
    })
  };

  const mockSS = {
    getSheetByName: (name) => (name === '行情' ? mockQuoteSheet : name === '總攬' ? mockOvSheet : null)
  };

  ctx.updateStockPrices_(mockSS, {
    usdTwd: 32,
    prices: { '2330': 1000, NVDA: 150 }
  });

  // Only 2 batch writes on 行情 (col 3 and col 6), never touching col 4 or col 5
  assert.equal(quoteWrites.length, 2);
  assert.deepEqual(quoteWrites.map((w) => w.col), [3, 6]);
  assert.deepEqual(JSON.parse(JSON.stringify(quoteWrites[0].vals)), [[1000], [150]]);

  // Only 2 batch writes on 總攬 (col 7 and cols 10..14)
  assert.equal(ovWrites.length, 2);
  assert.deepEqual(ovWrites.map((w) => w.col), [7, 10]);
  assert.deepEqual(JSON.parse(JSON.stringify(ovWrites[0].vals)), [[1000], [150]]);

  // Verify 2330: mktTwd = 1,000,000, unrealTwd = 100,000, roi = 100000/900000
  const [twRow, usRow] = JSON.parse(JSON.stringify(ovWrites[1].vals));
  assert.equal(twRow[1], 1000000);
  assert.equal(twRow[3], 100000);
  assert.ok(Math.abs(twRow[4] - 100000 / 900000) < 1e-9);

  // Verify NVDA: mktUsd = 1500, mktTwd = 48000, unrealUsd = 500, unrealTwd = 16000, roi = 0.5
  assert.deepEqual(usRow, [1500, 48000, 500, 16000, 0.5]);
});

test('GAS doPost fetchMarketFactors parses Yahoo Finance SOX and VIX series', () => {
  const { ctx } = loadGasContext({
    UrlFetchApp: {
      fetch: (url) => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({
          chart: {
            result: [{
              timestamp: [1795046400, 1795132800],
              indicators: { quote: [{ close: url.includes('SOX') ? [9500.123, 9419.72] : [25.4, 28.44] }] }
            }]
          }
        })
      })
    }
  });

  const res = JSON.parse(ctx.doPost({
    postData: { contents: JSON.stringify({ action: 'fetchMarketFactors', token: 'TEST_SECRET_TOKEN', range: '3mo' }) }
  })._text);

  assert.equal(res.ok, true);
  assert.equal(res.data.sox.length, 2);
  assert.equal(res.data.vix.length, 2);
  assert.equal(res.data.sox[1].close, 9419.72);
  assert.equal(res.data.vix[1].close, 28.44);
});

test('GoodStockUI safely handles missing numeric fields without throwing and sorts nulls last', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();

  const mockRows = [
    {
      code: '9999',
      name: '缺欄測試股',
      industry: '測試業',
      price: 50,
      pe: null,
      change5dPct: undefined,
      change10dPct: undefined,
      change20dPct: undefined,
      change1mPct: undefined,
      volumeLots: undefined,
      latestOpMargin: undefined,
      latestEps: undefined,
      latestNetMargin: undefined,
      latestRevYoY: undefined,
      latestCumYoY: undefined,
      doubleArrow: undefined,
      sixEval: { current: { avgScore: undefined }, deltaQoQ: undefined }
    },
    {
      code: '2330',
      name: '台積電',
      industry: '半導體',
      price: 1000,
      pe: 20,
      change5dPct: 2.5,
      change10dPct: 5.0,
      change20dPct: 8.0,
      change1mPct: 10.0,
      volumeLots: 30000,
      latestOpMargin: 45.2,
      latestEps: 12.3,
      latestNetMargin: 40.1,
      latestRevYoY: 30.5,
      latestCumYoY: 28.4,
      doubleArrow: 15.0,
      sixEval: { current: { avgScore: 3.8 }, deltaQoQ: 0.2 }
    }
  ];

  // Missing change1mPct should sort to the bottom in both desc and asc
  ui.tableSort.strong = { col: 'change1mPct', dir: 'desc' };
  const descSorted = ui._sortResults('strong', mockRows);
  assert.equal(descSorted[0].code, '2330');
  assert.equal(descSorted[1].code, '9999');

  ui.tableSort.strong = { col: 'change1mPct', dir: 'asc' };
  const ascSorted = ui._sortResults('strong', mockRows);
  assert.equal(ascSorted[0].code, '2330');
  assert.equal(ascSorted[1].code, '9999');
});

test('GoodStockUI defaults six_indicators sort to marketCap desc and preserves marketCap in cache', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  const ui = new GoodStockUI();

  assert.equal(ui.tableSort.six_indicators.col, 'marketCap');
  assert.equal(ui.tableSort.six_indicators.dir, 'desc');
  assert.equal(ui.pageLimit.six_indicators, 50);

  const sorted = ui._sortResults('six_indicators', [
    { code: 'A', marketCap: 120 },
    { code: 'B', marketCap: null },
    { code: 'C', marketCap: 5000 }
  ]);
  assert.deepEqual(sorted.map((x) => x.code), ['C', 'A', 'B']);

  // Verify getEnrichedUniverse caches result for identical state
  GoodStockCore.invalidateCache();
  const list1 = GoodStockCore.getEnrichedUniverse({ stock: { overview: [], watchlist: [] } });
  const list2 = GoodStockCore.getEnrichedUniverse({ stock: { overview: [], watchlist: [] } });
  assert.equal(list1, list2);

  // Verify expanding advanced filters drawer renders without ReferenceError
  ui.showAdvancedFilters = true;
  const html = ui._renderSixIndicatorsScreener({ stock: { overview: [], watchlist: [] } }, ['半導體'], list1);
  assert.ok(html.includes('id="six-scope"'));
  // Verify stock with no financials gets null scores and '待同步' grade (no fake scores)
  const emptyEval = GoodStockCore.evaluateSixIndicatorsWithHistory({ code: '0050', quarters: [], monthlyRevenues: [] });
  assert.equal(emptyEval.current.avgScore, null);
  assert.equal(emptyEval.current.grade, '待同步');
  assert.equal(emptyEval.deltaMoM, null);
  assert.equal(emptyEval.deltaQoQ, null);
  // Verify 1-quarter summary without finmind-batch/live also gets null avgScore and '待同步'
  const partialEval = GoodStockCore.evaluateSixIndicatorsWithHistory({
    code: '1102',
    dataSource: 'universe-index',
    quarters: [{ q: '2026Q3', opMargin: 7.77, eps: 2.86 }],
    monthlyRevenues: [{ ym: '2026-10', yoy: 12.5 }]
  });
  assert.equal(partialEval.current.avgScore, null);
  assert.equal(partialEval.current.grade, '待同步');
});

test('AssetCore.getFsSharedAssets preserves negative amounts on non-expense rows', async () => {
  const { AssetCore } = await import('../tools/asset-tracker/core.js');
  const res = AssetCore.getFsSharedAssets({
    asset: {
      config: [],
      recentLogs: [
        { 日期: '2026-04-09', 性質: '轉帳', 類別: '換匯', 帳戶: '中信', 幣別: 'TWD', 金額: -65845, 標籤: 'FS' },
        { 日期: '2026-04-09', 性質: '轉帳', 類別: '換匯', 帳戶: '中信_定存', 幣別: 'USD', 金額: 2037, 標籤: 'FS' },
        { 日期: '2026-04-16', 性質: '轉帳', 類別: '定存解約', 帳戶: '中信', 幣別: 'TWD', 金額: 70000, 標籤: 'FS' },
        { 日期: '2026-04-16', 性質: '轉帳', 類別: '定存解約', 帳戶: '中信_定存', 幣別: 'TWD', 金額: -70000, 標籤: 'FS' },
        { 日期: '2026-05-01', 性質: '支出', 類別: '雜支', 帳戶: '中信', 幣別: 'TWD', 金額: 500, 標籤: 'FS' }
      ]
    }
  });
  assert.equal(res.totalTwd, -66345);
  assert.equal(res.totalUsd, 2037);
});

test('GoodStockCore.estimateTargetPrices dynamically computes PE bands from live price', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');

  // Case 1: 4967-like low PE stock (Price: 216.5, TTM EPS: 90.95 => PE ~ 2.38)
  const stock4967 = {
    code: '4967',
    name: '十銓',
    price: 216.5,
    quarters: [
      { q: '2026Q3', eps: 90.95, revYoY: 159.4 }
    ]
  };

  const res1 = GoodStockCore.estimateTargetPrices(stock4967, { horizon: 1 });
  assert.equal(res1.currentPe, 2.38);
  assert.equal(res1.peSource, 'dynamic-live');
  // Bands should be dynamic [1.9, 2.4, 3.0] rather than static [12, 16, 20]
  assert.deepEqual(res1.peBands, [1.9, 2.4, 3.0]);
  // All target prices should be reasonable (close to ~200-400), not thousands
  for (const line of res1.lines) {
    assert.ok(line.targetPrice > 100 && line.targetPrice < 500, `Target price ${line.targetPrice} should be realistic`);
  }

  // Case 2: Update live price updates currentPe and peBands dynamically
  const updatedStock4967 = { ...stock4967, price: 300 };
  const resUpdated = GoodStockCore.estimateTargetPrices(updatedStock4967, { horizon: 1 });
  assert.equal(resUpdated.currentPe, 3.3);
  assert.deepEqual(resUpdated.peBands, [2.6, 3.3, 4.1]);

  // Case 3: Manual override with custom peBands
  const resCustom = GoodStockCore.estimateTargetPrices(stock4967, { peBands: [5, 8, 10] });
  assert.equal(resCustom.peSource, 'custom');
  assert.deepEqual(resCustom.peBands, [5, 8, 10]);

  // Case 4: Stock with PE >= 10 uses integer rounded bands
  const stock2330 = {
    code: '2330',
    name: '台積電',
    price: 1000,
    quarters: [
      { q: '2026Q1', eps: 10 },
      { q: '2026Q2', eps: 10 },
      { q: '2026Q3', eps: 12 },
      { q: '2026Q4', eps: 13, revYoY: 25 }
    ]
  };
  const res2330 = GoodStockCore.estimateTargetPrices(stock2330, { horizon: 1 });
  assert.equal(res2330.ttmEps, 45);
  assert.equal(res2330.currentPe, 22.22);
  assert.deepEqual(res2330.peBands, [18, 22, 28]);

  // Case 5: Stock with no price and no PE falls back to fallback peBands
  const noPriceStock = {
    code: '0000',
    price: 0,
    pe: null,
    quarters: [{ q: '2026Q3', eps: 2 }]
  };
  const resFallback = GoodStockCore.estimateTargetPrices(noPriceStock, { horizon: 1 });
  assert.equal(resFallback.peSource, 'fallback');
  assert.deepEqual(resFallback.peBands, [12, 16, 20]);
});

test('StockTrackerUI search inputs render with type search and isolated list containers', async () => {
  const { StockTrackerUI } = await import('../tools/stock-tracker/ui.js');
  const ui = new StockTrackerUI();

  const mockState = {
    stock: {
      overview: [
        { '代號': '2330.TW', '市場': 'TW', '類型': '進攻型', '剩餘股數': 1000, '平均成本(原幣)': 800, '現價(原幣)': 1000, '市值(TWD)': 1000000, '未實現(TWD)': 200000, '報酬率': 0.25 },
        { '代號': 'NVDA', '市場': 'US', '類型': '進攻型', '剩餘股數': 50, '平均成本(原幣)': 100, '現價(原幣)': 140, '市值(TWD)': 224000, '未實現(TWD)': 64000, '報酬率': 0.4 }
      ],
      settings: []
    }
  };

  const mockStore = {
    getState: () => mockState,
    getConfig: () => ({ lastSyncAt: null })
  };

  // Test Holdings tab rendering
  ui.activeTab = 'holdings';
  const mockContainerHoldings = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  ui.render(mockContainerHoldings, mockState, mockStore);

  assert.ok(mockContainerHoldings.innerHTML.includes('id="filter-query" type="search"'));
  assert.ok(mockContainerHoldings.innerHTML.includes('id="holdings-list-container"'));

  // Test Rebalance tab rendering
  ui.activeTab = 'rebalance';
  const mockContainerReb = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  ui.render(mockContainerReb, mockState, mockStore);

  assert.ok(mockContainerReb.innerHTML.includes('id="rebalance-query" type="search"'));
  assert.ok(mockContainerReb.innerHTML.includes('id="rebalance-table-container"'));
});

test('TwseRadarCore v4.0 engine parses real_twse_v4.csv and computes 0-100 risk thermometer', async () => {
  const { parseCsvText, generateDemoData, inferDataMeta, runQuantEngine, buildLatestSummary, DEFAULT_PARAMS, STRATEGY_PRESETS } = await import('../tools/twse-radar/core.js');
  const csvText = fs.readFileSync(path.join(ROOT, 'tools/twse-radar/real_twse_v4.csv'), 'utf8');
  const parsed = parseCsvText(csvText, 'real_twse_v4.csv');
  assert.ok(parsed && parsed.rawData.length >= 1000);
  assert.equal(parsed.dataMeta.hasChip, true);
  assert.equal(parsed.dataMeta.hasUs, true);
  assert.equal(parsed.dataMeta.hasFx, true);

  const res = runQuantEngine(parsed.rawData, DEFAULT_PARAMS, parsed.dataMeta);
  const summary = buildLatestSummary(parsed.rawData, DEFAULT_PARAMS, parsed.dataMeta, res);
  assert.equal(summary.maxScore, 100);
  assert.ok(summary.score >= 0 && summary.score <= 100);
  assert.equal(summary.activeFactorCount, parsed.dataMeta.hasOtc ? 5 : 4);
  assert.equal(DEFAULT_PARAMS.futQ, 12);
  assert.equal(DEFAULT_PARAMS.spotQ, 12);
  assert.equal(DEFAULT_PARAMS.maLen, 15);
  assert.equal(DEFAULT_PARAMS.confirmDays, 1);
  assert.equal(DEFAULT_PARAMS.maintTh, 157);
  assert.equal(DEFAULT_PARAMS.yellowScore, 70);
  assert.equal(DEFAULT_PARAMS.redScore, 85);
  assert.equal(DEFAULT_PARAMS.reentryDays, 3);
  assert.equal(STRATEGY_PRESETS.presetB.params.confirmDays, 2);
  assert.equal(STRATEGY_PRESETS.presetB.params.volQ, 85);

  // Full 5-factor dataset (with OTC populated) activates all 5 factors
  const demo = generateDemoData();
  const demoMeta = inferDataMeta(demo);
  assert.equal(demoMeta.hasOtc, true);
  const demoSum = buildLatestSummary(demo, DEFAULT_PARAMS, demoMeta);
  assert.equal(demoSum.activeFactorCount, 5);
  assert.equal(demoSum.maxScore, 100);
});

test('TwseRadarUI renders native 5-tab v4.0 responsive views with zoom, calendar jump, and settings tab', async () => {
  const { TwseRadarUI } = await import('../tools/twse-radar/ui.js');
  const { TwseRadarCore } = await import('../tools/twse-radar/core.js');
  const ui = new TwseRadarUI();
  ui._csvLoadedAttempted = true; // Skip network fetch in unit test

  const makeMockContainer = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });

  // Tab 1 (default): Minimalist T+1 action directive + 5 v4.0 factors, no iframe
  assert.equal(ui.activeTab, 'action');
  const cAction = makeMockContainer();
  ui.render(cAction, {}, {});
  assert.ok(!cAction.innerHTML.includes('<iframe'));
  assert.ok(cAction.innerHTML.includes('radar-hero'));
  assert.ok(cAction.innerHTML.includes('風險溫度'));
  assert.ok(cAction.innerHTML.includes('OTC 櫃買廣度'));
  assert.ok(cAction.innerHTML.includes('美股費半 / VIX'));

  // Tab 2: Interactive SVG chart with date range inputs & zoom controls
  ui.activeTab = 'radar';
  const cRadar = makeMockContainer();
  ui.render(cRadar, {}, {});
  assert.ok(cRadar.innerHTML.includes('id="radar-svg-host"'));
  assert.ok(cRadar.innerHTML.includes('id="radar-date-start"'));
  assert.ok(cRadar.innerHTML.includes('id="radar-date-end"'));
  assert.ok(cRadar.innerHTML.includes('id="btn-radar-zoom-in"'));

  // Tab 3: Yearly calendar with clickable days & current month marker
  ui.activeTab = 'calendar';
  const cCal = makeMockContainer();
  ui.render(cCal, {}, {});
  assert.ok(cCal.innerHTML.includes('radar-cal-grid'));
  assert.ok(cCal.innerHTML.includes('data-cal-date='));
  assert.ok(cCal.innerHTML.includes('data-cal-current-month="true"'));

  // Calendar click -> _jumpToDate switches to Tab 2 focused on that date
  const { rawData } = TwseRadarCore.getWorkingData();
  const sampleDate = rawData[Math.floor(rawData.length / 2)].Date;
  ui._jumpToDate(sampleDate, rawData);
  assert.equal(ui.activeTab, 'radar');
  assert.equal(ui.focusDate, sampleDate);
  const cFocused = makeMockContainer();
  ui.render(cFocused, {}, {});
  assert.ok(cFocused.innerHTML.includes(`聚焦日期：${sampleDate}`));

  // Tab 4: Audit KPIs & What-If simulator (params moved out to Tab 5)
  ui.activeTab = 'audit';
  const cAudit = makeMockContainer();
  ui.render(cAudit, {}, {});
  assert.ok(cAudit.innerHTML.includes('form-radar-whatif'));
  assert.ok(cAudit.innerHTML.includes('歷次大跌波段複盤'));
  assert.ok(!cAudit.innerHTML.includes('id="form-radar-params"'));

  // Tab 5: Full v4.0 parameter settings tab + OOS grid search scanner + Preset A/B buttons
  ui.activeTab = 'settings';
  const cSettings = makeMockContainer();
  ui.render(cSettings, {}, {});
  assert.ok(cSettings.innerHTML.includes('id="btn-radar-preset-a"'));
  assert.ok(cSettings.innerHTML.includes('id="btn-radar-preset-b"'));
  assert.ok(cSettings.innerHTML.includes('id="btn-radar-scan-apply"'));
  assert.ok(cSettings.innerHTML.includes('id="btn-radar-scan-only"'));
  assert.ok(cSettings.innerHTML.includes('id="form-radar-params"'));
  assert.ok(cSettings.innerHTML.includes('name="useUsFilter"'));
  assert.ok(cSettings.innerHTML.includes('name="yellowScore"'));
  assert.ok(cSettings.innerHTML.includes('name="finmindToken"'));
});

test('TwseRadarCore.runOosGridSearch scans 81 combos and applies best combo when requested', async () => {
  const { TwseRadarCore, DEFAULT_PARAMS } = await import('../tools/twse-radar/core.js');
  const scan = TwseRadarCore.runOosGridSearch({ applyBest: false });
  assert.equal(scan.combosCount, 81);
  assert.equal(scan.topResults.length, 8);
  assert.equal(scan.applied, false);
  assert.ok(scan.bestCombo && typeof scan.bestCombo.futDelta5d === 'number');
  assert.ok(scan.topResults[0].score >= scan.topResults[1].score);

  const scanApply = TwseRadarCore.runOosGridSearch({ applyBest: true });
  assert.equal(scanApply.applied, true);
  assert.ok(scanApply.latestSummary && scanApply.latestSummary.maxScore === 100);
  // Restore defaults after test
  TwseRadarCore.updateParams(DEFAULT_PARAMS);
});

test('GAS Code.gs and copy-paste version stay structurally in sync', () => {
  const codeGs = fs.readFileSync(path.join(ROOT, 'backend-gas/Code.gs'), 'utf8').replace(/^\uFEFF/, '');
  const copyGs = fs.readFileSync(path.join(ROOT, 'data/GAS_直接複製貼上版.gs'), 'utf8').replace(/^\uFEFF/, '');
  const stripConfig = (s) => s.replace(/function getConfig_\(\)\s*\{[\s\S]*?\n\}/, 'function getConfig_() { /* normalized */ }');
  assert.equal(stripConfig(codeGs), stripConfig(copyGs));
});

test('NavHistory manages bounded stack, deduplicates identical top state, and restores scrollY', async () => {
  const { NavHistory, bindTwoStepConfirm } = await import('../core/nav-history.js');
  const hist = new NavHistory({ maxDepth: 3 });

  assert.equal(hist.canGoBack(), false);
  assert.equal(hist.peek(), null);

  assert.equal(hist.push({ toolId: 'hub', label: '總覽', viewState: { tab: 'a' }, scrollY: 120 }), true);
  // Duplicate top entry should update scrollY without growing stack
  assert.equal(hist.push({ toolId: 'hub', label: '總覽', viewState: { tab: 'a' }, scrollY: 480 }), false);
  assert.equal(hist.size(), 1);
  assert.equal(hist.peek().scrollY, 480);

  hist.push({ toolId: 'stock-tracker', label: '2330 庫存', viewState: { sym: '2330' }, scrollY: 200 });
  hist.push({ toolId: 'goodstock', label: '選股結果', viewState: { mode: 'six' }, scrollY: 900 });
  hist.push({ toolId: 'twse-radar', label: '2026 日曆', viewState: { tab: 'calendar' }, scrollY: 300 });
  // Bounded at maxDepth = 3 (oldest 'hub' evicted)
  assert.equal(hist.size(), 3);
  assert.equal(hist.pop().toolId, 'twse-radar');
  assert.equal(hist.pop().label, '選股結果');
  assert.equal(hist.pop().toolId, 'stock-tracker');
  assert.equal(hist.canGoBack(), false);

  // Two-step confirm requires two clicks within timeout
  let confirmed = 0;
  const listeners = {};
  const classes = new Set();
  const mockBtn = {
    innerHTML: '刪除',
    textContent: '刪除',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c)
    },
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: (ev, fn) => { listeners[ev] = fn; }
  };
  bindTwoStepConfirm(mockBtn, {
    confirmText: '再點一次確認',
    timeoutMs: 5000,
    onConfirm: () => { confirmed += 1; }
  });
  const fakeEvent = { preventDefault: () => {}, stopPropagation: () => {} };
  listeners.click(fakeEvent);
  assert.equal(confirmed, 0);
  assert.equal(mockBtn.textContent, '再點一次確認');
  assert.equal(classes.has('btn-danger-confirm'), true);

  listeners.click(fakeEvent);
  assert.equal(confirmed, 1);
  assert.equal(classes.has('btn-danger-confirm'), false);
});

test('UX enhancements render contextual controls, sequential prev/next, local-update hooks, and shell nav wiring', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btn-nav-back"'), 'Topbar contextual back button missing');
  assert.ok(html.includes('id="topbar-more-menu"'), 'Topbar overflow menu missing');
  assert.ok(html.includes('id="floating-nav-pill"'), 'Floating quick nav pill missing');
  assert.ok(html.includes("addEventListener('popstate'"), 'Browser popstate listener missing');

  // GoodStockUI: folded maintenance drawer + sequential prev/next from screener list
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const gs = new GoodStockUI();
  gs._universeTriggered = true;
  gs.screenerMode = 'six_indicators';
  const mockContainer = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });
  const cGsScreen = mockContainer();
  gs.render(cGsScreen, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
  assert.ok(cGsScreen.innerHTML.includes('id="btn-gs-toggle-maint"'));
  assert.ok(cGsScreen.innerHTML.includes('id="gs-maintenance-panel" hidden'));
  assert.ok(gs.lastScreenerCodes.length >= 2);

  const secondCode = gs.lastScreenerCodes[1];
  gs.openStockInfo(secondCode, 'all');
  const cGsInfo = mockContainer();
  gs.render(cGsInfo, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
  assert.ok(cGsInfo.innerHTML.includes('◀ 上一檔'));
  assert.ok(cGsInfo.innerHTML.includes('下一檔 ▶'));
  assert.ok(cGsInfo.innerHTML.includes(`2 / ${gs.lastScreenerCodes.length}`));

  // StockTrackerUI: snapshot roundtrip, Escape handling, and in-place rebalance markers
  const { StockTrackerUI } = await import('../tools/stock-tracker/ui.js');
  const st = new StockTrackerUI();
  st.activeTab = 'holdings';
  st.selectedSymbol = '2330.TW';
  const stSnap = st.getViewSnapshot();
  assert.equal(stSnap.label, '2330.TW 庫存');
  assert.equal(st.handleEscape(), true);
  assert.equal(st.selectedSymbol, null);
  st.restoreViewSnapshot(stSnap.state);
  assert.equal(st.selectedSymbol, '2330.TW');

  // AssetTrackerUI: in-place category selects & simulator IDs
  const { AssetTrackerUI } = await import('../tools/asset-tracker/ui.js');
  const at = new AssetTrackerUI();
  at.activeForm = 'expense';
  at.activeTab = 'fixed_sim';
  const cAt = mockContainer();
  at.render(cAt, { asset: { accounts: [], config: [], expenses: [], recentLogs: [], debts: [] } }, { getState: () => ({}) });
  assert.ok(cAt.innerHTML.includes('id="select-exp-sub"'));
  assert.ok(cAt.innerHTML.includes('id="sim-kpi-total"'));
  assert.ok(cAt.innerHTML.includes('id="asset-sub-tabs"'));
  assert.equal(at.handleEscape(), true);
  assert.equal(at.activeForm, null);

  // TwseRadarUI: sticky unsaved changes bar on settings tab & Escape clears focusDate
  const { TwseRadarUI } = await import('../tools/twse-radar/ui.js');
  const rd = new TwseRadarUI();
  rd._csvLoadedAttempted = true;
  rd.activeTab = 'settings';
  const cRd = mockContainer();
  rd.render(cRd, {}, {});
  assert.ok(cRd.innerHTML.includes('id="radar-dirty-bar" hidden'));
  rd.focusDate = '2026-01-05';
  assert.equal(rd.handleEscape(), true);
  assert.equal(rd.focusDate, null);
});

test('GoodStockCore aligns finmind-batch netProfitYoY/revM fields and evaluates inflection points', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  const batchStock = {
    code: '9988',
    name: '批次財報對齊測試',
    industry: '半導體業',
    marketCap: 200,
    price: 150,
    pe: 15,
    yield: 4.5,
    dataSource: 'finmind-batch',
    monthlyRevenues: [
      { ym: '2026-05', revM: 100, yoy: 28 },
      { ym: '2026-06', revM: 110, yoy: 30 },
      { ym: '2026-07', revM: 115, yoy: 32 },
      { ym: '2026-08', revM: 120, yoy: 35 },
      { ym: '2026-09', revM: 125, yoy: 38 },
      { ym: '2026-10', revM: 130, yoy: 42 }
    ],
    quarters: [
      { q: '2025Q2', revM: 250, opMargin: 16, netMargin: 13, eps: 1.5, revYoY: 10, netProfitYoY: 15, invTurnover: 1.8, fcfM: 30 },
      { q: '2025Q3', revM: 280, opMargin: 17, netMargin: 14, eps: 1.8, revYoY: 20, netProfitYoY: 25, invTurnover: 1.9, fcfM: 35 },
      { q: '2025Q4', revM: 300, opMargin: 18, netMargin: 15, eps: 2.0, revYoY: 25, netProfitYoY: 55, invTurnover: 2.0, fcfM: 40 },
      { q: '2026Q1', revM: 320, opMargin: 19, netMargin: 16, eps: 2.2, revYoY: 30, netProfitYoY: 62, invTurnover: 2.1, fcfM: 45 },
      { q: '2026Q2', revM: 360, opMargin: 20, netMargin: 17, eps: 2.5, revYoY: 36, netProfitYoY: 75, invTurnover: 2.2, fcfM: 50 },
      { q: '2026Q3', revM: 400, opMargin: 21, netMargin: 18, eps: 3.0, revYoY: 42, netProfitYoY: 88, invTurnover: 2.3, fcfM: 60 }
    ]
  };

  const score = GoodStockCore.scoreSixIndicatorsAtWindow(batchStock, 0, 0);
  // netProfitYoY 62%, 75%, 88% (all >= 50%) MUST score 4.0, not fallback 2.0
  assert.equal(score.byKey.profitGrowth, 4.0);
  assert.equal(score.avgScore, 4.0);

  const growth = GoodStockCore.computeGrowthAnalysis(batchStock);
  assert.equal(growth.rows[0].latestVal, '400');
  assert.ok(growth.rows[0].qoq > 0, 'Quarterly revenue QoQ should read revM accurately');
});

test('GoodStockCore.rankTopPicks enforces gatekeepers, scores real universe cleanly, and renders Top Picks UI', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');

  const uniJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/goodstock/tw-universe-index.json'), 'utf8'));
  const prevUni = GoodStockCore._universeIndex;
  try {
    GoodStockCore._universeIndex = uniJson;
    GoodStockCore.invalidateCache();

    const state = { stock: { overview: [], watchlist: [] } };
    const balanced = GoodStockCore.rankTopPicks(state, { style: 'balanced', limit: 20 });
    const growth = GoodStockCore.rankTopPicks(state, { style: 'growth', limit: 20 });
    const value = GoodStockCore.rankTopPicks(state, { style: 'value', limit: 20 });

    assert.equal(balanced.usingSeedFallback, false);
    assert.ok(balanced.syncedCount >= 300, `Expected >= 300 synced stocks, got ${balanced.syncedCount}`);
    assert.ok(balanced.eligibleCount > 0, 'Expected eligible stocks in real universe');
    assert.ok(balanced.items.length > 0 && balanced.items.length <= 20);
    assert.ok(balanced.marketMedianPe > 5 && balanced.marketMedianPe < 60);

    const fatalIds = new Set(GoodStockCore.FATAL_LANDMINE_IDS);
    for (let i = 0; i < balanced.items.length; i++) {
      const s = balanced.items[i];
      assert.equal(s.rankInfo.rank, i + 1);
      assert.ok(s.dataSource === 'finmind-batch' || s.dataSource === 'finmind-live');
      assert.ok(s.sixEval.current.avgScore >= 2.8);
      assert.ok(s.ttmEps > 0 && s.pe > 0 && s.marketCap >= 50);
      assert.ok(s.landmines.hitCount <= 1);
      assert.ok(!s.landmines.items.some((lm) => lm.hit && fatalIds.has(lm.id)), `Fatal landmine leaked on ${s.code}`);
      assert.ok(s.rankInfo.totalScore >= 0 && s.rankInfo.totalScore <= 100);
      assert.ok(s.rankInfo.reason.length > 10);
      assert.ok(s.rankInfo.tag.label.length > 0);
      assert.ok(Array.isArray(s.rankInfo.risks));
      if (i > 0) {
        assert.ok(balanced.items[i - 1].rankInfo.totalScore >= s.rankInfo.totalScore);
      }
    }

    // Value style must strictly enforce avgScore >= 3.0
    for (const s of value.items) {
      assert.ok(s.sixEval.current.avgScore >= 3.0, `Value pick ${s.code} had avgScore ${s.sixEval.current.avgScore} < 3.0`);
    }

    // Growth vs Value style should produce distinct weighted scores
    assert.ok(growth.weights.momentum > value.weights.momentum);
    assert.ok(value.weights.valuation > growth.weights.valuation);

    // Inflection filter in six_indicators mode
    const inflections = GoodStockCore.screenStocks(state, 'six_indicators', { scope: 'SYNCED_FIN', onlyInflection: true });
    for (const s of inflections) {
      assert.equal(s.isInflection, true);
      assert.ok(s.sixEval.prevQuarter.avgScore < 3.0 && s.sixEval.current.avgScore >= 3.0);
    }

    // UI renders SOP Guide as default screener tab (Top Picks tab removed) and wires inflection preset in six_indicators
    const ui = new GoodStockUI();
    ui._universeTriggered = true;
    assert.equal(ui.screenerMode, 'sop_guide');
    const mockC = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });
    const cDefault = mockC();
    ui.render(cDefault, state, { getState: () => state });
    assert.ok(cDefault.innerHTML.includes('🎯 四步選股 SOP'));
    assert.ok(!cDefault.innerHTML.includes('★ 系統精選排行'));
    assert.ok(!cDefault.innerHTML.includes('data-gs-screen="top_picks"'));

    ui.screenerMode = 'six_indicators';
    const cSix = mockC();
    ui.render(cSix, state, { getState: () => state });
    assert.ok(cSix.innerHTML.includes('data-six-preset="INFLECTION"'));
  } finally {
    GoodStockCore._universeIndex = prevUni;
    GoodStockCore.invalidateCache();
  }
});

test('StockCore.addTrade defaults TW broker to B and StockCore.updateTrade edits lots safely', async () => {
  const { StockCore } = await import('../tools/stock-tracker/core.js');
  const state = {
    stock: {
      settings: [],
      fx: [{ '採用': '32.5' }],
      overview: [],
      recentTrades: [],
      recentExits: []
    }
  };
  const mutations = [];
  const mockStore = {
    mutate(type, payload, updater) {
      mutations.push({ type, payload });
      updater(state);
    }
  };

  // TW stock without explicit broker should default to 'B'
  const twTrade = StockCore.addTrade(state, {
    symbol: '2330.TW',
    date: '2026-11-20',
    price: 1000,
    shares: 1000,
    type: '進攻型'
  }, mockStore);
  assert.equal(twTrade['市場'], 'TW');
  assert.equal(twTrade['券商'], 'B');

  // US stock without explicit broker should default to 'F'
  const usTrade = StockCore.addTrade(state, {
    symbol: 'NVDA',
    date: '2026-11-21',
    price: 140,
    shares: 10
  }, mockStore);
  assert.equal(usTrade['市場'], 'US');
  assert.equal(usTrade['券商'], 'F');

  // Add a partial exit of 400 shares on 2330.TW
  state.stock.recentExits.push({
    id: 'ex-1',
    '交易id': twTrade.id,
    '出場日': '2026-11-22',
    '出場價': '1050',
    '出場股數': '400'
  });

  // Attempting to reduce entry shares below exited shares (400) must throw
  assert.throws(() => {
    StockCore.updateTrade(state, {
      id: twTrade.id,
      price: 980,
      shares: 300
    }, mockStore);
  }, /不可小於此批次已出場股數/);

  // Valid update recalculates overview remaining shares, avg cost, and broker distribution
  const updated = StockCore.updateTrade(state, {
    id: twTrade.id,
    date: '2026-11-19',
    broker: 'B',
    type: '防禦型',
    price: 950,
    shares: 1200,
    note: '修正成交價'
  }, mockStore);

  assert.equal(updated['進場日'], '2026-11-19');
  assert.equal(updated['進場價'], '950');
  assert.equal(updated['進場股數'], '1200');
  assert.equal(updated['類型'], '防禦型');
  assert.equal(updated['備註'], '修正成交價');
  assert.equal(mutations.at(-1).type, 'stock.updateTrade');

  const ov = state.stock.overview.find((r) => r['代號'] === '2330.TW');
  assert.equal(ov['剩餘股數'], '800'); // 1200 - 400 exited
  assert.equal(ov['平均成本(原幣)'], '950');
  assert.equal(ov['類型'], '防禦型');
  assert.equal(ov['券商分佈'], 'B:800');
});

test('GAS doPost stock.updateTrade updates matching row in 交易明細 sheet', () => {
  const rows = [
    ['id', '建立時間', '類型', '市場', '券商', '代號', '進場日', '進場價', '進場股數', '備註'],
    ['tr-001', '2026-11-01 10:00', '進攻型', 'TW', 'B', '2330.TW', '2026-11-01', 1000, 1000, '原備註']
  ];
  let writtenRange = null;
  let writtenValues = null;
  const mockSheet = {
    getDataRange: () => ({ getValues: () => rows }),
    getRange: (r, c, numR, numC) => {
      writtenRange = { r, c, numR, numC };
      return {
        setValues: (vals) => { writtenValues = vals; }
      };
    }
  };
  const { ctx } = loadGasContext({
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: (name) => (name === '交易明細' ? mockSheet : null)
      })
    }
  });

  const res = JSON.parse(ctx.doPost({
    postData: {
      contents: JSON.stringify({
        action: 'batchMutate',
        token: 'TEST_SECRET_TOKEN',
        mutations: [{
          id: 'mut-edit-1',
          type: 'stock.updateTrade',
          payload: {
            id: 'tr-001',
            '類型': '防禦型',
            '市場': 'TW',
            '券商': 'B',
            '代號': '2330.TW',
            '進場日': '2026-11-02',
            '進場價': '980',
            '進場股數': '1500',
            '備註': '已編輯'
          }
        }]
      })
    }
  })._text);

  assert.equal(res.ok, true);
  assert.deepEqual(res.syncedIds, ['mut-edit-1']);
  assert.deepEqual(writtenRange, { r: 2, c: 3, numR: 1, numC: 8 });
  assert.deepEqual(JSON.parse(JSON.stringify(writtenValues)), [['防禦型', 'TW', 'B', '2330.TW', '2026-11-02', 980, 1500, '已編輯']]);
});

test('TwseRadarUI renders clickable 5 factor cards and expands inline detail panel with normal standards', async () => {
  const { TwseRadarUI } = await import('../tools/twse-radar/ui.js');
  const ui = new TwseRadarUI();
  ui._csvLoadedAttempted = true;
  const mockContainer = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });

  // Initial render: all 5 factor cards are clickable, detail panel closed
  const c0 = mockContainer();
  ui.render(c0, {}, null, () => {});
  for (const k of ['f1', 'f2', 'f3', 'f4', 'f5']) {
    assert.ok(c0.innerHTML.includes(`data-radar-factor="${k}"`), `Missing factor card ${k}`);
  }
  assert.ok(!c0.innerHTML.includes('id="radar-factor-detail-panel"'));

  // Select factor 1 -> inline detail panel renders normal standard & alert rule
  ui.selectedFactorKey = 'f1';
  const c1 = mockContainer();
  ui.render(c1, {}, null, () => {});
  assert.ok(c1.innerHTML.includes('id="radar-factor-detail-panel"'));
  assert.ok(c1.innerHTML.includes('正常標準'));
  assert.ok(c1.innerHTML.includes('觸發警戒條件'));
  assert.ok(c1.innerHTML.includes('外資空單+匯率'));

  // Escape key closes detail panel
  assert.equal(ui.handleEscape(), true);
  assert.equal(ui.selectedFactorKey, null);
});

test('GAS readSalarySheet_ parses N_薪資 rows, sorts newest first, and computes salaryAnnual', () => {
  const { ctx } = loadGasContext();
  const mockAssetSS = {
    getSheetByName(name) {
      if (name !== 'N_薪資') return null;
      return {
        getDataRange: () => ({
          getDisplayValues: () => [
            ['年_薪資', '年', '月', '項目', '日期', '薪資(實領)', '明細', '大筆花費', '支出', '銀行明細', '備註'],
            ['2026', '2026', '11', '績效獎金', '2026-11-13', '$287,959', '', '', '', '', ''],
            ['2026', '2026', '12', '11月薪水', '2026-12-05', '$70,500', '員工持股4000+4000', '', '', '', '最新入帳'],
            ['', '', '', '', '', '', '', '', '', '', '']
          ]
        })
      };
    }
  };

  const res = JSON.parse(JSON.stringify(ctx.readSalarySheet_(mockAssetSS)));
  assert.equal(res.salaryRecords.length, 2);
  assert.equal(res.salaryRecords[0].date, '2026-12-05');
  assert.equal(res.salaryRecords[0].amount, 70500);
  assert.equal(res.salaryRecords[0].item, '11月薪水');
  assert.equal(res.salaryRecords[1].date, '2026-11-13');
  assert.equal(res.salaryAnnual.length, 1);
  assert.equal(res.salaryAnnual[0].year, 2026);
  assert.equal(res.salaryAnnual[0].annualSalary, 358459);
});

test('AssetCore.getSalaryData prioritizes cloud salaryRecords and computes annualList dynamically when salaryAnnual is empty', async () => {
  const { AssetCore } = await import('../tools/asset-tracker/core.js');
  const state = {
    asset: {
      salaryRecords: [
        { yearTag: '2026', year: 2026, month: 12, item: '11月薪水', date: '2026-12-05', amount: 70500 },
        { yearTag: '2026', year: 2026, month: 11, item: '績效獎金', date: '2026-11-13', amount: 287959 }
      ],
      salaryAnnual: []
    }
  };

  const out = AssetCore.getSalaryData(state);
  assert.equal(out.totalRecordsCount, 2);
  assert.equal(out.records[0].date, '2026-12-05');
  assert.equal(out.annualList.length, 1);
  assert.equal(out.annualList[0].year, 2026);
  assert.equal(out.annualList[0].annualSalary, 358459);
  assert.equal(out.annualList[0].baseTotal, 70500);
  assert.equal(out.annualList[0].bonusTotal, 287959);
});

test('index.html protects open expense/log/salary/trade forms from cloud-pull rerender wipe', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('hasOpenForm'), 'index.html should check hasOpenForm');
  assert.ok(html.includes('#form-add-expense'), 'index.html should protect expense form');
  assert.ok(html.includes('#form-add-log'), 'index.html should protect log form');
  assert.ok(html.includes('#form-add-salary'), 'index.html should protect salary form');
  assert.ok(html.includes("(isEditingInView || hasOpenForm) && reason === 'cloud-pull'"));
});

test('StockCore.getUnifiedTradeRecords merges BUY/SELL timeline, computes realized PnL, and filters cleanly', async () => {
  const { StockCore } = await import('../tools/stock-tracker/core.js');
  const state = {
    stock: {
      fx: [{ '幣別': 'USD', '匯率': '32' }],
      settings: [],
      recentTrades: [
        { id: 'T1', '代號': '2330.TW', '市場': 'TW', '類型': '防禦型', '券商': 'B', '進場日': '2026-10-01', '進場價': '1000', '進場股數': '100', '備註': '加碼台積' },
        { id: 'T2', '代號': 'NVDA', '市場': 'US', '類型': '進攻型', '券商': 'FT', '進場日': '2025-08-15', '進場價': '100', '進場股數': '10', '備註': 'AI主軸' }
      ],
      recentExits: [
        { id: 'E1', '交易id': 'T1', '出場日': '2026-12-10', '出場價': '1100', '出場股數': '50', '備註': '部分獲利了結' }
      ]
    }
  };

  const all = StockCore.getUnifiedTradeRecords(state);
  assert.equal(all.summary.totalCount, 3);
  assert.equal(all.summary.buyCount, 2);
  assert.equal(all.summary.sellCount, 1);
  assert.equal(all.summary.realizedTwd, 5000); // (1100 - 1000) * 50
  assert.equal(all.records[0].side, 'SELL'); // newest date 2026-12-10
  assert.equal(all.records[0].symbol, '2330.TW');
  assert.deepEqual(all.years, ['2026', '2025']);

  const sellOnly = StockCore.getUnifiedTradeRecords(state, { side: 'SELL' });
  assert.equal(sellOnly.records.length, 1);
  assert.equal(sellOnly.records[0].realizedTwd, 5000);

  const byYear = StockCore.getUnifiedTradeRecords(state, { year: '2025' });
  assert.equal(byYear.records.length, 1);
  assert.equal(byYear.records[0].symbol, 'NVDA');

  const byQuery = StockCore.getUnifiedTradeRecords(state, { query: 'nvda' });
  assert.equal(byQuery.records.length, 1);
  assert.equal(byQuery.records[0].symbol, 'NVDA');
});

test('StockTrackerUI renders unified trades tab with summary cards, filters, and search input', async () => {
  const { StockTrackerUI } = await import('../tools/stock-tracker/ui.js');
  const ui = new StockTrackerUI();
  ui.activeTab = 'trades';
  const container = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const state = {
    stock: {
      fx: [{ '幣別': 'USD', '匯率': '32' }],
      settings: [],
      overview: [],
      watchlist: [],
      recentTrades: [
        { id: 'T1', '代號': '2330.TW', '市場': 'TW', '類型': '防禦型', '券商': 'B', '進場日': '2026-10-01', '進場價': '1000', '進場股數': '100', '備註': '測試買進' }
      ],
      recentExits: [
        { id: 'E1', '交易id': 'T1', '出場日': '2026-12-10', '出場價': '1100', '出場股數': '50', '備註': '測試賣出' }
      ]
    }
  };

  ui.render(container, state, { getState: () => state, getConfig: () => ({}) }, () => {});
  assert.ok(container.innerHTML.includes('data-tab="trades"'));
  assert.ok(container.innerHTML.includes('股票交易紀錄（買進 + 賣出時間軸）'));
  assert.ok(container.innerHTML.includes('id="input-trade-search"'));
  assert.ok(container.innerHTML.includes('id="trades-table-container"'));
  assert.ok(container.innerHTML.includes('2330.TW'));
  assert.ok(container.innerHTML.includes('測試賣出'));
});

test('TwseRadarCore persists params to dedicated lightweight key even if main cache quota throws', async () => {
  const { TwseRadarCore, RADAR_STORAGE_KEY, RADAR_PARAMS_STORAGE_KEY } = await import('../tools/twse-radar/core.js');
  const mem = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => {
      if (k === RADAR_STORAGE_KEY) throw new Error('QuotaExceededError');
      mem.set(k, String(v));
    },
    removeItem: (k) => mem.delete(k)
  };
  try {
    TwseRadarCore.updateParams({ fwdDays: 15, crashPct: -8 });
    assert.ok(mem.has(RADAR_PARAMS_STORAGE_KEY), 'dedicated params key should be written');
    const reloaded = TwseRadarCore.loadCache();
    assert.equal(reloaded.params.fwdDays, 15);
    assert.equal(reloaded.params.crashPct, -8);
  } finally {
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  }
});

test('store.js _checkUrlPairing guards decoded.radar with !isSameAppliedPair', () => {
  const src = fs.readFileSync(path.join(ROOT, 'core/store.js'), 'utf8');
  assert.ok(src.includes("if (decoded.radar && typeof decoded.radar === 'object' && !isSameAppliedPair)"));
  assert.ok(src.includes("localStorage.setItem('nic_twse_radar_params_v1'"));
});

test('GoodStockCore enhanced strong, trend, and newhigh screeners evaluate price/volume/MA and blank-skip rules', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  // Build 65-day uptrend price & surging volume series
  const bullPrices = Array.from({ length: 65 }, (_, i) => Number((100 + i * 1.5 + (i >= 60 ? (i - 59) * 10 : 0)).toFixed(2)));
  const bullVols = Array.from({ length: 65 }, (_, i) => (i >= 62 ? 1200 : 300));
  const mockUniverse = {
    updatedAt: '2026-12-22',
    stocks: [
      {
        code: '9991',
        name: '強勢範例',
        market: 'TWSE',
        industry: '半導體',
        price: bullPrices[bullPrices.length - 1],
        recentPrices: bullPrices,
        recentVolumes: bullVols,
        monthlyRevenues: [
          { ym: '2026-08', revM: 100, yoy: 10 },
          { ym: '2026-09', revM: 120, yoy: 15 },
          { ym: '2026-10', revM: 150, yoy: 25 },
          { ym: '2026-11', revM: 200, yoy: 40 }
        ],
        quarters: [
          { q: '2025Q4', opMargin: 10, eps: 1.0 },
          { q: '2026Q1', opMargin: 12, eps: 1.5 },
          { q: '2026Q2', opMargin: 15, eps: 2.0 },
          { q: '2026Q3', opMargin: 22, eps: 3.5 }
        ]
      }
    ]
  };
  const prevIdx = GoodStockCore._universeIndex;
  GoodStockCore._universeIndex = mockUniverse;
  GoodStockCore._enrichedCache = null;
  try {
    const strongRes = GoodStockCore.screenStocks({}, 'strong', {
      minPrice: 50, minOpMargin: 0, minVolumeLots: 100,
      cond1Days: 5, cond1GainPct: 20,
      cond2Days: 3, cond2PrevDays: 10, cond2VolSurgePct: 50,
      cond3Days: '', cond3GainPct: ''
    });
    assert.ok(strongRes.some((s) => s.code === '9991'), '9991 should match strong screener');

    const trendRes = GoodStockCore.screenStocks({}, 'trend', {
      moveDays: 20, moveDir: 'UP', movePct: 30,
      breakoutDays: 20, breakoutDir: 'HIGH', maFilter: 'BULL'
    });
    assert.ok(trendRes.some((s) => s.code === '9991'), '9991 should match bull trend screener');

    const nhRes = GoodStockCore.screenStocks({}, 'newhigh', {
      revHighMonths: 3, opHighQuarters: 3, epsHighQuarters: 3,
      priceHighDays: 20, volHighDays: 5
    });
    assert.ok(nhRes.some((s) => s.code === '9991'), '9991 should match all 5 newhigh conditions');

    // Blank fields should skip conditions
    const nhPartial = GoodStockCore.screenStocks({}, 'newhigh', {
      revHighMonths: 3, opHighQuarters: '', epsHighQuarters: '', priceHighDays: '', volHighDays: ''
    });
    assert.ok(nhPartial.some((s) => s.code === '9991'), 'blank newhigh fields should be skipped');
  } finally {
    GoodStockCore._universeIndex = prevIdx;
    GoodStockCore._enrichedCache = null;
  }
});

test('GoodStockUI renders upgraded strong, trend, and newhigh screener controls and rank chart', async () => {
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const ui = new GoodStockUI();
  const mockState = { stock: { overview: [], watchlist: [] } };
  const mkContainer = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });

  ui.activeTab = 'screener';
  ui.screenerMode = 'strong';
  const cStrong = mkContainer();
  ui.render(cStrong, mockState, { getState: () => mockState }, () => {});
  assert.ok(cStrong.innerHTML.includes('id="strong-c1-days"'));
  assert.ok(cStrong.innerHTML.includes('id="strong-c2-prev"'));
  assert.ok(cStrong.innerHTML.includes('id="strong-c3-days"'));
  assert.ok(cStrong.innerHTML.includes('data-strong-preset="ADVANCED"'));

  ui.screenerMode = 'trend';
  const cTrend = mkContainer();
  ui.render(cTrend, mockState, { getState: () => mockState }, () => {});
  assert.ok(cTrend.innerHTML.includes('id="trend-move-dir"'));
  assert.ok(cTrend.innerHTML.includes('id="trend-breakout-dir"'));
  assert.ok(cTrend.innerHTML.includes('id="trend-ma-filter"'));

  ui.screenerMode = 'newhigh';
  const cNh = mkContainer();
  ui.render(cNh, mockState, { getState: () => mockState }, () => {});
  assert.ok(cNh.innerHTML.includes('id="nh-rev"'));
  assert.ok(cNh.innerHTML.includes('id="nh-vol"'));
  assert.ok(cNh.innerHTML.includes('data-nh-preset="CLEAR"'));
  assert.ok(cNh.innerHTML.includes('基準季'));
  assert.ok(cNh.innerHTML.includes('基準月'));
});

test('GoodStockCore computes true YTD cumulative revenue YoY (latestCumYoY) from monthly history', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  const prevIdx = GoodStockCore._universeIndex;
  GoodStockCore._universeIndex = {
    updatedAt: '2026-12-22',
    stocks: [
      {
        code: '9992',
        name: '累計測試',
        market: 'TWSE',
        industry: '電子',
        price: 100,
        monthlyRevenues: [
          { ym: '2025-01', revM: 100, yoy: 0, cumYoY: 0 },
          { ym: '2025-02', revM: 100, yoy: 0, cumYoY: 0 },
          { ym: '2026-01', revM: 120, yoy: 20, cumYoY: 20 },
          { ym: '2026-02', revM: 180, yoy: 80, cumYoY: 80 } // stale cumYoY=80, true YTD is (300-200)/200 = 50%
        ],
        quarters: [{ q: '2026Q3', opMargin: 15, eps: 2 }]
      }
    ]
  };
  GoodStockCore._enrichedCache = null;
  try {
    const u = GoodStockCore.getEnrichedUniverse({});
    const s = u.find((x) => x.code === '9992');
    assert.equal(s.latestRevYoY, 80);
    assert.equal(s.latestCumYoY, 50);
  } finally {
    GoodStockCore._universeIndex = prevIdx;
    GoodStockCore._enrichedCache = null;
  }
});

test('GoodStockCore.runFourStepSop filters landmines, scores momentum+chips, and GoodStockUI renders sop_guide', async () => {
  const { GoodStockCore } = await import('../tools/goodstock/core.js');
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const bullPrices = Array.from({ length: 65 }, (_, i) => Number((100 + i * 1.2).toFixed(2)));
  const bullVols = Array.from({ length: 65 }, (_, i) => (i >= 62 ? 900 : 300));
  const prevIdx = GoodStockCore._universeIndex;
  GoodStockCore._universeIndex = {
    updatedAt: '2026-12-22',
    stocks: [
      {
        code: '8881',
        name: '黃金範例',
        market: 'TWSE',
        industry: '半導體',
        price: 180,
        pe: 14,
        recentPrices: bullPrices,
        recentVolumes: bullVols,
        trustNet5d: 350,
        foreignNet5d: 800,
        monthlyRevenues: [
          { ym: '2026-06', revM: 90, yoy: 18 },
          { ym: '2026-07', revM: 95, yoy: 20 },
          { ym: '2026-08', revM: 110, yoy: 25 },
          { ym: '2026-09', revM: 135, yoy: 32 },
          { ym: '2026-10', revM: 165, yoy: 42 },
          { ym: '2026-11', revM: 210, yoy: 55 }
        ],
        quarters: [
          { q: '2025Q4', revM: 300, opMargin: 18, netMargin: 15, eps: 2.5, revYoY: 20, netProfitYoY: 25, invTurnover: 1.5, fcfM: 50 },
          { q: '2026Q1', revM: 350, opMargin: 20, netMargin: 17, eps: 3.0, revYoY: 25, netProfitYoY: 30, invTurnover: 1.6, fcfM: 60 },
          { q: '2026Q2', revM: 420, opMargin: 23, netMargin: 19, eps: 3.6, revYoY: 35, netProfitYoY: 40, invTurnover: 1.7, fcfM: 80 },
          { q: '2026Q3', revM: 520, opMargin: 26, netMargin: 22, eps: 4.5, revYoY: 45, netProfitYoY: 55, invTurnover: 1.8, fcfM: 120 }
        ],
        finSyncedAt: '2026-12-22'
      }
    ]
  };
  GoodStockCore._enrichedCache = null;
  try {
    const res = GoodStockCore.runFourStepSop({}, { style: 'golden', requireMomentum: true });
    assert.ok(res.items.some((s) => s.code === '8881'), '8881 should pass 4-step golden SOP');
    const item = res.items.find((s) => s.code === '8881');
    assert.equal(item.valuationLevel, 'CHEAP');
    assert.ok(item.badges.some((b) => b.text.includes('投信5日')));

    const ui = new GoodStockUI();
    ui.activeTab = 'screener';
    ui.screenerMode = 'sop_guide';
    const c = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(c, { stock: { overview: [], watchlist: [] } }, { getState: () => ({}) }, () => {});
    assert.ok(c.innerHTML.includes('data-gs-screen="sop_guide"'));
    assert.ok(c.innerHTML.includes('Step 1 · 大盤水位'));
    assert.ok(c.innerHTML.includes('8881 黃金範例'));
  } finally {
    GoodStockCore._universeIndex = prevIdx;
    GoodStockCore._enrichedCache = null;
  }
});

test('StockCore.getUnifiedTradeRecords computes strategyStats win rate and PnL by #tag', async () => {
  const { StockCore } = await import('../tools/stock-tracker/core.js');
  const state = {
    stock: {
      fx: [{ '幣別': 'USD', '匯率': '32' }],
      settings: [],
      recentTrades: [
        { id: 'T1', '代號': '2330.TW', '市場': 'TW', '進場日': '2026-10-01', '進場價': '1000', '進場股數': '100', '備註': '#四步SOP 測試進場' }
      ],
      recentExits: [
        { id: 'E1', '交易id': 'T1', '出場日': '2026-12-01', '出場價': '1120', '出場股數': '50', '備註': '獲利了結' }
      ]
    }
  };
  const out = StockCore.getUnifiedTradeRecords(state);
  const sopStat = out.strategyStats.find((s) => s.tag === '#四步SOP');
  assert.ok(sopStat, 'should aggregate #四步SOP strategy stats');
  assert.equal(sopStat.buyCount, 1);
  assert.equal(sopStat.sellCount, 1);
  assert.equal(sopStat.winRatePct, 100);
  assert.equal(sopStat.realizedTwd, 6000);
});

test('TwseRadarUI params form uses step="1" for window so default 252 passes HTML5 validation', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/twse-radar/ui.js'), 'utf8');
  assert.ok(src.includes('name="window" min="60" max="504" step="1"'), 'window input should allow 252 with step=1');
});

test('UsGoodStockCore isolates US data, enforces guardrails (50MA + 7d earnings), allows unlimited focus items, and renders UI', async () => {
  const { UsGoodStockCore } = await import('../tools/goodstock/us-core.js');
  const { GoodStockUI } = await import('../tools/goodstock/ui.js');
  const { agentBridge } = await import('../core/agent-bridge.js');

  try {
    // 1. Empty state: no hardcoded hot-stock fallback
    UsGoodStockCore.clearUniverseIndex();
    const emptyRes = UsGoodStockCore.runUsSop({ style: 'sepa' });
    assert.equal(emptyRes.loaded, false);
    assert.equal(emptyRes.items.length, 0);
    assert.equal(emptyRes.focusItems.length, 0);

    const uiEmpty = new GoodStockUI();
    uiEmpty._universeTriggered = true;
    uiEmpty._usUniverseTriggered = true;
    uiEmpty.screenerMode = 'us_sop';
    const cEmpty = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    uiEmpty.render(cEmpty, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
    assert.ok(cEmpty.innerHTML.includes('尚未載入美股獨立索引檔'));

    // 2. Loaded US universe with 4Y 5-dim finHealth: >5 healthy compounders + 1 overextended + 1 earnings-soon + 1 RED landmine
    const makeStock = (code, overrides = {}) => ({
      code,
      name: `${code} Corp`,
      sector: 'Technology',
      industry: 'Software',
      marketCapB: 120,
      price: 150,
      ma50: 142,
      ma200: 120,
      distMa50Pct: 5.6,
      drawdown52wPct: -3.0,
      aboveMa50: true,
      aboveMa200: true,
      maBullishAligned: true,
      rsRating: 90,
      revenueGrowthPct: 28,
      earningsGrowthPct: 35,
      roePct: 28,
      operatingMarginPct: 26,
      fcfMarginPct: 24,
      ruleOf40: 52,
      forwardPe: 24,
      pegRatio: 1.1,
      debtToEquity: 0.4,
      nextEarningsDate: '2026-11-15',
      asOfDate: '2026-10-01',
      finHealth: {
        latestFy: '2025',
        avgScore: 4.38,
        prevAvgScore: 3.75,
        deltaYoY: 0.63,
        healthColor: 'GREEN',
        prevHealthColor: 'YELLOW',
        redFlags: [],
        dims: { profitability: 4.5, growth: 4.5, dividend: null, stability: 5.0, capitalAlloc: 3.5 },
        prevDims: { profitability: 4.0, growth: 3.5, dividend: null, stability: 3.0, capitalAlloc: 4.5 },
        roicPct: 22.4,
        sharesYoYPct: -2.1,
        changeSummary: '年度變化：穩健+2.0、成長+1.0；健康色 YELLOW→GREEN；年總營收 +28.0%（股數 -2.1% 回購助攻）',
        yearlyHistory: [
          { fy: '2025', avgScore: 4.38, healthColor: 'GREEN', redFlags: [], dims: { profitability: 4.5, growth: 4.5, dividend: null, stability: 5.0, capitalAlloc: 3.5 }, revYoYPct: 28.0, sharesYoYPct: -2.1 },
          { fy: '2024', avgScore: 3.75, healthColor: 'YELLOW', redFlags: [], dims: { profitability: 4.0, growth: 3.5, dividend: null, stability: 3.0, capitalAlloc: 4.5 }, revYoYPct: 14.0, sharesYoYPct: -1.0 }
        ]
      },
      ...overrides
    });

    const mockIndex = {
      schemaVersion: '1.0',
      asOfDate: '2026-10-01',
      generatedAt: '2026-10-01T21:00:00Z',
      benchmark: 'SPY',
      universeSource: 'S&P 500 + Nasdaq 100',
      marketRegime: {
        asOfDate: '2026-10-01',
        status: 'BULL',
        label: '🟢 順風多頭',
        advice: 'SPY 與 QQQ 維持多頭排列',
        spy: { price: 570, aboveMa50: true, aboveMa200: true, distMa50Pct: 2.1 },
        qqq: { price: 490, aboveMa50: true, aboveMa200: true, distMa50Pct: 3.0 },
        vix: { price: 15.2, level: 'CALM' },
        us10y: { yieldPct: 4.05 }
      },
      stocks: [
        makeStock('US01'),
        makeStock('US02'),
        makeStock('US03'),
        makeStock('US04'),
        makeStock('US05'),
        makeStock('US06'),
        makeStock('US07'),
        makeStock('HOT1', { distMa50Pct: 26.5 }), // Overextended (>20%) -> excluded from focus
        makeStock('ERN1', { nextEarningsDate: '2026-10-05' }), // 4 days to earnings -> excluded from focus
        makeStock('RED1', { finHealth: { latestFy: '2025', avgScore: 2.0, prevAvgScore: 2.5, deltaYoY: -0.5, healthColor: 'RED', prevHealthColor: 'YELLOW', redFlags: ['連兩年自由現金流為負'], dims: { profitability: 1.5, growth: 2.5, dividend: 0, stability: 1.0, capitalAlloc: 1.0 }, prevDims: null, yearlyHistory: [] } })
      ]
    };

    UsGoodStockCore.setUniverseIndex(mockIndex);
    const res = UsGoodStockCore.runUsSop({ style: 'compounder' });
    assert.equal(res.loaded, true);
    assert.equal(res.funnel.total, 10);
    assert.equal(res.funnel.step1Safe, 9);
    // Focus list must NOT cap at 5: all 7 healthy candidates qualify
    assert.equal(res.focusItems.length, 7);
    assert.ok(!res.focusItems.some((s) => s.code === 'HOT1'), 'overextended stock must be excluded from focus');
    assert.ok(!res.focusItems.some((s) => s.code === 'ERN1'), 'earnings-soon stock must be excluded from focus');
    assert.ok(!res.items.some((s) => s.code === 'RED1'), 'RED health color stock must fail Step 1');

    const hotEval = res.items.find((s) => s.code === 'HOT1');
    assert.equal(hotEval.sop.isOverextended, true);
    assert.ok(hotEval.sop.actionTag.label.includes('乖離過熱'));

    const ernEval = res.items.find((s) => s.code === 'ERN1');
    assert.equal(ernEval.sop.isEarningsSoon, true);
    assert.equal(ernEval.sop.daysToEarnings, 4);
    assert.ok(ernEval.sop.actionTag.label.includes('財報倒數 4 天'));

    // Improving (拐點) & Growth (SEPA/40法則) styles work cleanly
    const imp = UsGoodStockCore.runUsSop({ style: 'improving' });
    assert.equal(imp.focusItems.length, 7);
    const grw = UsGoodStockCore.runUsSop({ style: 'growth' });
    assert.equal(grw.focusItems.length, 7);

    // Agent Bridge headless action works
    const agentOut = await agentBridge.invoke('goodstock-us', 'runUsSop', { style: 'compounder' });
    assert.equal(agentOut.ok, true);
    assert.equal(agentOut.exitCode, 0);
    assert.equal(agentOut.data.focusCount, 7);
    assert.equal(agentOut.data.benchmark, 'SPY');
    assert.equal(agentOut.data.focusItems[0].healthColor, 'GREEN');
    assert.equal(agentOut.data.focusItems[0].finDeltaYoY, 0.63);

    // UI renders Step 0, unlimited focus expand button (>6), health badges, and SVG radar detail card with gap for missing dim
    const ui = new GoodStockUI();
    ui._universeTriggered = true;
    ui._usUniverseTriggered = true;
    ui.screenerMode = 'us_sop';
    ui.usSopInspectCode = 'US01';
    const cUs = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(cUs, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
    assert.ok(cUs.innerHTML.includes('Step 0 · 美股大環境確認'));
    assert.ok(cUs.innerHTML.includes('🟢 順風多頭'));
    assert.ok(cUs.innerHTML.includes('🏆 今日優先行動焦點（共 7 檔，無上限）'));
    assert.ok(cUs.innerHTML.includes('展開全部符合焦點 (共 7 檔)'));
    assert.ok(cUs.innerHTML.includes('id="us-sop-ticker-search"'));
    assert.ok(cUs.innerHTML.includes('id="us-health-modal-backdrop"'));
    assert.ok(cUs.innerHTML.includes('下一檔 ▶'));
    assert.ok(cUs.innerHTML.includes('美股五維財報雷達圖'));
    assert.ok(cUs.innerHTML.includes('股息力 (缺)'));
    assert.ok(cUs.innerHTML.includes('stroke-dasharray="4 3"'));
    assert.ok(cUs.innerHTML.includes('完整年報三表'));
    assert.ok(cUs.innerHTML.includes('收盤基準日'));
    assert.ok(cUs.innerHTML.includes('財報倒數 4 天'));
    assert.ok(cUs.innerHTML.includes('乖離過熱、等回測'));

    // Direct lookup works for RED-light filtered-out stocks AND off-index live cached stocks with explicit provenance
    const redFound = UsGoodStockCore.getEvaluatedStockByCode('RED1', 'compounder');
    assert.ok(redFound, 'should allow inspecting filtered-out RED stock directly');
    assert.equal(redFound.sop.healthColor, 'RED');

    UsGoodStockCore.cacheLiveStock({
      code: 'RKLB',
      name: 'Rocket Lab USA',
      sector: 'Industrials',
      asOfDate: '2026-12-23',
      fetchedAt: '2026-12-24T00:05:00Z',
      dataSource: 'yahoo-live-gas',
      dataQuality: 'TTM_ONLY',
      dataQualityLabel: '🟡 Yahoo 即時抓取 · 僅最新季報/TTM 估算（冷門股未含 4 年年報歷史）',
      price: 28.5,
      ma50: 24.0,
      ma200: 15.0,
      distMa50Pct: 18.75,
      aboveMa50: true,
      aboveMa200: true,
      maBullishAligned: true,
      revenueGrowthPct: 55
    });
    ui.usSopInspectCode = 'RKLB';
    const cLive = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    ui.render(cLive, { stock: { overview: [], watchlist: [] } }, { getState: () => ({ stock: { overview: [], watchlist: [] } }) });
    assert.ok(cLive.innerHTML.includes('RKLB'));
    assert.ok(cLive.innerHTML.includes('Yahoo 即時代理'));
    assert.ok(cLive.innerHTML.includes('2026-12-23'));
    assert.ok(cLive.innerHTML.includes('冷門股未含 4 年年報歷史'));

    assert.equal(ui.handleEscape(), true);
    assert.equal(ui.usSopInspectCode, null);
  } finally {
    UsGoodStockCore.clearUniverseIndex();
  }
});
