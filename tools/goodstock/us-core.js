/**
 * GoodStock US SOP Core Engine v2 (Completely isolated from Taiwan stock data)
 * - Reads tools/goodstock/us-universe-index.json (S&P 500 + Nasdaq 100)
 * - No hardcoded seed/hot-stock fallback: missing index renders empty state cleanly
 * - Step 0: US Market Regime (SPY, QQQ, VIX, US10Y)
 * - Step 1: Health Color Landmine Gatekeeper (exclude RED light + small cap < $2B)
 * - Step 2: 5-Dimension Annual Financial Health (0-5, missing=null) & YoY Change
 *           Styles: compounder (複利長牛) / improving (體質轉強拐點) / growth (暴風成長 SEPA/40法則)
 * - Step 3: Trend (200MA/50MA) & Relative Strength (RS vs SPY)
 * - Step 4: Entry Guardrails (50MA Overextension Check + 7-Day Earnings Radar) + Unlimited Focus List
 */

import { agentBridge } from '../../core/agent-bridge.js';
import { evaluateTimeMachine } from './time-machine.js';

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

  getEvaluatedStockByCode(code, styleKey = 'compounder') {
    const raw = this.findStockInUniverse(code);
    if (!raw) return null;
    const refDate = raw.asOfDate || this._universeIndex?.asOfDate || null;
    return this.evaluateStock(raw, styleKey, refDate, { excludeRed: false });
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

    // Step 2: 5-Dim Financial Health & YoY Change Score (0..45) & Gate
    let fundScore = 0;
    let passStep2 = false;
    const baseAvgPts = avgScore !== null ? clamp((avgScore / 5.0) * 28, 0, 28) : 12;
    const healthBonus = healthColor === 'GREEN' ? 8 : (healthColor === 'YELLOW' ? 4 : 0);

    if (styleKey === 'compounder') {
      const capBonus = dCap !== null ? clamp((dCap / 5.0) * 9, 0, 9) : 3;
      fundScore = clamp(baseAvgPts + healthBonus + capBonus, 0, 45);
      passStep2 = passStep1 &&
        (avgScore !== null && avgScore >= cfg.minAvgScore) &&
        (healthColor === 'GREEN' || (healthColor === 'YELLOW' && avgScore >= 3.8)) &&
        (dCap === null || dCap >= 3.0);
    } else if (styleKey === 'improving') {
      const deltaBonus = deltaYoY !== null ? clamp(((deltaYoY + 0.2) / 1.2) * 14, 0, 14) : (revG !== null && revG >= 15 ? 7 : 3);
      const upgradeBonus = isHealthUpgraded ? 5 : 0;
      fundScore = clamp((baseAvgPts * 0.85) + (healthBonus * 0.5) + deltaBonus + upgradeBonus, 0, 45);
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
      fundScore = clamp(growPts + r40Pts + revPts + healthBonus, 0, 45);
      passStep2 = passStep1 && (
        (dGrow !== null && dGrow >= 3.5) ||
        (revG !== null && revG >= 15) ||
        (r40 !== null && r40 >= 40)
      );
    }

    // Step 3: Trend & RS Score (0..35) & Gate
    let trendScore = 0;
    if (maBull) trendScore += 15;
    else if (above50 && above200) trendScore += 11;
    else if (above200) trendScore += 6;
    else if (above50) trendScore += 4;
    if (rs !== null) {
      trendScore += clamp((rs / 99) * 20, 0, 20);
    }
    const passStep3 = passStep2 && above200 && (rs === null || rs >= cfg.minRs);

    // Step 4: Valuation & Practical Guardrails (0..20)
    let valScore = 8;
    if (peg !== null && peg > 0) {
      if (peg <= 1.2) valScore += 7;
      else if (peg <= 2.0) valScore += 4;
      else if (peg > 3.5) valScore -= 4;
    } else if (fwdPe !== null && fwdPe > 0) {
      if (fwdPe <= 22) valScore += 6;
      else if (fwdPe <= 35) valScore += 3;
      else if (fwdPe > 60) valScore -= 3;
    }

    const isHealthyZone = dist50 !== null && dist50 >= -3 && dist50 <= 12;
    const isWarmZone = dist50 !== null && dist50 > 12 && dist50 <= 20;
    const isOverextended = dist50 !== null && dist50 > 20;
    if (isHealthyZone) valScore += 5;
    else if (isWarmZone) valScore += 1;
    else if (isOverextended) valScore -= 6;
    valScore = clamp(valScore, 0, 20);

    const refIso = refDateIso || stock.asOfDate || new Date().toISOString().slice(0, 10);
    const daysToEarnings = daysBetweenIso(refIso, stock.nextEarningsDate);
    const isEarningsSoon = daysToEarnings !== null && daysToEarnings >= 0 && daysToEarnings <= 7;

    const totalScore = Math.round(clamp(fundScore + trendScore + valScore, 0, 100) * 10) / 10;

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
    } else if (passStep3 && isHealthyZone && maBull && totalScore >= 65) {
      actionTag = {
        key: 'PRIORITY_BUY',
        label: '🟢 優先關注',
        tone: 'emerald',
        summary: `財報 ${avgScore !== null ? avgScore.toFixed(1) : '—'} 分 (${healthMeta.short}燈) + 多頭排列 + RS ${rs ?? '—'} + 健康買點`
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
      (dist50 === null || (dist50 >= -5 && dist50 <= 15)) &&
      totalScore >= 60
    );

    const reasonParts = [];
    if (avgScore !== null) {
      const deltaTxt = deltaYoY !== null ? ` (${deltaYoY >= 0 ? '▲+' : '▼'}${deltaYoY.toFixed(2)})` : '';
      reasonParts.push(`體質 ${avgScore.toFixed(1)}/5${deltaTxt}`);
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
        isEarningsSoon,
        daysToEarnings,
        landmineReasons,
        totalScore,
        dimensions: {
          fundamental: Math.round(fundScore),
          trendRs: Math.round(trendScore),
          valuationGuard: Math.round(valScore)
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
    const excludeRed = options.excludeRed !== false;
    const strictTrend = options.strictTrend !== false;
    const onlyFocus = Boolean(options.onlyFocus);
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

    const evaluated = [];
    for (const s of rawStocks) {
      if (sectorFilter !== 'ALL' && s.sector !== sectorFilter) continue;
      const ev = this.evaluateStock(s, styleKey, refDate, { excludeRed });
      if (healthFilter !== 'ALL' && ev.sop.healthColor !== healthFilter) continue;
      if (onlyImproving && !ev.sop.isImproving) continue;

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
  }
};

// Register isolated headless module for AI Agent & CLI
agentBridge.registerModule('goodstock-us', {
  description: '好股價美股選股 SOP v2 (S&P 500 + Nasdaq 100)：獨立美股資料、Step 0 大環境、Step 1 健康色排雷、Step 2 五維年報體質與年度變化、Step 3 RS 趨勢與 Step 4 進場護欄',
  actions: {
    runUsSop: (_state, params) => {
      const res = UsGoodStockCore.runUsSop(params || {});
      const mapItem = (s) => ({
        code: s.code,
        name: s.name,
        sector: s.sector,
        price: s.price,
        totalScore: s.sop.totalScore,
        healthColor: s.sop.healthColor,
        prevHealthColor: s.sop.prevHealthColor,
        finAvgScore: s.sop.avgScore,
        finDeltaYoY: s.sop.deltaYoY,
        finDims: s.finHealth?.dims || null,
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
          excludeRed: { type: 'boolean', description: '排除紅燈地雷股，預設 true' },
          strictTrend: { type: 'boolean', description: '是否要求 Step 3 多頭趨勢與 RS 門檻，預設 true' },
          onlyFocus: { type: 'boolean', description: '僅回傳今日優先行動焦點標的' },
          limit: { type: 'number', description: '回傳筆數上限（0 或省略為不限制）' }
        }
      }
    }
  ]
});
