/**
 * NIC_Toolkit Shared AI Portfolio & Household Asset Advisor
 * - Three scopes: 'stock' (股票庫存健檢), 'asset' (家庭資產健檢), 'cfo' (家庭 CFO 整合健檢)
 * - Privacy-first: maskAmounts defaults to true (strips absolute TWD/USD amounts & account names)
 * - Built-in toolSuggestions schema so AI also acts as a product advisor for NIC_Toolkit
 * - Zero external dependencies, safe degradation in Node.js (no DOM / no localStorage)
 */

import { StockCore } from '../tools/stock-tracker/core.js';
import { AssetCore } from '../tools/asset-tracker/core.js';

const STORAGE_KEY = 'nic_ai_advisor_history_v1';
const MAX_HISTORY_PER_SCOPE = 10;

const toNum = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const cleaned = String(v).replace(/(?:NT\$|US\$|[$,%\s,])/gi, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
};

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const ADVISOR_SCOPES = {
  stock: { key: 'stock', label: '📈 股票庫存健檢', short: '股票庫存' },
  asset: { key: 'asset', label: '🏠 家庭資產診斷', short: '家庭資產' },
  cfo: { key: 'cfo', label: '🧭 家庭 CFO 整合健檢', short: 'CFO 整合' },
  goodstock: { key: 'goodstock', label: '🎯 好股價引擎健檢', short: '好股價' },
  radar: { key: 'radar', label: '📡 減碼雷達健檢', short: '減碼雷達' }
};

export const RADAR_PARAM_BOUNDS = {
  futQ: { min: 5, max: 30, integer: true, desc: '外資期貨淨空單分位門檻 (%)' },
  futDelta5d: { min: -20000, max: -2000, integer: true, desc: '外資期貨 5 日淨空單急增門檻 (口)' },
  spotQ: { min: 5, max: 30, integer: true, desc: '外資現貨 5 日賣超分位門檻 (%)' },
  maLen: { min: 5, max: 60, integer: true, desc: '短中期均線破線週期 (日)' },
  confirmDays: { min: 1, max: 5, integer: true, desc: '連續破線確認天數' },
  dropPct: { min: -4.0, max: -0.5, integer: false, desc: '單日長黑跌幅門檻 (%)' },
  volMult: { min: 1.0, max: 2.0, integer: false, desc: '爆量倍數門檻' },
  volQ: { min: 60, max: 95, integer: true, desc: '20 日波動率分位警戒 (%)' },
  maintTh: { min: 140, max: 170, integer: true, desc: '估算融資維持率警戒線 (%)' },
  retDays: { min: 5, max: 20, integer: true, desc: '短線跌幅觀察天數' },
  yellowScore: { min: 50, max: 80, integer: true, desc: '黃燈減碼風險分數門檻' },
  redScore: { min: 65, max: 95, integer: true, desc: '紅燈重砍風險分數門檻' },
  yellowPos: { min: 30, max: 85, integer: true, desc: '黃燈目標持股水位 (%)' },
  redPos: { min: 0, max: 55, integer: true, desc: '紅燈目標持股水位 (%)' },
  reentryDays: { min: 1, max: 10, integer: true, desc: '安全回補確認天數' }
};

export const RADAR_BOOL_PARAM_KEYS = new Set([
  'useFutDelta',
  'useFxConfirm',
  'useUsFilter',
  'useOtcSignal',
  'useMa240Protect',
  'useOversoldProtect'
]);

/**
 * Validate and clamp AI-suggested TWSE Radar parameters against safe bounds.
 */
export function sanitizeRadarSuggestedParams(rawParams) {
  if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawParams)) {
    if (RADAR_BOOL_PARAM_KEYS.has(k)) {
      if (typeof v === 'boolean') {
        out[k] = v;
        count += 1;
      }
      continue;
    }
    const spec = RADAR_PARAM_BOUNDS[k];
    if (!spec) continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    const clamped = clamp(n, spec.min, spec.max);
    out[k] = spec.integer ? Math.round(clamped) : round2(clamped);
    count += 1;
  }
  if (count === 0) return null;
  if (out.yellowScore !== undefined && out.redScore !== undefined && out.redScore < out.yellowScore + 5) {
    out.redScore = clamp(out.yellowScore + 10, RADAR_PARAM_BOUNDS.redScore.min, RADAR_PARAM_BOUNDS.redScore.max);
  }
  if (out.yellowPos !== undefined && out.redPos !== undefined && out.yellowPos < out.redPos + 10) {
    out.yellowPos = clamp(out.redPos + 20, RADAR_PARAM_BOUNDS.yellowPos.min, RADAR_PARAM_BOUNDS.yellowPos.max);
  }
  return out;
}

export const TOOLKIT_CAPABILITIES_SUMMARY = [
  '1. 好股價 (goodstock)：台股六大財務指標季報(0-4分)與月營收時光機、美股五維年報體質(0-5分)與類晨星DCF公允價、雙引擎策略分流(逆勢左側 vs 順勢右側)、台美股獨立 SOP 準確度時光機與 AI 參數校準。',
  '2. 股票庫存 (stock-tracker)：台美股交易明細與持股總覽、市值/未實現/已實現損益、好股價體質自動交叉比對與紅燈警示、實質公司歸戶(Entity HHI)與產業曝險儀表板。',
  '3. 家庭資產 (asset-tracker)：多幣別帳戶餘額、儲蓄/保障/台股/美股/不動產資產配置、負債餘額與月還款、日常收支記帳與目標資產進度。',
  '4. 大盤雷達 (twse-radar)：台股大盤風險溫度計(0-100)、5大籌碼/波動因子、6大強化濾網、歷史崩盤回測與 AI 參數校準。'
];

/**
 * Extract privacy-safe (or full) stock portfolio metrics in a single O(N) pass.
 */
export function buildStockPortfolioMetrics(state, opts = {}) {
  const maskAmounts = opts.maskAmounts !== false;
  const topN = Number.isFinite(Number(opts.topN)) && Number(opts.topN) > 0 ? Number(opts.topN) : 15;
  const portfolioIntel = opts.portfolioIntel || null;
  const sopLookup = typeof opts.sopLookup === 'function'
    ? opts.sopLookup
    : (typeof portfolioIntel?.sopLookup === 'function' ? portfolioIntel.sopLookup : null);
  const intelLookup = typeof portfolioIntel?.getHoldingIntel === 'function' ? portfolioIntel.getHoldingIntel : null;

  const summary = StockCore.getSummary(state || {});
  const overview = (state?.stock?.overview || []).filter((r) => r && r['代號'] && toNum(r['剩餘股數'], 0) > 0);
  const totalMkt = summary.totalMarketTwd > 0 ? summary.totalMarketTwd : 0;

  const items = [];
  let hhi = 0;
  let losingHeavyCount = 0;
  let sopBearishCount = 0;
  let sopBullishCount = 0;

  for (let i = 0; i < overview.length; i++) {
    const r = overview[i];
    const code = String(r['代號'] || '').trim().toUpperCase();
    const name = String(r['名稱'] || r['股票名稱'] || code).trim();
    const market = String(r['市場'] || 'TW').toUpperCase();
    const type = String(r['類型'] || '未分類');
    const mktTwd = toNum(r['市值(TWD)'], 0);
    const costTwd = toNum(r['成本(TWD)'], 0);
    const pnlTwd = toNum(r['未實現(TWD)'], mktTwd - costTwd);
    const weightPct = totalMkt > 0 ? round2((mktTwd / totalMkt) * 100) : 0;
    const roiPct = costTwd > 0 ? round2((pnlTwd / costTwd) * 100) : 0;
    const sopSignal = sopLookup ? (sopLookup(code, market) || null) : null;
    const hIntel = intelLookup ? intelLookup(code, market) : null;

    hhi += weightPct * weightPct;
    if (weightPct >= 5 && roiPct <= -15) losingHeavyCount += 1;
    if (sopSignal === 'bearish') sopBearishCount += 1;
    if (sopSignal === 'bullish') sopBullishCount += 1;

    const item = {
      code,
      name,
      market,
      type,
      weightPct,
      roiPct
    };
    if (sopSignal) item.sopSignal = sopSignal;
    if (hIntel) {
      item.entityId = hIntel.entityId;
      item.sector = hIntel.sector;
      if (hIntel.score !== null) item.goodStockScore = `${hIntel.score}/${hIntel.scoreMax}`;
      if (hIntel.marginOfSafetyPct !== null) item.marginOfSafetyPct = hIntel.marginOfSafetyPct;
      if (hIntel.dualEngine?.verdict && hIntel.dualEngine.verdict !== 'WAIT') item.dualEngine = hIntel.dualEngine.verdict;
      if (hIntel.hasRedAlert) item.redAlerts = hIntel.redAlerts.map((a) => a.reason);
    }
    if (!maskAmounts) {
      item.marketTwd = Math.round(mktTwd);
      item.pnlTwd = Math.round(pnlTwd);
    }
    items.push(item);
  }

  items.sort((a, b) => b.weightPct - a.weightPct);
  const top1WeightPct = items[0] ? items[0].weightPct : 0;
  const top3WeightPct = round2(items.slice(0, 3).reduce((s, x) => s + x.weightPct, 0));
  const top5WeightPct = round2(items.slice(0, 5).reduce((s, x) => s + x.weightPct, 0));

  const riskBreakdown = (summary.riskBreakdown || []).map((b) => {
    const out = {
      type: b.type,
      count: b.count,
      weightPct: round2((b.weight || 0) * 100),
      roiPct: round2((b.roi || 0) * 100)
    };
    if (!maskAmounts) {
      out.marketTwd = Math.round(b.marketTwd || 0);
      out.pnlTwd = Math.round(b.pnlTwd || 0);
    }
    return out;
  }).sort((a, b) => b.weightPct - a.weightPct);

  const metrics = {
    maskAmounts,
    holdingCount: summary.holdingCount,
    twWeightPct: totalMkt > 0 ? round2((summary.twMarketTwd / totalMkt) * 100) : 0,
    usWeightPct: totalMkt > 0 ? round2((summary.usMarketTwd / totalMkt) * 100) : 0,
    overallReturnPct: round2((summary.returnRate || 0) * 100),
    concentration: {
      top1WeightPct,
      top3WeightPct,
      top5WeightPct,
      hhi: Math.round(hhi)
    },
    losingHeavyCount,
    sopCrossCheck: {
      bullishCount: sopBullishCount,
      bearishCount: sopBearishCount
    },
    riskBreakdown,
    topHoldings: items.slice(0, topN)
  };

  if (portfolioIntel) {
    metrics.entityConcentration = portfolioIntel.entityConcentration;
    metrics.sectorExposure = (portfolioIntel.sectorExposure || []).map((s) => {
      const out = { sector: s.sector, weightPct: s.weightPct, count: s.count };
      if (!maskAmounts) out.marketTwd = s.marketTwd;
      return out;
    });
    metrics.redAlertCount = portfolioIntel.redAlertCount || 0;
  }

  if (!maskAmounts) {
    metrics.totalMarketTwd = summary.totalMarketTwd;
    metrics.totalCostTwd = summary.totalCostTwd;
    metrics.unrealizedTwd = summary.unrealizedTwd;
    metrics.realizedTwd = summary.realizedTwd;
  }

  return metrics;
}

/**
 * Extract privacy-safe (or full) household asset & liability metrics in a single O(N) pass.
 */
export function buildAssetHealthMetrics(state, opts = {}) {
  const maskAmounts = opts.maskAmounts !== false;
  const summary = AssetCore.getSummary(state || {});
  const gross = summary.grossAssetsWithRealEstateTwd > 0 ? summary.grossAssetsWithRealEstateTwd : 0;
  const finTotal = summary.totalFinancialAssetsTwd > 0 ? summary.totalFinancialAssetsTwd : 0;

  // Reuse AssetCore.getEmergencyFundMetrics (100% consistent with AssetTrackerUI KPI card)
  let efCfg = opts.efConfig || null;
  if (!efCfg) {
    efCfg = { mode: 'fixed', manualMonthly: 60000 };
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = JSON.parse(localStorage.getItem('nic_asset_ef_cfg_v1') || 'null');
        if (saved && ['fixed', 'expense', 'manual'].includes(saved.mode)) efCfg.mode = saved.mode;
        if (saved && Number(saved.manualMonthly) > 0) efCfg.manualMonthly = Number(saved.manualMonthly);
      }
    } catch (_) {}
  }
  const ef = typeof AssetCore.getEmergencyFundMetrics === 'function'
    ? AssetCore.getEmergencyFundMetrics(state || {}, efCfg)
    : null;
  const emergencyFundMonths = (ef && Number.isFinite(Number(ef.months)) && Number(ef.months) > 0)
    ? round1(ef.months)
    : null;

  const pctOf = (val, base) => (base > 0 ? round2((val / base) * 100) : 0);

  const metrics = {
    maskAmounts,
    accountCount: summary.accountCount,
    debtCount: summary.debtCount,
    goalProgressPct: round2((summary.goalProgress || 0) * 100),
    allocationOfGrossPct: {
      liquidSavingsPct: pctOf(summary.liquidSavingsTwd, gross),
      protectionPct: pctOf(summary.protectionTwd, gross),
      twStockPct: pctOf(summary.twStockTwd, gross),
      usStockPct: pctOf(summary.usStockTwd, gross),
      totalStockPct: pctOf(summary.twStockTwd + summary.usStockTwd, gross),
      realEstatePct: pctOf(summary.realEstateBaseTwd, gross)
    },
    allocationOfFinancialPct: {
      liquidSavingsPct: pctOf(summary.liquidSavingsTwd, finTotal),
      protectionPct: pctOf(summary.protectionTwd, finTotal),
      twStockPct: pctOf(summary.twStockTwd, finTotal),
      usStockPct: pctOf(summary.usStockTwd, finTotal)
    },
    debtToGrossAssetPct: pctOf(summary.totalDebtTwd, gross),
    debtToFinancialAssetPct: pctOf(summary.totalDebtTwd, finTotal),
    emergencyFundMonths,
    emergencyFundMode: ef?.mode || efCfg.mode
  };

  if (!maskAmounts) {
    metrics.netWorthTwd = summary.netWorthTwd;
    metrics.grossAssetsTwd = summary.grossAssetsWithRealEstateTwd;
    metrics.totalFinancialAssetsTwd = summary.totalFinancialAssetsTwd;
    metrics.liquidSavingsTwd = summary.liquidSavingsTwd;
    metrics.protectionTwd = summary.protectionTwd;
    metrics.totalDebtTwd = summary.totalDebtTwd;
    metrics.monthlyDebtPaymentTwd = summary.monthlyDebtPaymentTwd;
    if (ef?.monthlyBaseline > 0) metrics.emergencyFundMonthlyBaselineTwd = Math.round(ef.monthlyBaseline);
  }

  return metrics;
}

/**
 * Generate a structured AI prompt for stock / asset / cfo diagnosis + tool optimization ideas.
 */
export function buildAiAdvisorPrompt(state, opts = {}) {
  const scope = ADVISOR_SCOPES[opts.scope] ? opts.scope : 'stock';
  const maskAmounts = opts.maskAmounts !== false;
  const dateStr = (opts.now ? new Date(opts.now) : new Date()).toISOString().slice(0, 10);

  const includeStock = scope === 'stock' || scope === 'cfo';
  const includeAsset = scope === 'asset' || scope === 'cfo';
  const includeGoodstock = scope === 'goodstock';
  const includeRadar = scope === 'radar';

  const stockMetrics = includeStock
    ? buildStockPortfolioMetrics(state, { maskAmounts, sopLookup: opts.sopLookup, portfolioIntel: opts.portfolioIntel })
    : null;
  const assetMetrics = includeAsset ? buildAssetHealthMetrics(state, { maskAmounts, efConfig: opts.efConfig }) : null;
  const goodstockMetrics = includeGoodstock ? (opts.goodstockMetrics || { note: '尚未提供好股價統計摘要' }) : null;
  const radarMetrics = includeRadar ? (opts.radarMetrics || { note: '尚未提供減碼雷達統計摘要' }) : null;

  const roleDesc = scope === 'stock'
    ? '投資組合風控與持股健檢顧問'
    : scope === 'asset'
      ? '家庭財務規劃與資產配置顧問'
      : scope === 'goodstock'
        ? '量化選股系統架構師與好股價 SOP 審計顧問'
        : scope === 'radar'
          ? '台股大盤擇時風控與量化參數校準顧問'
          : '家庭財務長 (Household CFO) 與跨資產風控顧問';

  const sections = [
    `你是一位專業、客觀且注重風險控管的「${roleDesc}」，同時熟悉個人理財工具產品設計。請根據以下數據進行深度診斷（評估日：${dateStr}）。`,
    (includeStock || includeAsset)
      ? (maskAmounts
        ? '【隱私模式】已啟用隱私脫敏，僅提供比例、集中度、報酬率與倍數指標（不含真實金額與帳號名），請直接基於結構指標分析。'
        : '【完整金額模式】以下包含台幣估算金額，請協助做具體的水位與緩衝評估。')
      : '【系統量化診斷模式】以下為系統公開市場統計、回測 KPI 與策略參數（不含個人真實資產金額）。',
    ''
  ];

  if (stockMetrics) {
    sections.push('【股票庫存結構摘要】');
    sections.push(JSON.stringify(stockMetrics, null, 2));
    sections.push('');
  }

  if (assetMetrics) {
    sections.push('【家庭資產與負債結構摘要】');
    sections.push(JSON.stringify(assetMetrics, null, 2));
    sections.push('');
  }

  if (goodstockMetrics) {
    sections.push('【好股價選股引擎與雙引擎統計摘要】');
    sections.push(JSON.stringify(goodstockMetrics, null, 2));
    sections.push('');
  }

  if (radarMetrics) {
    sections.push('【減碼雷達大盤風險溫度計、回測 KPI 與現行參數】');
    sections.push(JSON.stringify(radarMetrics, null, 2));
    sections.push('');
    sections.push('【可校準參數安全邊界（若要建議調整參數，請嚴格落於此範圍內）】');
    sections.push(JSON.stringify({ numericBounds: RADAR_PARAM_BOUNDS, booleanSwitches: Array.from(RADAR_BOOL_PARAM_KEYS) }, null, 2));
    sections.push('');
  }

  const historyDigest = buildCompactHistoryDigest(scope, { history: opts.history, maxItems: 3 });
  const activeCalibrations = opts.activeCalibrations || null;
  if (historyDigest.length > 0 || activeCalibrations) {
    sections.push('【歷史 AI 健檢與現行校準紀錄（請追蹤 Before vs After 成效，並避免重複提已建議過之項目）】');
    sections.push(JSON.stringify({
      ...(activeCalibrations ? { activeCalibrations } : {}),
      ...(historyDigest.length > 0 ? { recentReports: historyDigest } : {})
    }, null, 2));
    sections.push('');
  }

  sections.push('【目前個人理財工具 (NIC_Toolkit) 現有功能】');
  sections.push(...TOOLKIT_CAPABILITIES_SUMMARY);
  sections.push('');
  sections.push('【輸出要求】');
  sections.push('1. 請針對目前數據給出具體、可執行的風險點與調整建議（避免空泛套話）；若有歷史校準紀錄，請優先評估上次調參或 P0 行動後的實際改善成效。');
  sections.push('2. 請額外以產品顧問視角，在 `toolSuggestions` 提出 2~3 個最適合的工具優化建議（避開歷史紀錄中已提過的重複項目）。');
  if (includeRadar) {
    sections.push('3. 若你認為目前減碼雷達參數有優化空間（例如降低誤報、提高崩盤捕捉率或改善報酬回撤比），請在 JSON 中附上 `suggestedParams`（僅列要微調的欄位）與 `paramRationale`（一句話說明調參理由），系統會提供一鍵套用預覽。');
  }
  sections.push(`${includeRadar ? '4' : '3'}. 請嚴格輸出以下 JSON 格式（可放在 \`\`\`json 程式碼區塊內），以利工具自動渲染報告：`);
  sections.push('');
  sections.push('```json');
  const defaultArea = scope === 'asset'
    ? 'asset-tracker'
    : scope === 'goodstock'
      ? 'goodstock'
      : scope === 'radar'
        ? 'twse-radar'
        : 'stock-tracker';
  const sampleSchema = {
    scope,
    healthScore: 78,
    summary: '一句話總結目前結構亮點與最核心的改善方向',
    strengths: ['優勢 1', '優勢 2'],
    risks: [
      { level: 'high', title: '風險標題', detail: '具體數據依據與潛在衝擊' }
    ],
    actions: [
      { priority: 'P0', action: '具體行動步驟', reason: '為什麼優先做這件事' }
    ],
    toolSuggestions: [
      { area: defaultArea, title: '建議新增功能或欄位', impact: 'high', effort: 'low', detail: '能解決這次診斷中發現的什麼資料缺口或盲點' }
    ]
  };
  if (includeRadar) {
    sampleSchema.paramRationale = '例如：略微提高 confirmDays 與 volQ 以過濾盤整雜訊並維持崩盤捕捉率';
    sampleSchema.suggestedParams = { confirmDays: 2, volQ: 82, yellowScore: 72 };
  }
  sections.push(JSON.stringify(sampleSchema, null, 2));
  sections.push('```');

  return {
    scope,
    maskAmounts,
    stockMetrics,
    assetMetrics,
    goodstockMetrics,
    radarMetrics,
    prompt: sections.join('\n')
  };
}

/**
 * Balanced-brace JSON extractor (handles fenced markdown or prose wrapping).
 */
function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence && fence[1]) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) {}

  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Parse and normalize AI diagnosis JSON into a clean report object.
 */
export function parseAiAdvisorResponse(rawText, expectedScope = null) {
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return { ok: false, error: '無法從內容中解析有效的 JSON 物件，請確認包含完整 `{ ... }`。' };
  }

  const rawScope = String(obj.scope || expectedScope || 'stock').toLowerCase();
  const scope = ADVISOR_SCOPES[rawScope] ? rawScope : (ADVISOR_SCOPES[expectedScope] ? expectedScope : 'stock');
  if (expectedScope && ADVISOR_SCOPES[expectedScope] && obj.scope && String(obj.scope).toLowerCase() !== expectedScope) {
    return {
      ok: false,
      error: `視角不符：AI 回覆標記為 "${obj.scope}"，但目前選擇的是 "${expectedScope}"（請切換視角或重新貼上）。`
    };
  }

  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
  const strengths = Array.isArray(obj.strengths) ? obj.strengths.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const risks = Array.isArray(obj.risks)
    ? obj.risks.filter((r) => r && typeof r === 'object').map((r) => ({
      level: ['high', 'medium', 'low'].includes(String(r.level || '').toLowerCase()) ? String(r.level).toLowerCase() : 'medium',
      title: String(r.title || '風險提示').trim(),
      detail: String(r.detail || '').trim()
    }))
    : [];
  const actions = Array.isArray(obj.actions)
    ? obj.actions.filter((a) => a && typeof a === 'object').map((a) => ({
      priority: ['P0', 'P1', 'P2'].includes(String(a.priority || '').toUpperCase()) ? String(a.priority).toUpperCase() : 'P1',
      action: String(a.action || '').trim(),
      reason: String(a.reason || '').trim()
    })).filter((a) => a.action)
    : [];
  const toolSuggestions = Array.isArray(obj.toolSuggestions)
    ? obj.toolSuggestions.filter((t) => t && typeof t === 'object').map((t) => ({
      area: String(t.area || scope).trim(),
      title: String(t.title || '').trim(),
      impact: ['high', 'medium', 'low'].includes(String(t.impact || '').toLowerCase()) ? String(t.impact).toLowerCase() : 'medium',
      effort: ['low', 'medium', 'high'].includes(String(t.effort || '').toLowerCase()) ? String(t.effort).toLowerCase() : 'medium',
      detail: String(t.detail || '').trim()
    })).filter((t) => t.title)
    : [];

  if (!summary && risks.length === 0 && actions.length === 0 && toolSuggestions.length === 0) {
    return { ok: false, error: 'JSON 缺少有效的診斷欄位（summary / risks / actions / toolSuggestions）。' };
  }

  const rawScore = Number(obj.healthScore);
  const healthScore = Number.isFinite(rawScore) ? Math.round(clamp(rawScore, 0, 100)) : null;
  const suggestedParams = scope === 'radar' ? sanitizeRadarSuggestedParams(obj.suggestedParams) : null;
  const paramRationale = typeof obj.paramRationale === 'string' ? obj.paramRationale.trim() : '';

  return {
    ok: true,
    report: {
      id: `adv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      scope,
      createdAt: new Date().toISOString(),
      healthScore,
      summary,
      strengths,
      risks,
      actions,
      toolSuggestions,
      ...(suggestedParams ? { suggestedParams, paramRationale } : {})
    }
  };
}

function readHistoryStore() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeHistoryStore(map) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
  } catch (_) {}
}

export function getAdvisorHistory(scope = 'stock') {
  const map = readHistoryStore();
  return Array.isArray(map[scope]) ? map[scope] : [];
}

/**
 * Build a compact digest (max 3 recent entries) of past AI advisor/calibration reports
 * so subsequent AI prompts have episodic memory without bloating token usage.
 */
export function buildCompactHistoryDigest(scope = 'stock', opts = {}) {
  const maxItems = Number.isFinite(Number(opts.maxItems)) ? Math.max(1, Number(opts.maxItems)) : 3;
  const rawList = Array.isArray(opts.history) ? opts.history : getAdvisorHistory(scope);
  return rawList.slice(0, maxItems).map((r) => {
    const out = {
      date: String(r?.createdAt || '').slice(0, 10) || null,
      healthScore: r?.healthScore ?? null,
      summary: String(r?.summary || '').slice(0, 110)
    };
    const topRisks = Array.isArray(r?.risks) ? r.risks.slice(0, 2).map((x) => x.title).filter(Boolean) : [];
    if (topRisks.length) out.topRisks = topRisks;
    const p0 = Array.isArray(r?.actions) ? r.actions.filter((a) => a.priority === 'P0').slice(0, 2).map((a) => a.action) : [];
    if (p0.length) out.p0Actions = p0;
    const pastSug = Array.isArray(r?.toolSuggestions) ? r.toolSuggestions.slice(0, 3).map((t) => t.title).filter(Boolean) : [];
    if (pastSug.length) out.pastToolSuggestions = pastSug;
    if (r?.suggestedParams && Object.keys(r.suggestedParams).length > 0) {
      out.suggestedParams = r.suggestedParams;
      if (r.paramRationale) out.paramRationale = String(r.paramRationale).slice(0, 100);
    }
    return out;
  });
}

export function saveAdvisorReport(report) {
  if (!report || !report.scope) return [];
  const map = readHistoryStore();
  const prev = Array.isArray(map[report.scope]) ? map[report.scope] : [];
  const next = [report, ...prev.filter((r) => r.id !== report.id)].slice(0, MAX_HISTORY_PER_SCOPE);
  map[report.scope] = next;
  writeHistoryStore(map);
  return next;
}

export function deleteAdvisorReport(scope, id) {
  const map = readHistoryStore();
  const prev = Array.isArray(map[scope]) ? map[scope] : [];
  map[scope] = prev.filter((r) => r.id !== id);
  writeHistoryStore(map);
  return map[scope];
}

/**
 * Shared UI Renderer for the AI Advisor & Tool Optimization Panel.
 * Can be embedded in StockTrackerUI or AssetTrackerUI.
 */
export function renderAiAdvisorPanel(uiState, defaultScope = 'stock', opts = {}) {
  const scope = ADVISOR_SCOPES[uiState?.scope] ? uiState.scope : defaultScope;
  const isToolScope = scope === 'goodstock' || scope === 'radar';
  const isOpen = Boolean(uiState?.open);
  const maskAmounts = uiState?.maskAmounts !== false;
  const draft = String(uiState?.draft || '');
  const error = String(uiState?.error || '');
  const history = getAdvisorHistory(scope);
  const activeReport = uiState?.activeReport || history[0] || null;

  const altScope = defaultScope === 'stock' ? 'stock' : 'asset';
  const curRadarParams = opts.currentRadarParams || null;
  const scoreColor = !activeReport || activeReport.healthScore === null
    ? 'var(--text-main)'
    : activeReport.healthScore >= 80
      ? 'var(--accent-emerald, #10b981)'
      : activeReport.healthScore >= 60
        ? 'var(--accent-amber, #f59e0b)'
        : 'var(--accent-rose, #f43f5e)';

  const riskBadge = (lvl) => (lvl === 'high' ? 'pill-rose' : lvl === 'low' ? 'pill-emerald' : 'pill-amber');
  const riskLabel = (lvl) => (lvl === 'high' ? '🔴 高風險' : lvl === 'low' ? '🟢 低風險' : '🟡 中風險');

  return `
    <div class="card" style="margin-bottom:14px; border:1px solid ${activeReport ? 'rgba(59,130,246,0.35)' : 'var(--border-color)'};">
      <div class="card-header" style="flex-wrap:wrap; gap:8px;">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <div class="card-title">🤖 AI 評估分析與工具優化顧問</div>
          ${isToolScope ? `
            <span class="pill pill-blue" style="font-size:11px;">${ADVISOR_SCOPES[scope].label}</span>
          ` : `
            <span class="pill ${maskAmounts ? 'pill-emerald' : 'pill-amber'}" style="font-size:11px;">
              ${maskAmounts ? '🔒 隱私脫敏（僅比例）' : '🔓 完整金額模式'}
            </span>
          `}
          ${activeReport?.healthScore != null ? `<span class="pill" style="font-size:11px;">最新健檢 ${activeReport.healthScore} 分</span>` : ''}
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
          ${isToolScope ? '' : `
            <button type="button" class="btn ${scope === altScope ? 'btn-primary' : 'btn-ghost'} btn-sm" data-ai-adv-scope="${altScope}">${ADVISOR_SCOPES[altScope].label}</button>
            <button type="button" class="btn ${scope === 'cfo' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-ai-adv-scope="cfo">${ADVISOR_SCOPES.cfo.label}</button>
          `}
          <button type="button" class="btn btn-primary btn-sm" data-ai-adv-copy="1">📋 複製診斷 Prompt</button>
          <button type="button" class="btn btn-ghost btn-sm" data-ai-adv-toggle="1">${isOpen ? '▲ 收合' : '▼ 展開貼上報告 / 歷史'}</button>
        </div>
      </div>

      ${isOpen ? `
        <div style="padding-top:10px; border-top:1px dashed var(--border-color); display:flex; flex-direction:column; gap:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            ${isToolScope ? `
              <span class="text-muted" style="font-size:12px;">📊 公開市場與系統量化診斷模式（不含個人資產金額）；貼上 AI 回覆的 JSON 即可生成報告${scope === 'radar' ? '與一鍵套用 AI 參數' : ''}。</span>
            ` : `
              <label style="display:inline-flex; align-items:center; gap:6px; font-size:12px; cursor:pointer;">
                <input type="checkbox" data-ai-adv-mask="1" ${maskAmounts ? 'checked' : ''} />
                <span>🔒 啟用隱私脫敏模式（推薦：複製 Prompt 時自動隱藏真實金額與帳號名，僅傳送比例與風險指標）</span>
              </label>
            `}
            ${history.length > 0 ? `<span class="text-muted" style="font-size:11.5px;">已保存 ${history.length} 筆 ${ADVISOR_SCOPES[scope].short} 健檢紀錄</span>` : ''}
          </div>

          <div>
            <textarea data-ai-adv-input="1" rows="4" placeholder='貼上 AI 回覆的完整文字或 JSON（含 healthScore、risks、actions 與 toolSuggestions）...' style="width:100%; font-family:var(--font-mono, monospace); font-size:12px; padding:8px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-subtle); color:var(--text-main); resize:vertical;">${escHtml(draft)}</textarea>
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:6px;">
              <button type="button" class="btn btn-primary btn-sm" data-ai-adv-parse="1">✨ 解析並保存報告</button>
              ${activeReport ? `<button type="button" class="btn btn-ghost btn-sm" data-ai-adv-delete="${escHtml(activeReport.id)}">🗑️ 刪除此筆紀錄</button>` : ''}
            </div>
            ${error ? `<div style="margin-top:6px; padding:8px 10px; border-radius:6px; background:rgba(244,63,94,0.12); color:var(--accent-rose, #f43f5e); font-size:12px;">⚠️ ${escHtml(error)}</div>` : ''}
          </div>

          ${activeReport ? `
            <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color); display:flex; flex-direction:column; gap:10px;">
              <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:8px;">
                <div style="display:flex; align-items:baseline; gap:10px; flex-wrap:wrap;">
                  <span class="font-mono" style="font-size:24px; font-weight:800; color:${scoreColor};">${activeReport.healthScore !== null ? `${activeReport.healthScore} 分` : '—'}</span>
                  <strong style="font-size:13px;">${escHtml(activeReport.summary || 'AI 診斷報告')}</strong>
                </div>
                <span class="text-muted font-mono" style="font-size:11px;">${escHtml(String(activeReport.createdAt || '').slice(0, 10))}</span>
              </div>

              ${activeReport.strengths?.length ? `
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  ${activeReport.strengths.map((s) => `<span class="pill pill-emerald" style="font-size:11.5px;">✓ ${escHtml(s)}</span>`).join('')}
                </div>
              ` : ''}

              ${scope === 'radar' && activeReport.suggestedParams && Object.keys(activeReport.suggestedParams).length > 0 ? `
                <div style="padding:10px 12px; border-radius:8px; border:1px solid rgba(59,130,246,0.35); background:rgba(59,130,246,0.06);">
                  <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
                    <strong style="font-size:12.5px;">✨ AI 建議減碼雷達參數校準</strong>
                    <div style="display:flex; gap:6px; flex-wrap:wrap;">
                      <button type="button" class="btn btn-primary btn-sm" data-ai-radar-apply="1">✅ 一鍵套用 AI 參數並重跑回測</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-ai-radar-reset="1">↩️ 還原預設參數</button>
                    </div>
                  </div>
                  ${activeReport.paramRationale ? `<div class="text-muted" style="font-size:12px; margin-bottom:6px;">${escHtml(activeReport.paramRationale)}</div>` : ''}
                  <div style="display:flex; flex-wrap:wrap; gap:6px;">
                    ${Object.entries(activeReport.suggestedParams).map(([k, v]) => {
                      const curVal = curRadarParams && k in curRadarParams ? curRadarParams[k] : null;
                      const changed = curVal !== null && curVal !== v;
                      return `<span class="pill ${changed ? 'pill-amber' : 'pill-blue'} font-mono" style="font-size:11px;">${escHtml(k)}: ${curVal !== null ? `${escHtml(curVal)} → ` : ''}<strong>${escHtml(v)}</strong></span>`;
                    }).join('')}
                  </div>
                </div>
              ` : ''}

              ${activeReport.risks?.length ? `
                <div>
                  <div style="font-size:12px; font-weight:700; margin-bottom:4px;">⚠️ 風險警示</div>
                  <div style="display:flex; flex-direction:column; gap:4px;">
                    ${activeReport.risks.map((r) => `
                      <div style="font-size:12px; padding:6px 8px; border-radius:6px; background:var(--bg-card); border:1px solid var(--border-color);">
                        <span class="pill ${riskBadge(r.level)}" style="font-size:10.5px; margin-right:6px;">${riskLabel(r.level)}</span>
                        <strong>${escHtml(r.title)}</strong>${r.detail ? ` — <span class="text-muted">${escHtml(r.detail)}</span>` : ''}
                      </div>
                    `).join('')}
                  </div>
                </div>
              ` : ''}

              ${activeReport.actions?.length ? `
                <div>
                  <div style="font-size:12px; font-weight:700; margin-bottom:4px;">🎯 優先行動建議</div>
                  <div style="display:flex; flex-direction:column; gap:4px;">
                    ${activeReport.actions.map((a) => `
                      <div style="font-size:12px; padding:6px 8px; border-radius:6px; background:var(--bg-card); border:1px solid var(--border-color);">
                        <span class="pill ${a.priority === 'P0' ? 'pill-rose' : a.priority === 'P1' ? 'pill-amber' : ''}" style="font-size:10.5px; margin-right:6px;">${escHtml(a.priority)}</span>
                        <strong>${escHtml(a.action)}</strong>${a.reason ? ` — <span class="text-muted">${escHtml(a.reason)}</span>` : ''}
                      </div>
                    `).join('')}
                  </div>
                </div>
              ` : ''}

              ${activeReport.toolSuggestions?.length ? `
                <div>
                  <div style="font-size:12px; font-weight:700; margin-bottom:4px;">🛠️ AI 工具優化建議（NIC_Toolkit 演進靈感）</div>
                  <div style="display:flex; flex-direction:column; gap:4px;">
                    ${activeReport.toolSuggestions.map((t) => `
                      <div style="font-size:12px; padding:6px 8px; border-radius:6px; background:rgba(59,130,246,0.06); border:1px solid rgba(59,130,246,0.22);">
                        <span class="pill" style="font-size:10.5px; margin-right:4px;">${escHtml(t.area)}</span>
                        <span class="pill ${t.impact === 'high' ? 'pill-emerald' : ''}" style="font-size:10.5px; margin-right:6px;">價值:${escHtml(t.impact)} / 成本:${escHtml(t.effort)}</span>
                        <strong>${escHtml(t.title)}</strong>${t.detail ? ` — <span class="text-muted">${escHtml(t.detail)}</span>` : ''}
                      </div>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
            </div>
          ` : '<div class="text-muted" style="font-size:12px;">尚無診斷報告。點擊上方「複製診斷 Prompt」貼給 Gemini / AI，再將回覆 JSON 貼回即可生成結構化報告與工具優化建議。</div>'}
        </div>
      ` : ''}
    </div>
  `;
}

/**
 * Bind interactive events for the shared AI Advisor panel.
 */
export function bindAiAdvisorPanel(container, uiState, {
  state,
  defaultScope = 'stock',
  sopLookup = null,
  portfolioIntel = null,
  getPortfolioIntel = null,
  getGoodstockMetrics = null,
  getRadarMetrics = null,
  getActiveCalibrations = null,
  efConfig = null,
  rerender,
  showToast
}) {
  if (!container || !uiState) return;
  const getScope = () => (ADVISOR_SCOPES[uiState.scope] ? uiState.scope : defaultScope);

  container.querySelectorAll('[data-ai-adv-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-ai-adv-scope');
      if (ADVISOR_SCOPES[next]) {
        uiState.scope = next;
        uiState.activeReport = null;
        uiState.error = '';
        rerender();
      }
    });
  });

  const toggleBtn = container.querySelector('[data-ai-adv-toggle]');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      uiState.open = !uiState.open;
      rerender();
    });
  }

  const maskCb = container.querySelector('[data-ai-adv-mask]');
  if (maskCb) {
    maskCb.addEventListener('change', () => {
      uiState.maskAmounts = Boolean(maskCb.checked);
      rerender();
    });
  }

  const copyBtn = container.querySelector('[data-ai-adv-copy]');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const scope = getScope();
      const resolvedIntel = typeof getPortfolioIntel === 'function' ? getPortfolioIntel() : portfolioIntel;
      const goodstockMetrics = typeof getGoodstockMetrics === 'function' ? getGoodstockMetrics() : null;
      const radarMetrics = typeof getRadarMetrics === 'function' ? getRadarMetrics() : null;
      const activeCalibrations = typeof getActiveCalibrations === 'function' ? getActiveCalibrations() : null;
      const { prompt } = buildAiAdvisorPrompt(state, {
        scope,
        maskAmounts: uiState.maskAmounts !== false,
        sopLookup: sopLookup || resolvedIntel?.sopLookup || null,
        portfolioIntel: resolvedIntel,
        goodstockMetrics,
        radarMetrics,
        activeCalibrations,
        efConfig
      });
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(prompt);
          if (showToast) showToast(`✅ 已複製「${ADVISOR_SCOPES[scope].short}」診斷 Prompt（${uiState.maskAmounts !== false ? '已脫敏' : '含金額'}）！`);
        } else if (showToast) {
          showToast('⚠️ 瀏覽器不支援自動複製，請改用 HTTPS 環境');
        }
      } catch (err) {
        if (showToast) showToast(`⚠️ 複製失敗：${err.message || err}`, 'error');
      }
    });
  }

  const inputEl = container.querySelector('[data-ai-adv-input]');
  if (inputEl) {
    inputEl.addEventListener('input', () => {
      uiState.draft = inputEl.value;
    });
  }

  const parseBtn = container.querySelector('[data-ai-adv-parse]');
  if (parseBtn) {
    parseBtn.addEventListener('click', () => {
      const scope = getScope();
      const raw = inputEl ? inputEl.value : (uiState.draft || '');
      uiState.draft = raw;
      const parsed = parseAiAdvisorResponse(raw, scope);
      if (!parsed.ok) {
        uiState.error = parsed.error;
        rerender();
        return;
      }
      uiState.error = '';
      saveAdvisorReport(parsed.report);
      uiState.activeReport = parsed.report;
      uiState.draft = '';
      if (showToast) showToast(`✨ 已解析並保存「${ADVISOR_SCOPES[scope].short}」AI 健檢報告！`);
      rerender();
    });
  }

  const delBtn = container.querySelector('[data-ai-adv-delete]');
  if (delBtn) {
    delBtn.addEventListener('click', () => {
      const scope = getScope();
      const id = delBtn.getAttribute('data-ai-adv-delete');
      if (id) deleteAdvisorReport(scope, id);
      uiState.activeReport = null;
      if (showToast) showToast('🗑️ 已刪除此筆 AI 健檢紀錄');
      rerender();
    });
  }
}
