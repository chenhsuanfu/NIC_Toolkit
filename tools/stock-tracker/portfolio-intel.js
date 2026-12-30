/**
 * Stock-Tracker × GoodStock Portfolio Intelligence Engine
 * Pure ES Module: zero DOM/network side effects, single-pass O(N) lookups.
 *
 * Capabilities:
 * 1. Cross-check holdings against GoodStock TW (6-indicator + Fair Value + Dual-Engine) & US (5-dim + DCF + Dual-Engine).
 * 2. Automatic Red-Light Risk Alerts:
 *    - High Weight (>= 10%) + Low Fundamental Score (TW < 2.2/4 or US < 2.5/5 or RED health)
 *    - Speculative / Lottery / Satellite holdings with unrealized loss <= -20%
 * 3. Entity Grouping (e.g. 2330 + TSM -> TSMC, GOOG + GOOGL -> Alphabet, 3711 + ASX -> ASE) to compute true Entity HHI.
 * 4. Unified Sector Exposure aggregation across TW & US markets.
 */

import { GoodStockCore } from '../goodstock/core.js';
import { UsGoodStockCore, estimateMorningstarFairValue, inferEconomicMoat } from '../goodstock/us-core.js';
import { evaluateDualEngine } from '../goodstock/dual-engine.js';

const toNum = (v, fallback = null) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const cleaned = String(v).replace(/(?:NT\$|US\$|[$,%\s,])/gi, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
};

const round1 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 10) / 10 : null);
const round2 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : null);

export const DEFAULT_ALERT_THRESHOLDS = {
  highWeightPct: 10.0,
  twLowScore: 2.2,
  usLowScore: 2.5,
  lotteryLossPct: -20.0
};

/**
 * Cross-market ADR & Dual-Class Share Entity Grouping Map.
 * Keys are normalized uppercase tickers without .TW/.TWO suffix.
 */
export const ENTITY_ALIAS_MAP = {
  '2330': { entityId: 'TSMC', entityName: '台積電 (TSMC)', defaultSector: '半導體' },
  TSM: { entityId: 'TSMC', entityName: '台積電 (TSMC)', defaultSector: '半導體' },
  '3711': { entityId: 'ASE', entityName: '日月光投控 (ASE)', defaultSector: '半導體' },
  ASX: { entityId: 'ASE', entityName: '日月光投控 (ASE)', defaultSector: '半導體' },
  '2303': { entityId: 'UMC', entityName: '聯電 (UMC)', defaultSector: '半導體' },
  UMC: { entityId: 'UMC', entityName: '聯電 (UMC)', defaultSector: '半導體' },
  '2412': { entityId: 'CHT', entityName: '中華電信 (CHT)', defaultSector: '通訊／媒體' },
  CHT: { entityId: 'CHT', entityName: '中華電信 (CHT)', defaultSector: '通訊／媒體' },
  GOOG: { entityId: 'ALPHABET', entityName: 'Alphabet (Google)', defaultSector: '科技／硬體與軟體' },
  GOOGL: { entityId: 'ALPHABET', entityName: 'Alphabet (Google)', defaultSector: '科技／硬體與軟體' },
  'BRK.A': { entityId: 'BERKSHIRE', entityName: 'Berkshire Hathaway', defaultSector: '金融／控股' },
  'BRK.B': { entityId: 'BERKSHIRE', entityName: 'Berkshire Hathaway', defaultSector: '金融／控股' },
  'BRK-A': { entityId: 'BERKSHIRE', entityName: 'Berkshire Hathaway', defaultSector: '金融／控股' },
  'BRK-B': { entityId: 'BERKSHIRE', entityName: 'Berkshire Hathaway', defaultSector: '金融／控股' },
  FOX: { entityId: 'FOX', entityName: 'Fox Corp', defaultSector: '通訊／媒體' },
  FOXA: { entityId: 'FOX', entityName: 'Fox Corp', defaultSector: '通訊／媒體' },
  NWS: { entityId: 'NEWS_CORP', entityName: 'News Corp', defaultSector: '通訊／媒體' },
  NWSA: { entityId: 'NEWS_CORP', entityName: 'News Corp', defaultSector: '通訊／媒體' },
  Z: { entityId: 'ZILLOW', entityName: 'Zillow Group', defaultSector: '科技／硬體與軟體' },
  ZG: { entityId: 'ZILLOW', entityName: 'Zillow Group', defaultSector: '科技／硬體與軟體' }
};

const SEMI_ETFS = new Set(['SMH', 'SOXX', 'SOXL', '00891', '00892', '00927', '00830', '00941']);
const BOND_ETFS = new Set(['TLT', 'IEF', 'SHY', 'BND', 'AGG', 'SGOV', '00679B', '00687B', '00937B', '00720B', '00751B', '00772B']);
const BROAD_ETFS = new Set(['SPY', 'VOO', 'VTI', 'VT', 'IVV', 'QQQ', 'QQQM', 'SCHD', 'VIG', 'DIA', 'IWM', '0050', '0056', '006208', '00878', '00713', '00919', '00929', '00631L', '00662', '00757']);

export function normalizeTicker(rawCode) {
  return String(rawCode || '').trim().toUpperCase().replace(/\.(TW|TWO)$/i, '');
}

export function resolveEntity(rawCode, displayName = '') {
  const clean = normalizeTicker(rawCode);
  if (ENTITY_ALIAS_MAP[clean]) {
    return { ...ENTITY_ALIAS_MAP[clean], cleanCode: clean };
  }
  return {
    entityId: clean || 'UNKNOWN',
    entityName: displayName && displayName !== clean ? `${clean} ${displayName}` : (clean || 'UNKNOWN'),
    defaultSector: null,
    cleanCode: clean
  };
}

export function normalizeSector(rawSector, rawIndustry, rawCode = '', market = 'TW') {
  const code = normalizeTicker(rawCode);
  if (SEMI_ETFS.has(code)) return '半導體';
  if (BOND_ETFS.has(code)) return '債券 ETF';
  if (BROAD_ETFS.has(code) || (String(market).toUpperCase() === 'TW' && /^00\d{2,4}[A-Z]?$/.test(code))) {
    return 'ETF／大盤指數';
  }
  if (ENTITY_ALIAS_MAP[code]?.defaultSector && !rawSector && !rawIndustry) {
    return ENTITY_ALIAS_MAP[code].defaultSector;
  }

  const combined = `${rawSector || ''} ${rawIndustry || ''}`.trim();
  if (!combined) return '其他／未分類';

  if (/半導體|semiconductor/i.test(combined)) return '半導體';
  if (/金融|銀行|保險|證券|financial|bank|insurance|capital market/i.test(combined)) return '金融／控股';
  if (/通信|通訊|電信|媒體|communication|telecom|media/i.test(combined)) return '通訊／媒體';
  if (/電腦|電子|光電|資訊|軟體|網路|科技|technology|software|hardware|electronic|it services/i.test(combined)) return '科技／硬體與軟體';
  if (/生技|醫療|製藥|health|pharma|biotech|medical/i.test(combined)) return '醫療／生技';
  if (/食品|貿易|百貨|觀光|紡織|零售|消費|consumer|retail|apparel|beverage|food|restaurant/i.test(combined)) return '消費／零售';
  if (/航運|電機|鋼鐵|水泥|汽車|機械|化工|塑膠|橡膠|工業|industrial|material|chemical|steel|shipping|aerospace|defense/i.test(combined)) return '工業／原物料';
  if (/油電|能源|電力|公用|綠能|energy|utilit|oil|gas/i.test(combined)) return '能源／公用事業';
  if (/建材|營造|不動產|real estate|reit/i.test(combined)) return '不動產';
  return '其他／未分類';
}

function classifyTwSopSignal(score) {
  if (score === null) return null;
  if (score >= 3.0) return 'bullish';
  if (score <= 1.8) return 'bearish';
  return 'neutral';
}

function classifyUsSopSignal(avgScore, healthColor) {
  if (healthColor === 'RED') return 'bearish';
  if (avgScore === null) return null;
  if (avgScore >= 3.5 && healthColor === 'GREEN') return 'bullish';
  if (avgScore <= 2.2) return 'bearish';
  return 'neutral';
}

/**
 * Build O(1) lookup maps from GoodStock TW & US universes (gracefully handles unloaded indices).
 */
export function buildGoodStockLookupMaps(opts = {}) {
  const twRaw = Array.isArray(opts.twStocks)
    ? opts.twStocks
    : (Array.isArray(GoodStockCore._universeIndex?.stocks) && GoodStockCore._universeIndex.stocks.length > 0
      ? GoodStockCore._universeIndex.stocks
      : []);
  const usRaw = Array.isArray(opts.usStocks)
    ? opts.usStocks
    : (typeof UsGoodStockCore.getRawStocks === 'function' ? UsGoodStockCore.getRawStocks() : []);

  const twMap = new Map();
  for (let i = 0; i < twRaw.length; i++) {
    const s = twRaw[i];
    const code = normalizeTicker(s?.code);
    if (code) twMap.set(code, s);
  }

  const usMap = new Map();
  for (let i = 0; i < usRaw.length; i++) {
    const s = usRaw[i];
    const code = normalizeTicker(s?.code);
    if (code) usMap.set(code, s);
  }

  return {
    twMap,
    usMap,
    twLoaded: twMap.size > 0,
    usLoaded: usMap.size > 0
  };
}

function inspectSingleStockInGoodStock(cleanCode, market, maps) {
  const mkt = String(market || 'TW').toUpperCase();
  if (mkt === 'US') {
    const raw = maps.usMap.get(cleanCode);
    if (!raw) return null;
    const fh = raw.finHealth || {};
    const avgScore = toNum(fh.avgScore, null);
    const healthColor = String(fh.healthColor || 'GRAY').toUpperCase();
    const fv = raw.fairValueEval || estimateMorningstarFairValue(raw);
    const moat = raw.moat || inferEconomicMoat(raw, fh);
    const enriched = { ...raw, fairValueEval: fv, moat };
    const de = evaluateDualEngine(enriched, { market: 'US' });
    return {
      found: true,
      market: 'US',
      name: raw.name || cleanCode,
      score: avgScore !== null ? round1(avgScore) : null,
      scoreMax: 5,
      scoreLabel: avgScore !== null ? `五維 ${round1(avgScore)}/5` : '五維待補',
      healthColor,
      marginOfSafetyPct: toNum(fv?.marginOfSafetyPct, null) !== null ? round1(fv.marginOfSafetyPct) : null,
      fairValue: toNum(fv?.fairValue, null),
      sopSignal: classifyUsSopSignal(avgScore, healthColor),
      dualEngine: {
        verdict: de.verdict,
        badge: de.meta.badge,
        short: de.meta.short,
        tone: de.meta.tone
      },
      rawSector: raw.sector || '',
      rawIndustry: raw.industry || ''
    };
  }

  // TW
  const raw = maps.twMap.get(cleanCode);
  if (!raw) return null;
  let sixAvg = toNum(raw.sixAvg ?? raw.scoreAvg, null);
  if (sixAvg === null && Array.isArray(raw.quarters) && raw.quarters.length >= 2 && typeof GoodStockCore.evaluateSixIndicators === 'function') {
    try {
      const ev = GoodStockCore.evaluateSixIndicators(raw);
      sixAvg = toNum(ev?.avg, null);
    } catch (_) {}
  }
  let marginOfSafetyPct = toNum(raw.marginOfSafetyPct, null);
  let fairValue = toNum(raw.fairValue, null);
  if (marginOfSafetyPct === null && typeof GoodStockCore.estimateTwFairValue === 'function') {
    try {
      const fv = GoodStockCore.estimateTwFairValue(raw);
      if (fv?.applicable) {
        fairValue = toNum(fv.fairValue, null);
        marginOfSafetyPct = toNum(fv.marginOfSafetyPct, null);
      }
    } catch (_) {}
  }
  const enriched = { ...raw, sixAvg, fairValue };
  const de = evaluateDualEngine(enriched, { market: 'TW' });
  return {
    found: true,
    market: 'TW',
    name: raw.name || cleanCode,
    score: sixAvg !== null ? round1(sixAvg) : null,
    scoreMax: 4,
    scoreLabel: sixAvg !== null ? `六大 ${round1(sixAvg)}/4` : '六大待補',
    healthColor: null,
    marginOfSafetyPct: marginOfSafetyPct !== null ? round1(marginOfSafetyPct) : null,
    fairValue,
    sopSignal: classifyTwSopSignal(sixAvg),
    dualEngine: {
      verdict: de.verdict,
      badge: de.meta.badge,
      short: de.meta.short,
      tone: de.meta.tone
    },
    rawSector: '',
    rawIndustry: raw.industry || ''
  };
}

/**
 * Analyze all active holdings in state.stock.overview in a single O(N) pass.
 */
export function analyzePortfolioIntel(state, opts = {}) {
  const th = { ...DEFAULT_ALERT_THRESHOLDS, ...(opts.thresholds || {}) };
  const maps = opts.maps || buildGoodStockLookupMaps(opts);
  const overview = (state?.stock?.overview || []).filter((r) => r && r['代號'] && (toNum(r['剩餘股數'], 0) || 0) > 0);

  let totalMktTwd = 0;
  for (let i = 0; i < overview.length; i++) {
    totalMktTwd += Math.max(0, toNum(overview[i]['市值(TWD)'], 0) || 0);
  }

  const byKey = new Map();
  const entityMap = new Map();
  const sectorMap = new Map();
  let nominalHhi = 0;
  let redAlertCount = 0;
  const redAlertCodes = [];
  const sopCrossCheck = { bullishCount: 0, bearishCount: 0, neutralCount: 0, matchedCount: 0 };

  for (let i = 0; i < overview.length; i++) {
    const r = overview[i];
    const rawCode = String(r['代號'] || '').trim();
    const cleanCode = normalizeTicker(rawCode);
    const market = String(r['市場'] || (/^\d{4,6}[A-Z]?$/.test(cleanCode) ? 'TW' : 'US')).toUpperCase();
    const type = String(r['類型'] || '未分類');
    const mktTwd = Math.max(0, toNum(r['市值(TWD)'], 0) || 0);
    const costTwd = toNum(r['成本(TWD)'], 0) || 0;
    const pnlTwd = toNum(r['未實現(TWD)'], mktTwd - costTwd) || 0;
    const weightPct = totalMktTwd > 0 ? round2((mktTwd / totalMktTwd) * 100) : 0;
    const roiPct = costTwd > 0 ? round2((pnlTwd / costTwd) * 100) : 0;

    nominalHhi += weightPct * weightPct;

    const gs = inspectSingleStockInGoodStock(cleanCode, market, maps);
    const displayName = String(r['名稱'] || r['股票名稱'] || gs?.name || cleanCode);
    const ent = resolveEntity(cleanCode, displayName);
    const sector = normalizeSector(gs?.rawSector, gs?.rawIndustry, cleanCode, market);

    if (gs?.sopSignal) {
      sopCrossCheck.matchedCount += 1;
      if (gs.sopSignal === 'bullish') sopCrossCheck.bullishCount += 1;
      else if (gs.sopSignal === 'bearish') sopCrossCheck.bearishCount += 1;
      else if (gs.sopSignal === 'neutral') sopCrossCheck.neutralCount += 1;
    }

    // Evaluate Automatic Red-Light Alerts
    const redAlerts = [];
    const isLowScore = gs && (
      (market === 'TW' && gs.score !== null && gs.score < th.twLowScore) ||
      (market === 'US' && ((gs.score !== null && gs.score < th.usLowScore) || gs.healthColor === 'RED'))
    );
    if (weightPct >= th.highWeightPct && isLowScore) {
      const reasonScore = gs.healthColor === 'RED' ? '財務紅燈' : gs.scoreLabel;
      redAlerts.push({
        code: 'HIGH_WEIGHT_LOW_SCORE',
        reason: `高權重 (${weightPct}%) + 低評分 (${reasonScore})`
      });
    }

    const isSpeculativeType = /(樂透|衛星|投機|短線|波段|lottery|satellite)/i.test(type);
    if (isSpeculativeType && roiPct <= th.lotteryLossPct) {
      redAlerts.push({
        code: 'LOTTERY_DEEP_LOSS',
        reason: `${type}虧損達 ${roiPct}% (逾 ${th.lotteryLossPct}%)`
      });
    }

    const hasRedAlert = redAlerts.length > 0;
    if (hasRedAlert) {
      redAlertCount += 1;
      redAlertCodes.push(cleanCode);
    }

    const intel = {
      code: rawCode,
      cleanCode,
      market,
      name: displayName,
      type,
      weightPct,
      roiPct,
      entityId: ent.entityId,
      entityName: ent.entityName,
      sector,
      foundInGoodStock: Boolean(gs),
      score: gs?.score ?? null,
      scoreMax: gs?.scoreMax ?? (market === 'US' ? 5 : 4),
      scoreLabel: gs?.scoreLabel || null,
      healthColor: gs?.healthColor || null,
      marginOfSafetyPct: gs?.marginOfSafetyPct ?? null,
      fairValue: gs?.fairValue ?? null,
      sopSignal: gs?.sopSignal || null,
      dualEngine: gs?.dualEngine || null,
      hasRedAlert,
      redAlerts
    };

    byKey.set(`${market}:${cleanCode}`, intel);
    byKey.set(cleanCode, intel);
    byKey.set(rawCode.toUpperCase(), intel);

    // Aggregate Entity
    const eBucket = entityMap.get(ent.entityId) || {
      entityId: ent.entityId,
      entityName: ent.entityName,
      sector,
      marketTwd: 0,
      weightPct: 0,
      codes: [],
      markets: new Set()
    };
    eBucket.marketTwd += mktTwd;
    eBucket.codes.push(rawCode);
    eBucket.markets.add(market);
    entityMap.set(ent.entityId, eBucket);

    // Aggregate Sector
    const sBucket = sectorMap.get(sector) || {
      sector,
      marketTwd: 0,
      weightPct: 0,
      count: 0,
      codes: []
    };
    sBucket.marketTwd += mktTwd;
    sBucket.count += 1;
    sBucket.codes.push(rawCode);
    sectorMap.set(sector, sBucket);
  }

  let entityHhi = 0;
  const entities = Array.from(entityMap.values()).map((e) => {
    const w = totalMktTwd > 0 ? round2((e.marketTwd / totalMktTwd) * 100) : 0;
    entityHhi += w * w;
    return {
      entityId: e.entityId,
      entityName: e.entityName,
      sector: e.sector,
      weightPct: w,
      marketTwd: Math.round(e.marketTwd),
      codes: e.codes,
      isMerged: e.codes.length >= 2,
      isCrossMarket: e.markets.size >= 2
    };
  }).sort((a, b) => b.weightPct - a.weightPct);

  const mergedEntities = entities.filter((e) => e.isMerged);
  const entityTop1WeightPct = entities[0] ? entities[0].weightPct : 0;
  const entityTop3WeightPct = round2(entities.slice(0, 3).reduce((s, x) => s + x.weightPct, 0));
  const entityTop5WeightPct = round2(entities.slice(0, 5).reduce((s, x) => s + x.weightPct, 0));

  const sectorExposure = Array.from(sectorMap.values()).map((s) => ({
    sector: s.sector,
    weightPct: totalMktTwd > 0 ? round2((s.marketTwd / totalMktTwd) * 100) : 0,
    marketTwd: Math.round(s.marketTwd),
    count: s.count,
    codes: s.codes
  })).sort((a, b) => b.weightPct - a.weightPct);

  const getHoldingIntel = (code, market) => {
    const clean = normalizeTicker(code);
    const mkt = String(market || '').toUpperCase();
    return (mkt ? byKey.get(`${mkt}:${clean}`) : null) || byKey.get(clean) || byKey.get(String(code || '').toUpperCase()) || null;
  };

  const sopLookup = (code, market) => {
    const hit = getHoldingIntel(code, market);
    return hit?.sopSignal || null;
  };

  return {
    loaded: { tw: maps.twLoaded, us: maps.usLoaded },
    holdingCount: overview.length,
    entityCount: entities.length,
    nominalHhi: Math.round(nominalHhi),
    entityHhi: Math.round(entityHhi),
    hhiDelta: Math.round(entityHhi) - Math.round(nominalHhi),
    entityConcentration: {
      entityCount: entities.length,
      top1WeightPct: entityTop1WeightPct,
      top3WeightPct: entityTop3WeightPct,
      top5WeightPct: entityTop5WeightPct,
      entityHhi: Math.round(entityHhi),
      mergedEntities: mergedEntities.map((m) => ({
        entityId: m.entityId,
        entityName: m.entityName,
        codes: m.codes,
        weightPct: m.weightPct
      }))
    },
    entities,
    mergedEntities,
    sectorExposure,
    redAlertCount,
    redAlertCodes,
    sopCrossCheck,
    getHoldingIntel,
    sopLookup
  };
}

/**
 * Evaluate cross-module GoodStock data freshness / degradation status for Stock-Tracker.
 */
export function buildDataFreshnessStatus(intel, state = null) {
  if (!intel) {
    return { isDegraded: true, level: 'error', reasons: ['尚未初始化好股價交叉比對引擎'] };
  }
  const overview = (state?.stock?.overview || []).filter((r) => r && r['代號'] && (toNum(r['剩餘股數'], 0) || 0) > 0);
  const hasTwHoldings = overview.some((r) => String(r['市場'] || 'TW').toUpperCase() === 'TW');
  const hasUsHoldings = overview.some((r) => String(r['市場'] || '').toUpperCase() === 'US');

  const reasons = [];
  if (hasTwHoldings && !intel.loaded?.tw) reasons.push('台股好股價索引尚未載入（台股體質評分暫不可靠）');
  if (hasUsHoldings && !intel.loaded?.us) reasons.push('美股好股價索引為空或尚未載入（美股五維評分與安全邊際暫缺）');

  const matchRatePct = intel.holdingCount > 0
    ? round1((intel.sopCrossCheck.matchedCount / intel.holdingCount) * 100)
    : 100;
  if (intel.holdingCount >= 3 && (intel.loaded?.tw || intel.loaded?.us) && matchRatePct < 40) {
    reasons.push(`目前僅 ${intel.sopCrossCheck.matchedCount}/${intel.holdingCount} 檔 (${matchRatePct}%) 匹配到好股價評分，請觸發好股價資料更新`);
  }

  return {
    isDegraded: reasons.length > 0,
    level: (!intel.loaded?.tw && !intel.loaded?.us) ? 'error' : (reasons.length > 0 ? 'warn' : 'ok'),
    matchRatePct,
    reasons
  };
}

/**
 * Build TWSE Radar × Stock-Tracker Trim Action Plan & Entity HHI Stress Test.
 * Automatically prioritizes trimming: (1) Red-light alert holdings, (2) Weak GoodStock score, (3) High Entity concentration.
 */
export function buildRadarTrimPlan(state, intel, opts = {}) {
  let liveRadar = opts.radarSummary || null;
  if (!liveRadar && typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem('nic_twse_radar_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.latestSummary) liveRadar = parsed.latestSummary;
    } catch (_) {}
  }

  const mode = String(opts.simulateMode || 'LIVE').toUpperCase(); // 'LIVE' | 'YELLOW' | 'RED'
  let targetPosPct = 100;
  let radarLabel = '🟢 綠燈滿倉（無須減碼）';
  let radarScore = toNum(liveRadar?.score, null);
  let radarDate = liveRadar?.date || null;

  if (mode === 'YELLOW') {
    targetPosPct = 55;
    radarLabel = '🟡 壓力測試：黃燈減碼（目標水位 55%）';
  } else if (mode === 'RED') {
    targetPosPct = 15;
    radarLabel = '🔴 壓力測試：紅燈重砍（目標水位 15%）';
  } else if (liveRadar && toNum(liveRadar.targetPos, null) !== null) {
    targetPosPct = Math.max(0, Math.min(100, Math.round(Number(liveRadar.targetPos))));
    radarLabel = targetPosPct <= 25
      ? `🔴 雷達紅燈（目標水位 ${targetPosPct}%）`
      : targetPosPct < 95
        ? `🟡 雷達黃燈（目標水位 ${targetPosPct}%）`
        : `🟢 雷達綠燈（目標水位 ${targetPosPct}%）`;
  }

  const overview = (state?.stock?.overview || []).filter((r) => r && r['代號'] && (toNum(r['剩餘股數'], 0) || 0) > 0);
  let totalMarketTwd = 0;
  for (let i = 0; i < overview.length; i++) {
    totalMarketTwd += Math.max(0, toNum(overview[i]['市值(TWD)'], 0) || 0);
  }

  const trimRatioPct = Math.max(0, 100 - targetPosPct);
  const recommendedTrimTwd = Math.round(totalMarketTwd * (trimRatioPct / 100));

  if (recommendedTrimTwd <= 0 || overview.length === 0) {
    return {
      mode,
      radarLabel,
      radarScore,
      radarDate,
      targetPosPct,
      trimRatioPct,
      totalMarketTwd: Math.round(totalMarketTwd),
      recommendedTrimTwd: 0,
      preTrimEntityHhi: intel?.entityHhi ?? 0,
      postTrimEntityHhi: intel?.entityHhi ?? 0,
      suggestions: []
    };
  }

  const entityWeightMap = new Map((intel?.entities || []).map((e) => [e.entityId, e.weightPct]));
  const scored = overview.map((r) => {
    const code = String(r['代號'] || '').trim();
    const market = String(r['市場'] || 'TW').toUpperCase();
    const mktTwd = Math.max(0, toNum(r['市值(TWD)'], 0) || 0);
    const type = String(r['類型'] || '未分類');
    const hi = intel?.getHoldingIntel(code, market) || null;
    const entityId = hi?.entityId || normalizeTicker(code);
    const entityWeightPct = entityWeightMap.get(entityId) || 0;

    let priority = 0;
    const reasons = [];
    if (hi?.hasRedAlert) {
      priority += 100;
      reasons.push('紅燈風控警示');
    }
    if (hi?.sopSignal === 'bearish' || hi?.healthColor === 'RED') {
      priority += 60;
      reasons.push(`體質偏弱(${hi.scoreLabel || '紅燈'})`);
    } else if (hi?.score !== null && hi?.score !== undefined && hi.score < (market === 'US' ? 3.0 : 2.5)) {
      priority += 25;
      reasons.push(`評分偏低(${hi.scoreLabel})`);
    }
    if (entityWeightPct >= 15) {
      priority += 40;
      reasons.push(`實質歸戶集中(${entityWeightPct}%)`);
    } else if (entityWeightPct >= 10) {
      priority += 20;
      reasons.push(`實質歸戶偏高(${entityWeightPct}%)`);
    }
    if (/(樂透|衛星|投機|短線|波段)/i.test(type)) {
      priority += 25;
      reasons.push(`${type}高波動`);
    }
    if (reasons.length === 0) reasons.push('依大盤水位等比例控管');

    return {
      code,
      name: hi?.name || code,
      market,
      type,
      entityId,
      marketTwd: Math.round(mktTwd),
      weightPct: hi?.weightPct || 0,
      entityWeightPct,
      scoreLabel: hi?.scoreLabel || null,
      priority,
      reasons
    };
  }).sort((a, b) => (b.priority - a.priority) || (b.marketTwd - a.marketTwd));

  // Allocate recommendedTrimTwd across prioritized holdings
  let remaining = recommendedTrimTwd;
  const maxCutRatioPerStock = targetPosPct <= 25 ? 0.90 : 0.60;
  const postEntityMkt = new Map();
  for (const s of scored) {
    postEntityMkt.set(s.entityId, (postEntityMkt.get(s.entityId) || 0) + s.marketTwd);
  }

  const suggestions = [];
  for (const s of scored) {
    if (remaining <= 0) break;
    const maxCut = Math.round(s.marketTwd * maxCutRatioPerStock);
    const cutTwd = Math.min(remaining, maxCut);
    if (cutTwd <= 0) continue;
    remaining -= cutTwd;
    postEntityMkt.set(s.entityId, Math.max(0, (postEntityMkt.get(s.entityId) || 0) - cutTwd));
    suggestions.push({
      ...s,
      suggestedTrimTwd: cutTwd,
      trimPctOfHolding: s.marketTwd > 0 ? round1((cutTwd / s.marketTwd) * 100) : 0
    });
  }

  const postTotal = Math.max(1, Array.from(postEntityMkt.values()).reduce((acc, v) => acc + v, 0));
  let postHhi = 0;
  for (const v of postEntityMkt.values()) {
    const w = (v / postTotal) * 100;
    postHhi += w * w;
  }

  return {
    mode,
    radarLabel,
    radarScore,
    radarDate,
    targetPosPct,
    trimRatioPct,
    totalMarketTwd: Math.round(totalMarketTwd),
    recommendedTrimTwd,
    preTrimEntityHhi: intel?.entityHhi ?? 0,
    postTrimEntityHhi: Math.round(postHhi),
    suggestions: suggestions.slice(0, 8)
  };
}
