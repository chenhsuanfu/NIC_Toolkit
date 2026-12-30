/**
 * GoodStock US SOP Core Engine v3 (Completely isolated from Taiwan stock data)
 * - Reads tools/goodstock/us-universe-index.json (S&P 500 + Nasdaq 100)
 * - No hardcoded seed/hot-stock fallback: missing index renders empty state cleanly
 * - Step 0: US Market Regime (SPY, QQQ, VIX, US10Y)
 * - Step 1: Health Color Landmine Gatekeeper (exclude RED light + small cap < $2B)
 * - Step 2: 5-Dimension Annual Financial Health (0-35 pts) & YoY Change
 *           Styles: compounder (複利長牛) / improving (體質轉強拐點) / growth (暴風成長 SEPA/40法則)
 * - Step 3: Morningstar-Style 3-Stage DCF Fair Value & Margin of Safety (0-25 pts, 1-5 Stars)
 * - Step 4: Trend (200MA/50MA) & Relative Strength (0-25 pts) + Entry Guardrails (0-15 pts: 50MA + 7D Earnings + 1★ Overvaluation Gate)
 */

import { agentBridge } from '../../core/agent-bridge.js';
import {
  evaluateTimeMachine,
  evaluateSopAccuracy,
  evaluateMarketSopAccuracy,
  compareSopParams,
  getSopCalibrationSchema,
  normalizeSopParams,
  buildSopCalibrationPrompt,
  parseAiSopCalibrationResponse,
  previewSopFilteredStocks
} from './time-machine.js';
import {
  DUAL_ENGINE_META,
  evaluateDualEngine,
  summarizeDualEngineUniverse,
  buildDualEngineAiPrompt
} from './dual-engine.js';

const US_SOP_CALIBRATION_STORAGE_KEY = 'nic_goodstock_us_sop_calibration_v1';

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const daysBetweenIso = (fromIso, toIso) => {
  if (!fromIso || !toIso) return null;
  const a = Date.parse(`${String(fromIso).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toIso).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
};

export const HEALTH_META = {
  GREEN: { key: 'GREEN', label: '🟢 青燈', short: '青', tone: 'emerald', desc: '負債輕、付息輕鬆、自由現金流為正且短期償債力夠' },
  YELLOW: { key: 'YELLOW', label: '🟡 黃燈', short: '黃', tone: 'amber', desc: '未踩紅線但部分財務體質指標仍有改善空間' },
  RED: { key: 'RED', label: '🔴 紅燈', short: '紅', tone: 'rose', desc: '踩到財務紅線（負債過重、付息吃力或連兩年 FCF 為負）' },
  GRAY: { key: 'GRAY', label: '⚪ 灰燈', short: '灰', tone: 'muted', desc: '年報資料不足，無法判定財務健康色' }
};

export const MOAT_META = {
  WIDE: { key: 'WIDE', label: '🏰 寬護城河', short: '寬', fadeYears: 12, baseWaccPct: 8.0, desc: '高 ROIC + 青燈體質，競爭優勢可維持 12 年衰退期 (WACC 8.0%)' },
  NARROW: { key: 'NARROW', label: '🛡️ 窄護城河', short: '窄', fadeYears: 7, baseWaccPct: 9.0, desc: '穩健獲利與資本回報，具備 7 年競爭優勢衰退期 (WACC 9.0%)' },
  NONE: { key: 'NONE', label: '🧱 無護城河', short: '無', fadeYears: 3, baseWaccPct: 10.5, desc: '競爭門檻較低或體質偏弱，僅給予 3 年衰退過渡期 (WACC 10.5%)' }
};

export const STAR_META = {
  5: { stars: 5, label: '★★★★★', short: '5★ 大幅低估', tone: 'emerald', score: 25, desc: '折價 ≥ 20%（P/FV ≤ 0.80），安全邊際極佳' },
  4: { stars: 4, label: '★★★★☆', short: '4★ 低估具邊際', tone: 'emerald', score: 20, desc: '折價 5% ~ 20%（P/FV 0.80~0.95），具進場安全邊際' },
  3: { stars: 3, label: '★★★☆☆', short: '3★ 合理價', tone: 'blue', score: 13, desc: '合理區間（P/FV 0.95~1.15），視趨勢與成長性佈局' },
  2: { stars: 2, label: '★★☆☆☆', short: '2★ 估值偏貴', tone: 'amber', score: 6, desc: '溢價 15% ~ 35%（P/FV 1.15~1.35），安全邊際偏薄' },
  1: { stars: 1, label: '★☆☆☆☆', short: '1★ 嚴重高估', tone: 'rose', score: 0, desc: '溢價 > 35%（P/FV > 1.35），追高套牢風險高' }
};

function isFinancialStock(stock) {
  const sec = String(stock?.sector || '');
  const ind = String(stock?.industry || '');
  return /financial/i.test(sec) || /bank|insurance|capital markets|credit services|asset management/i.test(ind);
}

/**
 * Auto-infer Economic Moat (WIDE / NARROW / NONE) from ROIC/ROE, operating margin, and 5-dim finHealth.
 */
export function inferEconomicMoat(stock, fh = null) {
  const health = fh || (stock?.finHealth && stock.finHealth.dims ? stock.finHealth : buildFallbackFinHealth(stock || {}));
  const roic = toNum(health.roicPct);
  const roe = toNum(stock?.roePct);
  const opM = toNum(stock?.operatingMarginPct);
  const avgScore = toNum(health.avgScore);
  const healthColor = HEALTH_META[health.healthColor] ? health.healthColor : 'GRAY';

  const highReturn = (roic !== null && roic >= 18) || (roic === null && roe !== null && roe >= 25);
  const decentReturn = (roic !== null && roic >= 10) || (roic === null && roe !== null && roe >= 14);

  if (highReturn && healthColor === 'GREEN' && ((avgScore !== null && avgScore >= 3.5) || (opM !== null && opM >= 20))) {
    return MOAT_META.WIDE;
  }
  if (decentReturn && healthColor !== 'RED' && ((avgScore !== null && avgScore >= 2.6) || (opM !== null && opM >= 10))) {
    return MOAT_META.NARROW;
  }
  return MOAT_META.NONE;
}

/**
 * Morningstar-Style 3-Stage DCF Fair Value Engine (Pure function, zero DOM dependency)
 * - Stage 1 (Years 1-5): Conservative blended growth rate (capped at 25%)
 * - Stage 2 (Fade period): Linear fade from g1 to terminal growth (length determined by Economic Moat)
 * - Stage 3 (Perpetuity): Terminal Value at 2.5% perpetual growth discounted by WACC/Ke
 * - Graceful degradation: Financials or FCF <= 0 return applicable: false (PE/PEG fallback)
 */
export function estimateMorningstarFairValue(stock, overrides = {}) {
  const fh = stock?.finHealth && stock.finHealth.dims ? stock.finHealth : buildFallbackFinHealth(stock || {});
  const inferredMoat = inferEconomicMoat(stock, fh);
  const moatKey = MOAT_META[String(overrides.moat || '').toUpperCase()]
    ? String(overrides.moat).toUpperCase()
    : inferredMoat.key;
  const moat = MOAT_META[moatKey];

  const price = toNum(stock?.price);
  const mcapB = toNum(stock?.marketCapB);
  const fcfB = toNum(stock?.freeCashflowB);
  const fcfMarginPct = toNum(stock?.fcfMarginPct);
  const fwdPe = toNum(stock?.forwardPe);
  const trailingPe = toNum(stock?.trailingPe);
  const roePct = toNum(stock?.roePct);
  const d2e = toNum(stock?.debtToEquity);

  // Leverage risk premium (+0.5% if D/E > 1.5, +1.0% if D/E > 2.5)
  const leverageAdj = (d2e !== null && d2e > 2.5) ? 1.0 : (d2e !== null && d2e > 1.5 ? 0.5 : 0);
  const defaultWaccPct = Math.round((moat.baseWaccPct + leverageAdj) * 10) / 10;
  const waccPct = clamp(toNum(overrides.discountRatePct) ?? defaultWaccPct, 5.5, 16.0);
  const terminalGrowthPct = clamp(toNum(overrides.terminalGrowthPct) ?? 2.5, 0.5, 4.0);
  const stage1Years = 5;
  const fadeYears = Math.round(clamp(toNum(overrides.fadeYears) ?? moat.fadeYears, 0, 15));

  // Derive conservative Stage 1 growth rate from multi-year annual history + TTM revenue growth + buybacks
  const revG = toNum(stock?.revenueGrowthPct);
  const histRevs = Array.isArray(fh.yearlyHistory)
    ? fh.yearlyHistory.map((y) => toNum(y?.revYoYPct)).filter((v) => v !== null)
    : [];
  const histAvgRev = histRevs.length ? (histRevs.reduce((a, b) => a + b, 0) / histRevs.length) : null;
  let blendedRevG = null;
  if (histAvgRev !== null && revG !== null) {
    blendedRevG = histAvgRev * 0.6 + revG * 0.4;
  } else if (histAvgRev !== null) {
    blendedRevG = histAvgRev;
  } else if (revG !== null) {
    blendedRevG = revG;
  } else {
    blendedRevG = 5.0;
  }
  const sharesYoY = toNum(fh.sharesYoYPct);
  const buybackBoost = (sharesYoY !== null && sharesYoY < 0) ? clamp(-sharesYoY, 0, 3.0) : 0;
  const rawGrowthPct = blendedRevG + buybackBoost;
  const defaultGrowthPct = Math.round(clamp(rawGrowthPct, -5.0, 25.0) * 10) / 10;
  const growthRatePct = clamp(toNum(overrides.growthRatePct) ?? defaultGrowthPct, -10.0, 35.0);

  const baseAssumptions = {
    moat: moat.key,
    inferredMoat: inferredMoat.key,
    stage1Years,
    fadeYears,
    growthRatePct: Math.round(growthRatePct * 10) / 10,
    defaultGrowthPct,
    growthCapped: rawGrowthPct > 25.0 && overrides.growthRatePct === undefined,
    discountRatePct: Math.round(waccPct * 10) / 10,
    defaultWaccPct,
    terminalGrowthPct: Math.round(terminalGrowthPct * 10) / 10,
    normalizedFcfUsed: false
  };

  const buildResult = (fairValueRaw, method, modelLabel, reason, extra = {}) => {
    if (!Number.isFinite(fairValueRaw) || fairValueRaw <= 0 || price === null || price <= 0) {
      return {
        applicable: false,
        method: 'NOT_APPLICABLE',
        modelLabel: '不適用估值',
        reason: '缺少有效股價、自由現金流或前瞻獲利資料',
        fairValue: null,
        priceToFairValue: null,
        marginOfSafetyPct: null,
        upsidePct: null,
        stars: null,
        starMeta: null,
        moat,
        fcfPerShare: null,
        assumptions: baseAssumptions
      };
    }
    const fairValue = Math.round(fairValueRaw * 100) / 100;
    const priceToFairValue = Math.round((price / fairValue) * 100) / 100;
    const marginOfSafetyPct = Math.round(((fairValue - price) / fairValue) * 1000) / 10;
    const upsidePct = Math.round(((fairValue - price) / price) * 1000) / 10;
    const stars = priceToFairValue <= 0.80 ? 5
      : priceToFairValue <= 0.95 ? 4
        : priceToFairValue <= 1.15 ? 3
          : priceToFairValue <= 1.35 ? 2
            : 1;
    return {
      applicable: true,
      method,
      modelLabel,
      reason,
      fairValue,
      priceToFairValue,
      marginOfSafetyPct,
      upsidePct,
      stars,
      starMeta: STAR_META[stars],
      moat,
      fcfPerShare: extra.fcfPerShare ?? null,
      pvBreakdown: extra.pvBreakdown ?? null,
      assumptions: baseAssumptions
    };
  };

  // 1. Financials / Insurance -> ROE-adjusted Forward PE fallback (never uses FCF DCF)
  if (isFinancialStock(stock)) {
    const refPe = (fwdPe !== null && fwdPe > 0) ? fwdPe : ((trailingPe !== null && trailingPe > 0) ? trailingPe : null);
    if (price !== null && price > 0 && refPe !== null) {
      const refEps = price / refPe;
      const finFairPe = (roePct !== null && roePct >= 16) ? 14.5
        : (roePct !== null && roePct >= 12) ? 12.5
          : (roePct !== null && roePct >= 8) ? 11.0
            : 10.0;
      return buildResult(
        refEps * finFairPe,
        'FINANCIAL_PE',
        '金融 Forward PE 估值',
        `金融/保險業不適用 FCF 折現，改依 ROE (${roePct !== null ? `${roePct.toFixed(1)}%` : '—'}) 給予約 ${finFairPe}x 合理本益比`
      );
    }
    return {
      applicable: false,
      method: 'PE_FALLBACK',
      modelLabel: '不適用 DCF',
      reason: '金融/保險業不適用 FCF 折現且缺少有效 Forward PE',
      fairValue: null,
      priceToFairValue: null,
      marginOfSafetyPct: null,
      upsidePct: null,
      stars: null,
      starMeta: null,
      moat,
      fcfPerShare: null,
      assumptions: baseAssumptions
    };
  }

  // 2. Non-financials: Normalize FCF if single-year AI/CapEx surge depressed TTM FCF
  let effectiveFcfB = fcfB;
  const histPosFcfMargins = Array.isArray(fh.yearlyHistory)
    ? fh.yearlyHistory.map((y) => toNum(y?.fcfMarginPct)).filter((v) => v !== null && v > 0)
    : [];
  const histAvgFcfMargin = histPosFcfMargins.length
    ? (histPosFcfMargins.reduce((a, b) => a + b, 0) / histPosFcfMargins.length)
    : null;
  const impliedTtmRevB = (fcfB !== null && fcfMarginPct !== null && Math.abs(fcfMarginPct) >= 0.1)
    ? Math.abs(fcfB / (fcfMarginPct / 100))
    : null;

  if (histAvgFcfMargin !== null && impliedTtmRevB !== null && impliedTtmRevB > 0) {
    const normalizedFcfB = impliedTtmRevB * (histAvgFcfMargin / 100);
    if (fcfB === null || fcfB <= 0) {
      effectiveFcfB = normalizedFcfB;
      baseAssumptions.normalizedFcfUsed = true;
    } else if (fcfMarginPct !== null && fcfMarginPct < histAvgFcfMargin * 0.5) {
      // Depressed TTM FCF due to CapEx cycle -> smooth 70% normalized + 30% TTM
      effectiveFcfB = normalizedFcfB * 0.7 + fcfB * 0.3;
      baseAssumptions.normalizedFcfUsed = true;
    }
  }

  // Compute 3-Stage DCF fair value (when effectiveFcfB > 0)
  let dcfFairValue = null;
  let fcfPerShare = null;
  let pvBreakdown = null;
  if (price !== null && price > 0 && mcapB !== null && mcapB > 0 && effectiveFcfB !== null && effectiveFcfB > 0) {
    const sharesB = mcapB / price;
    const fcf0 = effectiveFcfB / sharesB;
    const r = Math.max(waccPct / 100, (terminalGrowthPct / 100) + 0.02);
    const g1 = growthRatePct / 100;
    const gTerm = terminalGrowthPct / 100;

    let pvStage1 = 0;
    let fcf = fcf0;
    for (let t = 1; t <= stage1Years; t += 1) {
      fcf *= (1 + g1);
      pvStage1 += fcf / Math.pow(1 + r, t);
    }
    let pvStage2 = 0;
    for (let k = 1; k <= fadeYears; k += 1) {
      const t = stage1Years + k;
      const gFade = g1 - ((g1 - gTerm) * (k / (fadeYears + 1)));
      fcf *= (1 + gFade);
      pvStage2 += fcf / Math.pow(1 + r, t);
    }
    const totalExplicitYears = stage1Years + fadeYears;
    const terminalValue = (fcf * (1 + gTerm)) / (r - gTerm);
    const pvTerminal = terminalValue / Math.pow(1 + r, totalExplicitYears);
    const rawDcf = pvStage1 + pvStage2 + pvTerminal;

    if (Number.isFinite(rawDcf) && rawDcf > 0) {
      dcfFairValue = rawDcf;
      fcfPerShare = Math.round(fcf0 * 100) / 100;
      pvBreakdown = {
        stage1Pct: Math.round((pvStage1 / rawDcf) * 100),
        stage2Pct: Math.round((pvStage2 / rawDcf) * 100),
        terminalPct: Math.round((pvTerminal / rawDcf) * 100)
      };
    }
  }

  // Compute Forward PE anchor for Morningstar-style hybrid calibration & fallback
  const fwdEps = (price !== null && price > 0 && fwdPe !== null && fwdPe > 0) ? (price / fwdPe) : null;
  const moatPeBonus = moat.key === 'WIDE' ? 4.0 : moat.key === 'NARROW' ? 1.5 : 0;
  const fairFwdPe = clamp(14 + Math.max(0, growthRatePct) * 0.65 + moatPeBonus, 12, 32);
  const fwdPeFairValue = fwdEps !== null ? (fwdEps * fairFwdPe) : null;

  if (dcfFairValue !== null && fwdPeFairValue !== null) {
    const hybridFv = dcfFairValue * 0.65 + fwdPeFairValue * 0.35;
    const label = baseAssumptions.normalizedFcfUsed ? '正規化FCF+PE混合' : 'DCF+FwdPE 混合';
    const normNote = baseAssumptions.normalizedFcfUsed ? '（已平滑單年資本支出波動）' : '';
    return buildResult(
      hybridFv,
      'DCF_HYBRID',
      label,
      `${moat.label} · 3-Stage DCF (65%, 成長 ${baseAssumptions.growthRatePct}% / WACC ${baseAssumptions.discountRatePct}%) ＋ 合理 Fwd PE ${fairFwdPe.toFixed(1)}x (35%)${normNote}`,
      { fcfPerShare, pvBreakdown }
    );
  }
  if (dcfFairValue !== null) {
    return buildResult(
      dcfFairValue,
      'DCF_3STAGE',
      baseAssumptions.normalizedFcfUsed ? '正規化 3-Stage DCF' : '3-Stage DCF',
      `${moat.label} · 5年成長 ${baseAssumptions.growthRatePct}% → ${fadeYears}年衰退 → 永續 ${baseAssumptions.terminalGrowthPct}% (WACC ${baseAssumptions.discountRatePct}%)`,
      { fcfPerShare, pvBreakdown }
    );
  }
  if (fwdPeFairValue !== null) {
    return buildResult(
      fwdPeFairValue,
      'FWD_PE_FALLBACK',
      'Forward PE 備援',
      `缺乏正自由現金流，自動改以成長合理 Fwd PE ${fairFwdPe.toFixed(1)}x × 預估 EPS $${fwdEps.toFixed(2)} 推算公允價`
    );
  }

  const reason = fcfB !== null && fcfB <= 0
    ? `最新自由現金流為負 (${fcfB.toFixed(2)}B) 且缺少有效 Forward PE，暫不適用估值`
    : '缺少自由現金流與 Forward PE 資料，暫不適用估值';
  return {
    applicable: false,
    method: 'PE_FALLBACK',
    modelLabel: '不適用估值',
    reason,
    fairValue: null,
    priceToFairValue: null,
    marginOfSafetyPct: null,
    upsidePct: null,
    stars: null,
    starMeta: null,
    moat,
    fcfPerShare: null,
    assumptions: baseAssumptions
  };
}

/**
 * Build a structured Traditional Chinese prompt for Google AI Pro / Gemini API valuation calibration.
 */
export function buildUsAiValuationPrompt(stock, overrides = {}) {
  const fv = estimateMorningstarFairValue(stock, overrides);
  const fh = stock?.finHealth || {};
  const a = fv.assumptions || {};
  const histLines = (fh.yearlyHistory || []).map((y) =>
    `- FY${y.fy}: 五維 ${y.avgScore ?? '—'}/5 (${y.healthColor}), 營收YoY ${y.revYoYPct ?? '—'}%, 營益率 ${y.opMarginPct ?? '—'}%, FCF率 ${y.fcfMarginPct ?? '—'}%, ROIC ${y.roicPct ?? '—'}%`
  ).join('\n') || '- 無 4 年年報歷史';

  return [
    `你是一位遵循 Morningstar（晨星）估值架構的資深美股分析師，請針對以下美股進行「護城河與公允價值深度校準」：`,
    ``,
    `【標的資訊】`,
    `- 代號與名稱：${stock.code} (${stock.name || ''})`,
    `- 產業：${stock.sector || '—'} / ${stock.industry || '—'}`,
    `- 現價：$${stock.price ?? '—'} ｜ 市值：$${stock.marketCapB ?? '—'}B`,
    `- Fwd PE：${stock.forwardPe ?? '—'} ｜ PEG：${stock.pegRatio ?? '—'} ｜ 營收成長：${stock.revenueGrowthPct ?? '—'}% ｜ ROIC：${fh.roicPct ?? '—'}% ｜ D/E：${stock.debtToEquity ?? '—'}`,
    ``,
    `【近 4 年財報體質】`,
    histLines,
    ``,
    `【系統量化初估】`,
    `- 模型：${fv.modelLabel || fv.method} ｜ 預估公允價：${fv.applicable ? `$${fv.fairValue} (${fv.stars}★, 安全邊際 ${fv.marginOfSafetyPct}%)` : '不適用'}`,
    `- 預設假設：護城河 ${a.moat || '—'}、前5年成長率 ${a.growthRatePct ?? '—'}%、WACC ${a.discountRatePct ?? '—'}%、衰退期 ${a.fadeYears ?? '—'}年`,
    ``,
    `請用繁體中文簡潔回答：`,
    `1. 拆解「現有本業現金流價值」與「未來新業務/選擇權題材溢價」（特別針對高本益比或轉型股如 TSLA/AI 股），說明為何市場現價與量化模型出現落差。`,
    `2. 簡述核心護城河來源，以及未來 12 個月最重要的 2 個上行催化劑與 2 個最大風險（含資本支出或估值泡沫風險）。`,
    `3. 請從「空手者（買入 vs 不買）」與「已持有者（賣出 vs 不賣／續抱）」兩個視角，分別列出最多 3 個有具體數據或事實支撐的理由；**寧缺勿濫，若某項找不到紮實理由請直接留空陣列 \`[]\`，嚴禁硬湊**。`,
    `4. 最後請嚴格附上以下 JSON 程式碼區塊（涵蓋護城河等級 (WIDE / NARROW / NONE)、前 5 年 FCF 年成長率 %、折現率 WACC % 與 2×2 決策理由，系統會自動讀取並更新工具內所有 DCF 估值與決策卡片）：`,
    ``,
    '```json',
    JSON.stringify({
      market: 'US',
      code: String(stock.code || ''),
      moat: a.moat || 'NARROW',
      growthRatePct: a.growthRatePct ?? 10,
      discountRatePct: a.discountRatePct ?? 9.5,
      aiRemark: '一句話總結合理價區間與護城河定位（例如：AI估 $260-$300 · 寬護城河）',
      aiSummary: '權衡上述四象限買賣理由後，給出具體策略操作建議（2~3 句）：明確告訴空手者「進場條件／分批價位／或觀望理由」，以及持股者「續抱條件／停利減碼點／停損紀律」。',
      buyReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
      avoidReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
      sellReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
      holdReasons: ['（最多 3 條；找不到紮實理由可填 []）']
    }, null, 2),
    '```'
  ].join('\n');
}

export const US_SOP_STYLES = {
  compounder: {
    key: 'compounder',
    label: '🏆 複利長牛',
    desc: '五維均分 ≥ 3.5 ＋ 🟢 青燈優先 ＋ 高資本配置 (ROIC/FCF)',
    minMarketCapB: 5,
    minAvgScore: 3.5,
    minRs: 50
  },
  improving: {
    key: 'improving',
    label: '🔥 體質轉強 (拐點)',
    desc: '年度財報分數上升 (YoY ≥ +0.3) 或健康色升級，抓起飛黑馬',
    minMarketCapB: 2,
    minDeltaYoY: 0.3,
    minRs: 55
  },
  growth: {
    key: 'growth',
    label: '🚀 暴風成長 (SEPA / 40法則)',
    desc: '高總營收成長 / Rule of 40 ≥ 40% ＋ 排除紅燈燒錢股 ＋ 高 RS',
    minMarketCapB: 2,
    minRs: 65
  }
};

const STYLE_ALIASES = {
  sepa: 'growth',
  rule40: 'growth',
  quality: 'compounder'
};

/**
 * Fallback 5-dim snapshot when reading an older us-universe-index.json that predates 4Y finHealth.
 * Missing dimensions remain null (never coerced to 0).
 */
function buildFallbackFinHealth(stock) {
  const opM = toNum(stock.operatingMarginPct);
  const revG = toNum(stock.revenueGrowthPct);
  const fcfM = toNum(stock.fcfMarginPct);
  const roe = toNum(stock.roePct);
  const d2e = toNum(stock.debtToEquity);
  const isFinancial = /financial/i.test(String(stock.sector || ''));

  const sProf = opM === null ? null : (opM < 0 ? 0.5 : opM < 5 ? 1.5 : opM < 12 ? 2.5 : opM < 20 ? 3.5 : opM < 30 ? 4.5 : 5.0);
  const sGrow = revG === null ? null : (revG < 0 ? 0.5 : revG < 3 ? 1.5 : revG < 8 ? 2.5 : revG < 15 ? 3.5 : revG < 25 ? 4.5 : 5.0);

  const redFlags = [];
  if (!isFinancial && d2e !== null && d2e > 3.5) redFlags.push('負債比過高');
  if (fcfM !== null && fcfM < -10) redFlags.push('自由現金流明顯為負');

  let healthColor = 'GRAY';
  let sStab = null;
  if (d2e !== null || fcfM !== null) {
    if (redFlags.length) {
      healthColor = 'RED';
      sStab = 1.0;
    } else if ((isFinancial || d2e === null || d2e <= 1.2) && (fcfM !== null && fcfM > 0)) {
      healthColor = 'GREEN';
      sStab = 5.0;
    } else {
      healthColor = 'YELLOW';
      sStab = 3.0;
    }
  }

  let sCap = null;
  if (roe !== null || fcfM !== null) {
    let pts = 0.5;
    if (roe !== null) pts += roe >= 20 ? 2.0 : roe >= 12 ? 1.2 : roe >= 5 ? 0.6 : 0;
    if (fcfM !== null) pts += fcfM >= 15 ? 2.0 : fcfM >= 8 ? 1.2 : fcfM > 0 ? 0.6 : 0;
    sCap = Math.round(clamp(pts, 0, 5) * 10) / 10;
  }

  const dims = {
    profitability: sProf,
    growth: sGrow,
    dividend: null,
    stability: sStab,
    capitalAlloc: sCap
  };
  const vals = Object.values(dims).filter((v) => v !== null);
  const avgScore = vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null;

  return {
    isFallbackSnapshot: true,
    latestFy: 'TTM',
    avgScore,
    prevAvgScore: null,
    deltaYoY: null,
    healthColor,
    prevHealthColor: null,
    redFlags,
    dims,
    prevDims: null,
    roicPct: null,
    sharesYoYPct: null,
    changeSummary: '尚待新版排程寫入 4 年年報歷史（目前以最新季報/TTM 估算）',
    yearlyHistory: []
  };
}

export const UsGoodStockCore = {
  _universeIndex: null,
  _loadingPromise: null,
  _loadError: null,
  _liveCache: new Map(),

  setUniverseIndex(payload) {
    this._universeIndex = payload && Array.isArray(payload.stocks) ? payload : null;
    this._loadError = null;
  },

  clearUniverseIndex() {
    this._universeIndex = null;
    this._loadingPromise = null;
    this._loadError = null;
    this._liveCache.clear();
  },

  cacheLiveStock(stockObj) {
    if (!stockObj || !stockObj.code) return;
    const key = String(stockObj.code).trim().toUpperCase();
    this._liveCache.set(key, stockObj);
  },

  /**
   * Lookup any ticker or company name across the entire loaded US universe (500+ stocks) + live session cache.
   */
  findStockInUniverse(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return null;
    const upper = q.toUpperCase().replace(/\./g, '-');

    const stocks = this._universeIndex?.stocks || [];
    // 1. Exact ticker match in universe
    const exactUni = stocks.find((s) => String(s.code || '').toUpperCase() === upper);
    if (exactUni) return exactUni;
    // 2. Exact ticker match in live session cache
    if (this._liveCache.has(upper)) return this._liveCache.get(upper);
    // 3. Company name / ticker prefix match in universe
    const lower = q.toLowerCase();
    const partial = stocks.find((s) =>
      String(s.code || '').toLowerCase() === lower ||
      String(s.name || '').toLowerCase().includes(lower)
    );
    return partial || null;
  },

  getEvaluatedStockByCode(code, styleKey = 'compounder', fairValueOverrides = null) {
    const raw = this.findStockInUniverse(code);
    if (!raw) return null;
    const refDate = raw.asOfDate || this._universeIndex?.asOfDate || null;
    return this.evaluateStock(raw, styleKey, refDate, { excludeRed: false, fairValueOverrides: fairValueOverrides || {} });
  },

  /**
   * Build explicit data provenance (source, asOfDate, fetchedAt, accuracy/quality badge)
   */
  getDataProvenance(stock) {
    if (!stock) return null;
    const isLive = stock.dataSource === 'yahoo-live-gas';
    const asOfDate = stock.asOfDate || this._universeIndex?.asOfDate || '未知';
    const fetchedAt = stock.fetchedAt || this._universeIndex?.generatedAt || null;
    const histLen = Array.isArray(stock.finHealth?.yearlyHistory) ? stock.finHealth.yearlyHistory.length : 0;

    if (isLive) {
      const q = stock.dataQuality || (histLen > 0 ? 'ANNUAL_4Y' : 'PRICE_ONLY');
      const tone = q === 'ANNUAL_4Y' ? 'emerald' : (q === 'TTM_ONLY' ? 'amber' : 'rose');
      const label = stock.dataQualityLabel || (
        q === 'ANNUAL_4Y' ? `✅ Yahoo 即時抓取 · 完整年報 (${histLen}年)`
          : q === 'TTM_ONLY' ? '🟡 Yahoo 即時抓取 · 僅最新季報/TTM 估算（無 4 年歷史）'
            : '⚠️ Yahoo 即時抓取 · 僅價量均線（財報欄位暫時受限）'
      );
      return {
        isLive: true,
        sourceLabel: stock.fromCache ? 'Yahoo 即時代理 (6h快取)' : 'Yahoo 即時代理 (GAS)',
        asOfDate,
        fetchedAt,
        quality: q,
        qualityLabel: label,
        tone
      };
    }

    if (histLen >= 2) {
      return {
        isLive: false,
        sourceLabel: 'S&P500 / NDX100 每日索引',
        asOfDate,
        fetchedAt,
        quality: 'ANNUAL_4Y',
        qualityLabel: `✅ 完整年報三表 (${histLen} 個會計年度 · 含年度變化)`,
        tone: 'emerald'
      };
    }
    return {
      isLive: false,
      sourceLabel: 'S&P500 / NDX100 每日索引',
      asOfDate,
      fetchedAt,
      quality: 'TTM_ONLY',
      qualityLabel: '🟡 僅最新季報/TTM 估算（缺值畫成缺角，不補 0）',
      tone: 'amber'
    };
  },

  async loadUniverseIndex({ force = false } = {}) {
    if (!force && this._universeIndex) return this._universeIndex;
    if (!force && this._loadingPromise) return this._loadingPromise;

    this._loadingPromise = (async () => {
      try {
        const url = `./tools/goodstock/us-universe-index.json${force ? `?t=${Date.now()}` : ''}`;
        const resp = await fetch(url, { cache: 'no-store' });
        if (!resp.ok) {
          this._loadError = resp.status === 404 ? 'NOT_FOUND' : `HTTP_${resp.status}`;
          this._universeIndex = null;
          return null;
        }
        const data = await resp.json();
        if (!data || !Array.isArray(data.stocks)) {
          this._loadError = 'INVALID_SCHEMA';
          this._universeIndex = null;
          return null;
        }
        this._universeIndex = data;
        this._loadError = null;
        return data;
      } catch (err) {
        this._loadError = String(err?.message || err || 'FETCH_ERROR');
        this._universeIndex = null;
        return null;
      } finally {
        this._loadingPromise = null;
      }
    })();

    return this._loadingPromise;
  },

  getMeta() {
    const idx = this._universeIndex;
    if (!idx) {
      return {
        loaded: false,
        loadError: this._loadError,
        asOfDate: null,
        generatedAt: null,
        benchmark: 'SPY',
        universeSource: 'S&P 500 + Nasdaq 100',
        count: 0,
        hasAnnualHealth: false,
        baselines: null,
        marketRegime: null
      };
    }
    const stocks = Array.isArray(idx.stocks) ? idx.stocks : [];
    const hasAnnualHealth = stocks.some((s) => s.finHealth && Array.isArray(s.finHealth.yearlyHistory) && s.finHealth.yearlyHistory.length > 0);
    return {
      loaded: true,
      loadError: null,
      asOfDate: idx.asOfDate || null,
      generatedAt: idx.generatedAt || null,
      benchmark: idx.benchmark || 'SPY',
      universeSource: idx.universeSource || 'S&P 500 + Nasdaq 100',
      count: stocks.length,
      hasAnnualHealth,
      baselines: idx.baselines || null,
      marketRegime: idx.marketRegime || null
    };
  },

  getRawStocks() {
    return this._universeIndex?.stocks || [];
  },

  estimateFairValue(stockOrCode, overrides = {}) {
    const stock = typeof stockOrCode === 'string' ? this.findStockInUniverse(stockOrCode) : stockOrCode;
    if (!stock) return null;
    return estimateMorningstarFairValue(stock, overrides);
  },

  getSectors() {
    const stocks = this._universeIndex?.stocks || [];
    const set = new Set();
    for (const s of stocks) {
      if (s.sector && s.sector !== 'Unknown') set.add(s.sector);
    }
    return Array.from(set).sort();
  },

  /**
   * Evaluate a single US stock under the redesigned 5-Step SOP.
   */
  evaluateStock(stock, rawStyleKey = 'compounder', refDateIso = null, opts = {}) {
    const styleKey = US_SOP_STYLES[rawStyleKey] ? rawStyleKey : (STYLE_ALIASES[rawStyleKey] || 'compounder');
    const cfg = US_SOP_STYLES[styleKey];
    const excludeRed = opts.excludeRed !== false;

    const fh = stock.finHealth && stock.finHealth.dims ? stock.finHealth : buildFallbackFinHealth(stock);
    const healthColor = HEALTH_META[fh.healthColor] ? fh.healthColor : 'GRAY';
    const prevHealthColor = HEALTH_META[fh.prevHealthColor] ? fh.prevHealthColor : null;
    const healthMeta = HEALTH_META[healthColor];

    const avgScore = toNum(fh.avgScore);
    const deltaYoY = toNum(fh.deltaYoY);
    const dProf = toNum(fh.dims?.profitability);
    const dGrow = toNum(fh.dims?.growth);
    const dCap = toNum(fh.dims?.capitalAlloc);
    const isHealthUpgraded = Boolean(
      (prevHealthColor === 'RED' && (healthColor === 'YELLOW' || healthColor === 'GREEN')) ||
      (prevHealthColor === 'YELLOW' && healthColor === 'GREEN')
    );
    const isImproving = Boolean((deltaYoY !== null && deltaYoY > 0) || isHealthUpgraded);

    const mcap = toNum(stock.marketCapB);
    const revG = toNum(stock.revenueGrowthPct);
    const epsG = toNum(stock.earningsGrowthPct);
    const r40 = toNum(stock.ruleOf40);
    const fwdPe = toNum(stock.forwardPe);
    const peg = toNum(stock.pegRatio);
    const rs = toNum(stock.rsRating);
    const dist50 = toNum(stock.distMa50Pct);
    const dd52 = toNum(stock.drawdown52wPct);
    const above50 = Boolean(stock.aboveMa50);
    const above200 = Boolean(stock.aboveMa200);
    const maBull = Boolean(stock.maBullishAligned);

    // Step 1: Health Color & Liquidity Gatekeeper
    const landmineReasons = [];
    if (mcap !== null && mcap < cfg.minMarketCapB) {
      landmineReasons.push(`市值 < $${cfg.minMarketCapB}B`);
    }
    if (excludeRed && healthColor === 'RED') {
      landmineReasons.push(...(fh.redFlags?.length ? fh.redFlags : ['財務健康色紅燈']));
    }
    const passStep1 = landmineReasons.length === 0;

    // Step 2: 5-Dim Financial Health & YoY Change Score (0..35) & Gate
    let rawFund45 = 0;
    let passStep2 = false;
    const baseAvgPts = avgScore !== null ? clamp((avgScore / 5.0) * 28, 0, 28) : 12;
    const healthBonus = healthColor === 'GREEN' ? 8 : (healthColor === 'YELLOW' ? 4 : 0);

    const minAvgFloor = opts.minAvgScoreOverride != null ? Number(opts.minAvgScoreOverride) : cfg.minAvgScore;
    const minDeltaFloor = opts.minDeltaOverride != null ? Number(opts.minDeltaOverride) : null;

    if (styleKey === 'compounder') {
      const capBonus = dCap !== null ? clamp((dCap / 5.0) * 9, 0, 9) : 3;
      rawFund45 = clamp(baseAvgPts + healthBonus + capBonus, 0, 45);
      passStep2 = passStep1 &&
        (avgScore !== null && avgScore >= minAvgFloor) &&
        (minDeltaFloor === null || (deltaYoY !== null && deltaYoY >= minDeltaFloor)) &&
        (healthColor === 'GREEN' || (healthColor === 'YELLOW' && avgScore >= 3.8)) &&
        (dCap === null || dCap >= 3.0);
    } else if (styleKey === 'improving') {
      const deltaBonus = deltaYoY !== null ? clamp(((deltaYoY + 0.2) / 1.2) * 14, 0, 14) : (revG !== null && revG >= 15 ? 7 : 3);
      const upgradeBonus = isHealthUpgraded ? 5 : 0;
      rawFund45 = clamp((baseAvgPts * 0.85) + (healthBonus * 0.5) + deltaBonus + upgradeBonus, 0, 45);
      if (fh.isFallbackSnapshot) {
        // Fallback when 4Y history hasn't been fetched yet: use quarterly rev/eps growth
        passStep2 = passStep1 && ((revG !== null && revG >= 12) || (epsG !== null && epsG >= 15));
      } else {
        passStep2 = passStep1 && (
          (deltaYoY !== null && deltaYoY >= cfg.minDeltaYoY) ||
          isHealthUpgraded
        ) && (avgScore === null || avgScore >= 2.8);
      }
    } else {
      // growth (SEPA / Rule of 40)
      const growPts = dGrow !== null ? clamp((dGrow / 5.0) * 14, 0, 14) : 4;
      const r40Pts = r40 !== null ? clamp((r40 / 60) * 12, 0, 12) : 4;
      const revPts = revG !== null ? clamp(((revG + 5) / 35) * 11, 0, 11) : 4;
      rawFund45 = clamp(growPts + r40Pts + revPts + healthBonus, 0, 45);
      passStep2 = passStep1 && (
        (dGrow !== null && dGrow >= 3.5) ||
        (revG !== null && revG >= 15) ||
        (r40 !== null && r40 >= 40)
      );
    }
    const fundScore = Math.round(clamp((rawFund45 / 45) * 35, 0, 35) * 10) / 10;

    // Step 3A: Morningstar-Style 3-Stage DCF Fair Value & Safety Margin Score (0..25)
    const fairValueModel = estimateMorningstarFairValue(stock, opts.fairValueOverrides || {});
    let fairValueScore = 0;
    if (fairValueModel.applicable && fairValueModel.starMeta) {
      fairValueScore = fairValueModel.starMeta.score; // 5★=25, 4★=20, 3★=13, 2★=6, 1★=0
    } else {
      // Smooth PE/PEG fallback for Financials or negative-FCF stocks (capped at 15 pts)
      if (peg !== null && peg > 0) {
        if (peg <= 1.2) fairValueScore = 15;
        else if (peg <= 2.0) fairValueScore = 11;
        else if (peg <= 3.0) fairValueScore = 7;
        else fairValueScore = 2;
      } else if (fwdPe !== null && fwdPe > 0) {
        if (fwdPe <= 18) fairValueScore = 14;
        else if (fwdPe <= 28) fairValueScore = 10;
        else if (fwdPe <= 45) fairValueScore = 6;
        else fairValueScore = 2;
      } else {
        fairValueScore = 8;
      }
    }
    const isSeverelyOvervalued = Boolean(fairValueModel.applicable && fairValueModel.stars === 1);

    // Step 3B: Trend & RS Score (0..25) & Gate
    let rawTrend35 = 0;
    if (maBull) rawTrend35 += 15;
    else if (above50 && above200) rawTrend35 += 11;
    else if (above200) rawTrend35 += 6;
    else if (above50) rawTrend35 += 4;
    if (rs !== null) {
      rawTrend35 += clamp((rs / 99) * 20, 0, 20);
    }
    const trendScore = Math.round(clamp((rawTrend35 / 35) * 25, 0, 25) * 10) / 10;
    const passStep3 = passStep2 && above200 && (rs === null || rs >= cfg.minRs);

    // Step 4: Entry Guardrails & Risk Control Score (0..15)
    const isHealthyZone = dist50 !== null && dist50 >= -3 && dist50 <= 12;
    const isWarmZone = dist50 !== null && dist50 > 12 && dist50 <= 20;
    const isOverextended = dist50 !== null && dist50 > 20;

    const refIso = refDateIso || stock.asOfDate || new Date().toISOString().slice(0, 10);
    const daysToEarnings = daysBetweenIso(refIso, stock.nextEarningsDate);
    const isEarningsSoon = daysToEarnings !== null && daysToEarnings >= 0 && daysToEarnings <= 7;

    let guardScore = 8;
    if (isHealthyZone) guardScore += 7;
    else if (isWarmZone) guardScore += 2;
    else if (isOverextended) guardScore -= 6;
    if (isEarningsSoon) guardScore -= 4;
    if (isSeverelyOvervalued) guardScore -= 5;
    guardScore = clamp(guardScore, 0, 15);

    const totalScore = Math.round(clamp(fundScore + fairValueScore + trendScore + guardScore, 0, 100) * 10) / 10;

    let actionTag;
    if (isEarningsSoon) {
      actionTag = {
        key: 'EARNINGS_SOON',
        label: `⚡ 財報倒數 ${daysToEarnings} 天`,
        tone: 'amber',
        summary: `將於 ${stock.nextEarningsDate} 公布財報，建議避開財報賭博或等財報明朗`
      };
    } else if (isOverextended) {
      actionTag = {
        key: 'OVEREXTENDED',
        label: '🟠 乖離過熱、等回測',
        tone: 'rose',
        summary: `現價距 50MA +${dist50.toFixed(1)}% (>20%)，追高風險大，建議等拉回 50MA 附近`
      };
    } else if (isSeverelyOvervalued) {
      const premPct = fairValueModel.priceToFairValue ? Math.round((fairValueModel.priceToFairValue - 1) * 100) : 35;
      actionTag = {
        key: 'OVERVALUED',
        label: '🟠 估值偏貴、等回測',
        tone: 'rose',
        summary: `現價較類晨星公允價 ($${fairValueModel.fairValue?.toFixed(2)}) 溢價 +${premPct}% (1★)，安全邊際不足，建議等回測`
      };
    } else if (passStep3 && isHealthyZone && maBull && totalScore >= 65) {
      actionTag = {
        key: 'PRIORITY_BUY',
        label: '🟢 優先關注',
        tone: 'emerald',
        summary: `財報 ${avgScore !== null ? avgScore.toFixed(1) : '—'} 分 (${healthMeta.short}燈) + ${fairValueModel.applicable ? `${fairValueModel.stars}★公允價` : 'PE估值合格'} + 多頭排列 + RS ${rs ?? '—'}`
      };
    } else if (passStep3 && above50 && (dist50 === null || dist50 <= 15) && totalScore >= 55) {
      actionTag = {
        key: 'PULLBACK_WATCH',
        label: '🔵 回測觀察',
        tone: 'blue',
        summary: '財報體質與趨勢合格，可列入觀察清單分批佈局'
      };
    } else {
      actionTag = {
        key: 'WATCH',
        label: '⚪ 追蹤觀察',
        tone: 'muted',
        summary: '部分條件尚未完全到位，持續追蹤'
      };
    }

    const isActionableFocus = Boolean(
      passStep3 &&
      above50 &&
      above200 &&
      !isEarningsSoon &&
      !isOverextended &&
      !isSeverelyOvervalued &&
      (dist50 === null || (dist50 >= -5 && dist50 <= 15)) &&
      totalScore >= 60
    );

    const reasonParts = [];
    if (avgScore !== null) {
      const deltaTxt = deltaYoY !== null ? ` (${deltaYoY >= 0 ? '▲+' : '▼'}${deltaYoY.toFixed(2)})` : '';
      reasonParts.push(`體質 ${avgScore.toFixed(1)}/5${deltaTxt}`);
    }
    if (fairValueModel.applicable) {
      const mosTxt = fairValueModel.marginOfSafetyPct >= 0
        ? `折價 ${fairValueModel.marginOfSafetyPct.toFixed(0)}%`
        : `溢價 ${Math.abs(fairValueModel.marginOfSafetyPct).toFixed(0)}%`;
      reasonParts.push(`${fairValueModel.stars}★公允 $${fairValueModel.fairValue.toFixed(0)} (${mosTxt})`);
    }
    if (isHealthUpgraded) reasonParts.push(`健康色升級 ${HEALTH_META[prevHealthColor].short}→${healthMeta.short}`);
    if (revG !== null) reasonParts.push(`營收 ${revG >= 0 ? '+' : ''}${revG.toFixed(0)}%`);
    if (rs !== null) reasonParts.push(`RS ${rs}`);
    if (dist50 !== null) {
      const zoneTxt = isHealthyZone ? '健康買點' : (isOverextended ? '乖離過熱' : '距50MA');
      reasonParts.push(`${zoneTxt} ${dist50 >= 0 ? '+' : ''}${dist50.toFixed(1)}%`);
    }
    if (dd52 !== null && dd52 >= -10) reasonParts.push(`距52W高 ${dd52.toFixed(1)}%`);

    return {
      ...stock,
      finHealth: fh,
      fairValueModel,
      sop: {
        style: styleKey,
        healthColor,
        prevHealthColor,
        healthMeta,
        avgScore,
        deltaYoY,
        isHealthUpgraded,
        isImproving,
        passStep1,
        passStep2,
        passStep3,
        isActionableFocus,
        isHealthyZone,
        isOverextended,
        isSeverelyOvervalued,
        isEarningsSoon,
        daysToEarnings,
        landmineReasons,
        totalScore,
        dimensions: {
          fundamental: Math.round(fundScore),
          fairValue: Math.round(fairValueScore),
          trendRs: Math.round(trendScore),
          valuationGuard: Math.round(guardScore)
        },
        actionTag,
        summaryReason: reasonParts.join(' · ') || '基本面與趨勢追蹤中'
      }
    };
  },

  /**
   * Run full redesigned US 5-Step SOP funnel across the loaded US universe.
   */
  runUsSop(options = {}) {
    const rawStyle = options.style || 'compounder';
    const styleKey = US_SOP_STYLES[rawStyle] ? rawStyle : (STYLE_ALIASES[rawStyle] || 'compounder');
    const sectorFilter = options.sector || 'ALL';
    const healthFilter = options.healthFilter || 'ALL'; // 'ALL' | 'GREEN' | 'YELLOW'
    const onlyImproving = Boolean(options.onlyImproving);
    const onlyUndervalued = Boolean(options.onlyUndervalued);
    const minStars = toNum(options.minStars) || (onlyUndervalued ? 4 : 0);
    const excludeRed = options.excludeRed !== false;
    const strictTrend = options.strictTrend !== false;
    const onlyFocus = Boolean(options.onlyFocus);
    const fairValueOverridesMap = options.fairValueOverridesMap && typeof options.fairValueOverridesMap === 'object'
      ? options.fairValueOverridesMap
      : null;
    const meta = this.getMeta();

    if (!meta.loaded) {
      return {
        loaded: false,
        loadError: meta.loadError,
        style: styleKey,
        styleMeta: US_SOP_STYLES[styleKey],
        meta,
        marketRegime: null,
        funnel: { total: 0, step1Safe: 0, step2Fundamental: 0, step3TrendRs: 0, focusCount: 0 },
        focusItems: [],
        items: []
      };
    }

    const rawStocks = this._universeIndex.stocks || [];
    const refDate = meta.asOfDate || null;

    let step1Safe = 0;
    let step2Fundamental = 0;
    let step3TrendRs = 0;

    const activeCal = this.getActiveSopCalibration();
    const calParams = options.sopParams ? normalizeSopParams('US', options.sopParams).params : (activeCal?.params || null);
    const effectiveExcludeRed = options.excludeRed !== undefined
      ? options.excludeRed !== false
      : (calParams ? Boolean(calParams.treatRedAsBearish) : true);
    const effectiveHealthFilter = (healthFilter === 'ALL' && calParams?.requireGreenForBullish)
      ? 'GREEN'
      : healthFilter;

    const evaluated = [];
    for (const s of rawStocks) {
      if (sectorFilter !== 'ALL' && s.sector !== sectorFilter) continue;
      const ev = this.evaluateStock(s, styleKey, refDate, {
        excludeRed: effectiveExcludeRed,
        minAvgScoreOverride: calParams ? calParams.bullishMinScore : null,
        minDeltaOverride: (calParams && calParams.bullishMinDelta > -0.5) ? calParams.bullishMinDelta : null,
        fairValueOverrides: fairValueOverridesMap ? fairValueOverridesMap[s.code] : undefined
      });
      if (effectiveHealthFilter !== 'ALL' && ev.sop.healthColor !== effectiveHealthFilter) continue;
      if (onlyImproving && !ev.sop.isImproving) continue;
      if (minStars > 0 && (!ev.fairValueModel?.applicable || (ev.fairValueModel.stars || 0) < minStars)) continue;

      if (ev.sop.passStep1) step1Safe += 1;
      if (ev.sop.passStep2) step2Fundamental += 1;
      if (ev.sop.passStep3) step3TrendRs += 1;
      evaluated.push(ev);
    }

    evaluated.sort((a, b) =>
      (b.sop.totalScore - a.sop.totalScore) ||
      ((b.sop.avgScore || 0) - (a.sop.avgScore || 0)) ||
      ((b.rsRating || 0) - (a.rsRating || 0))
    );

    const focusItems = evaluated.filter((s) => s.sop.isActionableFocus);
    let items = evaluated.filter((s) => (strictTrend ? s.sop.passStep3 : s.sop.passStep2));
    if (onlyFocus) items = focusItems;

    const limit = toNum(options.limit);
    const slicedItems = limit && limit > 0 ? items.slice(0, limit) : items;

    return {
      loaded: true,
      loadError: null,
      style: styleKey,
      styleMeta: US_SOP_STYLES[styleKey],
      meta,
      marketRegime: meta.marketRegime,
      funnel: {
        total: evaluated.length,
        step1Safe,
        step2Fundamental,
        step3TrendRs,
        focusCount: focusItems.length
      },
      focusItems,
      items: slicedItems
    };
  },

  /**
   * ⏳ 美股時光機驗證：對照年度五維體質變化與財報公布後股價變化計算一致性評分
   */
  getTimeMachineReport(stock, opts = {}) {
    return evaluateTimeMachine(stock, {
      market: 'US',
      horizon: opts.horizon || 'T60'
    });
  },

  /**
   * 🤖 讀取 / 儲存 / 重設美股 AI 校準 SOP 參數（安全降級，Node.js 環境不報錯）
   */
  getActiveSopCalibration() {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(US_SOP_CALIBRATION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.params) return null;
      const norm = normalizeSopParams('US', parsed.params);
      return {
        market: 'US',
        params: norm.params,
        regime: String(parsed.regime || ''),
        rationale: String(parsed.rationale || ''),
        updatedAt: String(parsed.updatedAt || '')
      };
    } catch (_) {
      return null;
    }
  },

  saveActiveSopCalibration({ params, regime = '', rationale = '' } = {}) {
    const norm = normalizeSopParams('US', params || {});
    const record = {
      market: 'US',
      params: norm.params,
      regime: String(regime || '').trim(),
      rationale: String(rationale || '').trim(),
      updatedAt: new Date().toISOString()
    };
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(US_SOP_CALIBRATION_STORAGE_KEY, JSON.stringify(record));
      }
    } catch (_) {}
    if (this._marketSopAccCache) this._marketSopAccCache.clear();
    return record;
  },

  resetActiveSopCalibration() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(US_SOP_CALIBRATION_STORAGE_KEY);
      }
    } catch (_) {}
    if (this._marketSopAccCache) this._marketSopAccCache.clear();
  },

  /**
   * 🎯 美股個股 SOP 準確度驗證（支援自訂 sopParams，未傳時自動套用已保存之 AI 校準參數）
   */
  getSopAccuracy(stock, opts = {}) {
    const report = opts.report || this.getTimeMachineReport(stock, opts);
    const activeParams = opts.sopParams !== undefined
      ? opts.sopParams
      : (this.getActiveSopCalibration()?.params || undefined);
    return evaluateSopAccuracy(stock, {
      market: 'US',
      horizon: opts.horizon || 'T60',
      sopParams: activeParams,
      report
    });
  },

  /**
   * 🎯 美股全市場 SOP 整體準確度基準（與台股完全分開統計，具快取避免重複掃描）
   */
  getMarketSopAccuracy(opts = {}) {
    if (!this._marketSopAccCache) this._marketSopAccCache = new Map();
    const stocks = Array.isArray(opts.stocks) ? opts.stocks : this.getRawStocks();
    const horizon = opts.horizon || 'T60';
    const effectiveParams = opts.sopParams !== undefined
      ? opts.sopParams
      : (this.getActiveSopCalibration()?.params || undefined);
    const paramsSig = effectiveParams ? JSON.stringify(effectiveParams) : 'DEFAULT';
    const cacheKey = opts.stocks ? null : `${this._universeIndex?.updatedAt || 'empty'}:${stocks.length}:${horizon}:${paramsSig}`;
    if (cacheKey && this._marketSopAccCache.has(cacheKey)) {
      return this._marketSopAccCache.get(cacheKey);
    }
    const res = evaluateMarketSopAccuracy(stocks, {
      market: 'US',
      horizon,
      sopParams: effectiveParams
    });
    if (cacheKey) {
      if (this._marketSopAccCache.size > 24) this._marketSopAccCache.clear();
      this._marketSopAccCache.set(cacheKey, res);
    }
    return res;
  },

  /**
   * 🤖 美股 SOP 參數校準 A/B 對照（供 AI 校準參數使用）
   */
  compareSopParams(candidateParams = {}, opts = {}) {
    const stocks = Array.isArray(opts.stocks) ? opts.stocks : this.getRawStocks();
    return compareSopParams(stocks, opts.baselineParams || {}, candidateParams, {
      market: 'US',
      horizon: opts.horizon || 'T60'
    });
  },

  /**
   * 🤖 產生美股 AI 參數校準 Prompt（自動注入 Step 0 大環境與時光機基準）
   */
  buildSopCalibrationPrompt(opts = {}) {
    const active = this.getActiveSopCalibration();
    const activeParams = opts.activeParams || active?.params || {};
    const benchmarkT60 = opts.benchmarkT60 || this.getMarketSopAccuracy({ horizon: 'T60', sopParams: activeParams, stocks: opts.stocks });
    const benchmarkT20 = opts.benchmarkT20 || this.getMarketSopAccuracy({ horizon: 'T20', sopParams: activeParams, stocks: opts.stocks });
    let macroContext = opts.macroContext || '';
    if (!macroContext) {
      const mr = opts.marketRegime || this._universeIndex?.marketRegime || null;
      if (mr) {
        const parts = [];
        if (mr.regimeLabel || mr.regime) parts.push(`美股體制：${mr.regimeLabel || mr.regime}`);
        if (mr.spyPrice != null) parts.push(`SPY=${mr.spyPrice}`);
        if (mr.qqqPrice != null) parts.push(`QQQ=${mr.qqqPrice}`);
        if (mr.vix != null) parts.push(`VIX=${mr.vix}`);
        if (mr.us10y != null) parts.push(`US10Y=${mr.us10y}%`);
        if (parts.length) macroContext = parts.join(' | ');
      }
    }
    return buildSopCalibrationPrompt({
      market: 'US',
      macroContext,
      benchmarkT60,
      benchmarkT20,
      activeParams,
      now: opts.now
    });
  },

  parseAiSopCalibration(rawText) {
    return parseAiSopCalibrationResponse(rawText, 'US');
  },

  /**
   * 📋 預覽套用 AI 參數後的美股篩選清單與增減差異（不更動原選股主清單）
   */
  previewSopFilteredStocks(candidateParams = {}, opts = {}) {
    const stocks = Array.isArray(opts.stocks) ? opts.stocks : this.getRawStocks();
    return previewSopFilteredStocks(stocks, candidateParams, {
      market: 'US',
      baselineParams: opts.baselineParams || {},
      limit: opts.limit || 30
    });
  },

  getSopCalibrationSchema() {
    return getSopCalibrationSchema('US');
  }
};

// Register isolated headless module for AI Agent & CLI
agentBridge.registerModule('goodstock-us', {
  description: '好股價美股選股 SOP v3 (S&P 500 + Nasdaq 100)：獨立美股資料、Step 0 大環境、Step 1 健康色排雷、Step 2 五維年報體質、Step 3 類晨星公允價(3-Stage DCF)與 RS 趨勢、Step 4 進場護欄',
  actions: {
    runUsSop: (_state, params) => {
      const res = UsGoodStockCore.runUsSop(params || {});
      const mapItem = (s) => ({
        code: s.code,
        name: s.name,
        sector: s.sector,
        price: s.price,
        totalScore: s.sop.totalScore,
        scoreBreakdown: s.sop.dimensions,
        healthColor: s.sop.healthColor,
        prevHealthColor: s.sop.prevHealthColor,
        finAvgScore: s.sop.avgScore,
        finDeltaYoY: s.sop.deltaYoY,
        finDims: s.finHealth?.dims || null,
        dcfApplicable: Boolean(s.fairValueModel?.applicable),
        fairValue: s.fairValueModel?.fairValue ?? null,
        priceToFairValue: s.fairValueModel?.priceToFairValue ?? null,
        marginOfSafetyPct: s.fairValueModel?.marginOfSafetyPct ?? null,
        upsidePct: s.fairValueModel?.upsidePct ?? null,
        stars: s.fairValueModel?.stars ?? null,
        moat: s.fairValueModel?.moat?.key ?? null,
        rsRating: s.rsRating,
        distMa50Pct: s.distMa50Pct,
        revenueGrowthPct: s.revenueGrowthPct,
        ruleOf40: s.ruleOf40,
        forwardPe: s.forwardPe,
        nextEarningsDate: s.nextEarningsDate,
        actionTag: s.sop.actionTag.label,
        summaryReason: s.sop.summaryReason,
        changeSummary: s.finHealth?.changeSummary || ''
      });
      return {
        loaded: res.loaded,
        asOfDate: res.meta.asOfDate,
        benchmark: res.meta.benchmark,
        hasAnnualHealth: res.meta.hasAnnualHealth,
        style: res.style,
        marketRegime: res.marketRegime,
        funnel: res.funnel,
        focusCount: res.focusItems.length,
        focusItems: res.focusItems.map(mapItem),
        itemsCount: res.items.length,
        items: res.items.map(mapItem)
      };
    },
    estimateFairValue: (_state, params) => {
      const codes = Array.isArray(params?.tickers)
        ? params.tickers
        : (params?.code ? [params.code] : []);
      if (!codes.length) {
        return { error: 'Please provide code or tickers[]' };
      }
      const overrides = {
        moat: params?.moat,
        growthRatePct: params?.growthRatePct,
        discountRatePct: params?.discountRatePct,
        terminalGrowthPct: params?.terminalGrowthPct,
        fadeYears: params?.fadeYears
      };
      const results = codes.map((rawCode) => {
        const stock = UsGoodStockCore.findStockInUniverse(rawCode);
        if (!stock) return { code: String(rawCode).toUpperCase(), found: false };
        const fv = estimateMorningstarFairValue(stock, overrides);
        return {
          code: stock.code,
          name: stock.name,
          sector: stock.sector,
          found: true,
          price: stock.price,
          ...fv
        };
      });
      return {
        count: results.length,
        asOfDate: UsGoodStockCore.getMeta().asOfDate,
        results
      };
    },
    timeMachine: (_state, params) => {
      const code = String(params?.code || '').trim().toUpperCase();
      const horizon = params?.horizon || 'T60';
      const stocks = UsGoodStockCore.getRawStocks();
      const stock = stocks.find((s) => s.code === code);
      if (!stock) return { found: false, code, error: `Stock ${code} not found in US index` };
      return {
        found: true,
        code: stock.code,
        name: stock.name,
        report: UsGoodStockCore.getTimeMachineReport(stock, { horizon })
      };
    },
    dualEngine: (_state, params) => {
      const code = String(params?.code || '').trim().toUpperCase();
      const stocks = UsGoodStockCore.getRawStocks();
      if (code) {
        const stock = stocks.find((s) => s.code === code);
        if (!stock) return { found: false, code, error: `Stock ${code} not found in US index` };
        const enriched = { ...stock, fairValueEval: estimateMorningstarFairValue(stock), moat: inferEconomicMoat(stock) };
        const evaluation = evaluateDualEngine(enriched, { market: 'US' });
        return { found: true, evaluation, aiPrompt: buildDualEngineAiPrompt(enriched, evaluation, { market: 'US' }) };
      }
      const filter = String(params?.verdict || 'ALL').toUpperCase();
      const evaluated = stocks.map((s) => {
        const enriched = { ...s, fairValueEval: estimateMorningstarFairValue(s), moat: inferEconomicMoat(s) };
        return { code: s.code, name: s.name, price: s.price, dualEngine: evaluateDualEngine(enriched, { market: 'US' }) };
      });
      const summary = summarizeDualEngineUniverse(evaluated, { market: 'US' });
      const items = filter === 'ALL' ? evaluated : evaluated.filter((x) => x.dualEngine.verdict === filter);
      return { summary, count: items.length, items: items.slice(0, Number(params?.limit) || 50) };
    }
  },
  schemas: [
    {
      name: 'runUsSop',
      description: '執行美股五步選股 SOP（Step 0 大環境 + Step 1 健康色排雷 + Step 2 五維年報體質與年度變化 + Step 3 RS 趨勢 + Step 4 乖離與財報護欄）',
      parameters: {
        type: 'object',
        properties: {
          style: { type: 'string', enum: ['compounder', 'improving', 'growth'], description: '風格：compounder(複利長牛) / improving(體質轉強拐點) / growth(暴風成長)' },
          sector: { type: 'string', description: '產業過濾，預設 ALL' },
          healthFilter: { type: 'string', enum: ['ALL', 'GREEN', 'YELLOW'], description: '財務健康色篩選' },
          onlyImproving: { type: 'boolean', description: '只顯示年度體質轉強 (deltaYoY > 0 或健康色升級)' },
          onlyUndervalued: { type: 'boolean', description: '只顯示類晨星低估標的 (4★~5★，現價低於公允價 ≥5%)' },
          minStars: { type: 'number', description: '最低類晨星評級 (1~5，0 為不限)' },
          excludeRed: { type: 'boolean', description: '排除紅燈地雷股，預設 true' },
          strictTrend: { type: 'boolean', description: '是否要求 Step 3 多頭趨勢與 RS 門檻，預設 true' },
          onlyFocus: { type: 'boolean', description: '僅回傳今日優先行動焦點標的' },
          limit: { type: 'number', description: '回傳筆數上限（0 或省略為不限制）' }
        }
      }
    },
    {
      name: 'estimateFairValue',
      description: '批量或單檔計算美股類晨星 3-Stage DCF 公允價值、安全邊際與 1~5 星評級（支援自訂護城河/成長率/WACC）',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '單檔美股代號（如 AAPL）' },
          tickers: { type: 'array', items: { type: 'string' }, description: '批量美股代號清單（如 ["AAPL","MSFT","NVDA"]）' },
          moat: { type: 'string', enum: ['WIDE', 'NARROW', 'NONE'], description: '覆寫護城河等級' },
          growthRatePct: { type: 'number', description: '覆寫第一階段 5 年年成長率 (%)' },
          discountRatePct: { type: 'number', description: '覆寫折現率 WACC (%)' },
          terminalGrowthPct: { type: 'number', description: '覆寫永續成長率 (%)' }
        }
      }
    }
  ]
});
