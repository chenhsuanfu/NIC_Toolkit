import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStockPortfolioMetrics,
  buildAssetHealthMetrics,
  buildAiAdvisorPrompt,
  parseAiAdvisorResponse,
  renderAiAdvisorPanel,
  sanitizeRadarSuggestedParams
} from '../core/ai-advisor.js';

const MOCK_STATE = {
  stock: {
    options: { usdTwd: 32 },
    overview: [
      { '代號': '2330', '名稱': '台積電', '市場': 'TW', '類型': '核心型', '剩餘股數': 1000, '成本(TWD)': 600000, '市值(TWD)': 987654, '未實現(TWD)': 387654 },
      { '代號': 'NVDA', '名稱': 'NVIDIA', '市場': 'US', '類型': '進攻型', '剩餘股數': 100, '成本(TWD)': 300000, '市值(TWD)': 456789, '未實現(TWD)': 156789 },
      { '代號': '9999', '名稱': '弱勢股', '市場': 'TW', '類型': '衛星型', '剩餘股數': 2000, '成本(TWD)': 200000, '市值(TWD)': 150000, '未實現(TWD)': -50000 }
    ],
    dailySnapshots: [{ '累計已實現(TWD)': 88888 }]
  },
  asset: {
    config: { realEstateBase: 12000000, targetTotalAsset: 10000000, fxMap: { TWD: 1, USD: 32 } },
    accounts: [
      { '帳戶名': '秘密銀行活存', '屬性': '儲蓄', '幣別': 'TWD', '台幣金額': 765432 },
      { '帳戶名': '緊急保障專戶', '屬性': '保障', '幣別': 'TWD', '台幣金額': 600000 },
      { '帳戶名': '台股券商', '屬性': '國內股票', '幣別': 'TWD', '台幣金額': 1500000 }
    ],
    debts: [
      { '債務名稱': '秘密房貸', '目前餘額(自動)': 5432100, '每月還款': 25000 }
    ],
    recentExpenses: [
      { '日期': '2026-11-05', '固定變動': '固定', '金額': 35000 },
      { '日期': '2026-12-05', '固定變動': '固定', '金額': 45000 }
    ]
  }
};

test('Privacy masking strips all absolute amounts and account names from metrics and prompts', () => {
  const stockMasked = buildStockPortfolioMetrics(MOCK_STATE, { maskAmounts: true });
  assert.equal(stockMasked.maskAmounts, true);
  assert.equal(stockMasked.holdingCount, 3);
  assert.equal(stockMasked.totalMarketTwd, undefined);
  assert.equal(stockMasked.topHoldings[0].marketTwd, undefined);
  assert.equal(stockMasked.losingHeavyCount, 1); // 9999 has weight > 5% and ROI = -25%

  const assetMasked = buildAssetHealthMetrics(MOCK_STATE, { maskAmounts: true });
  assert.equal(assetMasked.netWorthTwd, undefined);
  assert.equal(assetMasked.totalDebtTwd, undefined);
  assert.ok(assetMasked.emergencyFundMonths > 0); // 765432 / (40000 + 25000)

  const { prompt } = buildAiAdvisorPrompt(MOCK_STATE, { scope: 'cfo', maskAmounts: true });
  assert.ok(prompt.includes('隱私脫敏'));
  assert.ok(prompt.includes('toolSuggestions'));
  // Ensure no secret absolute amounts or account names leak into masked prompt
  assert.ok(!prompt.includes('987654'));
  assert.ok(!prompt.includes('765432'));
  assert.ok(!prompt.includes('5432100'));
  assert.ok(!prompt.includes('秘密銀行活存'));
  assert.ok(!prompt.includes('秘密房貸'));

  // Full mode explicitly includes amounts
  const { prompt: fullPrompt } = buildAiAdvisorPrompt(MOCK_STATE, { scope: 'cfo', maskAmounts: false });
  assert.ok(fullPrompt.includes('987654'));
  assert.ok(fullPrompt.includes('5432100'));
});

test('parseAiAdvisorResponse extracts fenced JSON, clamps healthScore, validates scope, and preserves toolSuggestions', () => {
  const rawAi = [
    '以下是你的財務與工具健檢結果：',
    '```json',
    JSON.stringify({
      scope: 'cfo',
      healthScore: 120,
      summary: '核心持股集中度偏高，但緊急預備金充足',
      strengths: ['緊急預備金超過 10 個月'],
      risks: [{ level: 'high', title: '單一持股過高', detail: 'Top1 超過 60%' }],
      actions: [{ priority: 'P0', action: '適度分散單一持股', reason: '降低單一風險' }],
      toolSuggestions: [{ area: 'stock-tracker', title: '加入單一持股權重警戒線', impact: 'high', effort: 'low', detail: '超過 25% 自動提醒' }]
    }),
    '```'
  ].join('\n');

  const ok = parseAiAdvisorResponse(rawAi, 'cfo');
  assert.equal(ok.ok, true);
  assert.equal(ok.report.healthScore, 100); // clamped
  assert.equal(ok.report.risks.length, 1);
  assert.equal(ok.report.actions[0].priority, 'P0');
  assert.equal(ok.report.toolSuggestions[0].title, '加入單一持股權重警戒線');

  const mismatch = parseAiAdvisorResponse(rawAi, 'stock');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes('視角不符'));

  const bad = parseAiAdvisorResponse('plain text with no json', 'stock');
  assert.equal(bad.ok, false);
});

test('renderAiAdvisorPanel renders report card, privacy badge, and toolSuggestions cleanly', () => {
  const parsed = parseAiAdvisorResponse(JSON.stringify({
    scope: 'stock',
    healthScore: 82,
    summary: '結構穩健',
    strengths: ['台美股配置均衡'],
    risks: [{ level: 'medium', title: '衛星股回檔', detail: '留意停損' }],
    actions: [{ priority: 'P1', action: '檢視弱勢股財報', reason: '確認基本面' }],
    toolSuggestions: [{ area: 'stock-tracker', title: '新增股息再投入追蹤', impact: 'high', effort: 'medium', detail: '更準確計算含息報酬' }]
  }), 'stock');

  const html = renderAiAdvisorPanel({
    scope: 'stock',
    open: true,
    maskAmounts: true,
    activeReport: parsed.report
  }, 'stock');

  assert.ok(html.includes('隱私脫敏'));
  assert.ok(html.includes('82 分'));
  assert.ok(html.includes('AI 工具優化建議'));
  assert.ok(html.includes('新增股息再投入追蹤'));
});

test('goodstock and radar scopes generate prompts, clamp suggestedParams safely, and render AI radar apply UI', () => {
  // 1. GoodStock scope
  const gsBuilt = buildAiAdvisorPrompt({}, {
    scope: 'goodstock',
    goodstockMetrics: { twMarket: { universeCount: 1095 }, usMarket: { universeCount: 503 } }
  });
  assert.equal(gsBuilt.scope, 'goodstock');
  assert.ok(gsBuilt.prompt.includes('好股價選股引擎與雙引擎統計摘要'));
  assert.ok(gsBuilt.prompt.includes('toolSuggestions'));

  // 2. Radar parameter sanitization guardrails
  const sanitized = sanitizeRadarSuggestedParams({
    confirmDays: 99,        // clamp to max 5
    volQ: 10,               // clamp to min 60
    yellowScore: 78,
    redScore: 75,           // must be >= yellowScore + 5 -> auto-adjusted to 88
    yellowPos: 40,
    redPos: 45,             // yellowPos must be >= redPos + 10 -> auto-adjusted to 65
    useUsFilter: false,
    unknownHackKey: 12345   // stripped
  });
  assert.equal(sanitized.confirmDays, 5);
  assert.equal(sanitized.volQ, 60);
  assert.ok(sanitized.redScore >= sanitized.yellowScore + 5);
  assert.ok(sanitized.yellowPos >= sanitized.redPos + 10);
  assert.equal(sanitized.useUsFilter, false);
  assert.equal(sanitized.unknownHackKey, undefined);

  // 3. Radar prompt + response parsing + UI render
  const radarBuilt = buildAiAdvisorPrompt({}, {
    scope: 'radar',
    radarMetrics: { latestDirective: { score: 62, level: 'green' } }
  });
  assert.ok(radarBuilt.prompt.includes('suggestedParams'));
  assert.ok(radarBuilt.prompt.includes('numericBounds'));

  const parsedRadar = parseAiAdvisorResponse(JSON.stringify({
    scope: 'radar',
    healthScore: 86,
    summary: '避險效率良好，可略升確認天數減少盤整誤報',
    strengths: ['捕捉歷史主要崩盤波段'],
    risks: [{ level: 'medium', title: '震盪盤雜訊', detail: '單日急跌易觸發短線訊號' }],
    actions: [{ priority: 'P1', action: '測試 confirmDays=2', reason: '過濾單日假跌破' }],
    toolSuggestions: [{ area: 'twse-radar', title: '新增美債殖利率濾網', impact: 'high', effort: 'medium', detail: '補強利率急升風險' }],
    paramRationale: '提高確認天數並微調黃燈門檻',
    suggestedParams: { confirmDays: 2, yellowScore: 72 }
  }), 'radar');

  assert.equal(parsedRadar.ok, true);
  assert.deepEqual(parsedRadar.report.suggestedParams, { confirmDays: 2, yellowScore: 72 });

  const radarHtml = renderAiAdvisorPanel({
    scope: 'radar',
    open: true,
    activeReport: parsedRadar.report
  }, 'radar', { currentRadarParams: { confirmDays: 1, yellowScore: 70 } });
  assert.ok(radarHtml.includes('AI 建議減碼雷達參數校準'));
  assert.ok(radarHtml.includes('data-ai-radar-apply="1"'));
  assert.ok(radarHtml.includes('1 →'));
  assert.ok(radarHtml.includes('新增美債殖利率濾網'));
});
