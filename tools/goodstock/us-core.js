/**
 * GoodStock US SOP Core Engine (Completely isolated from Taiwan stock data)
 * - Reads tools/goodstock/us-universe-index.json (S&P 500 + Nasdaq 100)
 * - No hardcoded seed/hot-stock fallback: missing index renders empty state cleanly
 * - Step 0: US Market Regime (SPY, QQQ, VIX, US10Y)
 * - Step 1-4: Landmine filter -> Fundamentals (SEPA / Quality / Rule of 40) -> Trend & RS -> Valuation + Guardrails
 * - Guardrails: 50MA Overextension Check + 7-day Earnings Countdown Radar
 * - Actionable Focus List: Unlimited high-conviction non-overextended, non-earnings-risk candidates
 */

import { agentBridge } from '../../core/agent-bridge.js';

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

export const US_SOP_STYLES = {
  sepa: {
    key: 'sepa',
    label: '🚀 動能成長 (SEPA)',
    desc: '季營收/EPS 加速成長 ＋ 多頭排列 ＋ 高 RS 相對強度',
    minMarketCapB: 2,
    requirePositiveFcf: false,
    maxDebtToEquity: 3.5,
    minRs: 65,
    minRevGrowthPct: 10
  },
  quality: {
    key: 'quality',
    label: '💎 穩健複利 (Quality)',
    desc: '高 ROE / 營益率 ＋ 穩定正自由現金流 ＋ 合理估值',
    minMarketCapB: 5,
    requirePositiveFcf: true,
    maxDebtToEquity: 2.5,
    minRs: 50,
    minRevGrowthPct: 3
  },
  rule40: {
    key: 'rule40',
    label: '⚡ 科技 40 法則 (Rule of 40)',
    desc: '營收 YoY% ＋ FCF 利潤率% ≥ 40% ＋ 趨勢向上',
    minMarketCapB: 2,
    requirePositiveFcf: true,
    maxDebtToEquity: 2.5,
    minRs: 55,
    minRuleOf40: 40
  }
};

export const UsGoodStockCore = {
  _universeIndex: null,
  _loadingPromise: null,
  _loadError: null,

  setUniverseIndex(payload) {
    this._universeIndex = payload && Array.isArray(payload.stocks) ? payload : null;
    this._loadError = null;
  },

  clearUniverseIndex() {
    this._universeIndex = null;
    this._loadingPromise = null;
    this._loadError = null;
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
        baselines: null,
        marketRegime: null
      };
    }
    return {
      loaded: true,
      loadError: null,
      asOfDate: idx.asOfDate || null,
      generatedAt: idx.generatedAt || null,
      benchmark: idx.benchmark || 'SPY',
      universeSource: idx.universeSource || 'S&P 500 + Nasdaq 100',
      count: Array.isArray(idx.stocks) ? idx.stocks.length : 0,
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
   * Evaluate a single US stock under the chosen SOP style and reference date.
   */
  evaluateStock(stock, styleKey = 'sepa', refDateIso = null) {
    const cfg = US_SOP_STYLES[styleKey] || US_SOP_STYLES.sepa;
    const mcap = toNum(stock.marketCapB);
    const revG = toNum(stock.revenueGrowthPct);
    const epsG = toNum(stock.earningsGrowthPct);
    const roe = toNum(stock.roePct);
    const opM = toNum(stock.operatingMarginPct);
    const fcfM = toNum(stock.fcfMarginPct);
    const r40 = toNum(stock.ruleOf40);
    const fwdPe = toNum(stock.forwardPe);
    const peg = toNum(stock.pegRatio);
    const d2e = toNum(stock.debtToEquity);
    const rs = toNum(stock.rsRating);
    const dist50 = toNum(stock.distMa50Pct);
    const dd52 = toNum(stock.drawdown52wPct);
    const above50 = Boolean(stock.aboveMa50);
    const above200 = Boolean(stock.aboveMa200);
    const maBull = Boolean(stock.maBullishAligned);
    const isFinancial = /financial/i.test(String(stock.sector || ''));

    // Step 1: Landmine / Liquidity Gatekeeper
    const landmineReasons = [];
    if (mcap !== null && mcap < cfg.minMarketCapB) {
      landmineReasons.push(`市值 < $${cfg.minMarketCapB}B`);
    }
    if (cfg.requirePositiveFcf && fcfM !== null && fcfM <= 0) {
      landmineReasons.push('自由現金流為負');
    }
    if (!isFinancial && d2e !== null && d2e > cfg.maxDebtToEquity) {
      landmineReasons.push(`負債權益比過高 (${d2e.toFixed(1)}x)`);
    }
    if (revG !== null && revG < -10) {
      landmineReasons.push(`營收衰退 (${revG.toFixed(1)}%)`);
    }
    const passStep1 = landmineReasons.length === 0;

    // Step 2: Fundamental Score (0..45) & Gate
    let fundScore = 0;
    let passStep2 = false;
    if (styleKey === 'sepa') {
      const sRev = revG !== null ? clamp(((revG + 5) / 40) * 18, 0, 18) : 6;
      const sEps = epsG !== null ? clamp(((epsG + 5) / 50) * 15, 0, 15) : 5;
      const sOp = opM !== null ? clamp((opM / 30) * 7, 0, 7) : 2;
      const sFcf = fcfM !== null ? clamp((fcfM / 25) * 5, 0, 5) : 2;
      fundScore = sRev + sEps + sOp + sFcf;
      passStep2 = passStep1 && (
        (revG !== null && revG >= cfg.minRevGrowthPct) ||
        (epsG !== null && epsG >= 15)
      );
    } else if (styleKey === 'quality') {
      const sRoe = roe !== null ? clamp((roe / 30) * 15, 0, 15) : 5;
      const sOp = opM !== null ? clamp((opM / 30) * 12, 0, 12) : 4;
      const sFcf = fcfM !== null ? clamp((fcfM / 25) * 10, 0, 10) : 3;
      const sRev = revG !== null ? clamp(((revG + 5) / 25) * 8, 0, 8) : 3;
      fundScore = sRoe + sOp + sFcf + sRev;
      passStep2 = passStep1 &&
        (roe === null || roe >= 12) &&
        (opM === null || opM >= 10) &&
        (revG === null || revG >= cfg.minRevGrowthPct);
    } else {
      // rule40
      const sR40 = r40 !== null ? clamp((r40 / 65) * 26, 0, 26) : 0;
      const sRev = revG !== null ? clamp((revG / 35) * 11, 0, 11) : 0;
      const sFcf = fcfM !== null ? clamp((fcfM / 30) * 8, 0, 8) : 0;
      fundScore = sR40 + sRev + sFcf;
      passStep2 = passStep1 && r40 !== null && r40 >= cfg.minRuleOf40;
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

    // 50MA Extension Guardrail
    const isHealthyZone = dist50 !== null && dist50 >= -3 && dist50 <= 12;
    const isWarmZone = dist50 !== null && dist50 > 12 && dist50 <= 20;
    const isOverextended = dist50 !== null && dist50 > 20;
    if (isHealthyZone) valScore += 5;
    else if (isWarmZone) valScore += 1;
    else if (isOverextended) valScore -= 6;
    valScore = clamp(valScore, 0, 20);

    // 7-Day Earnings Countdown Radar
    const refIso = refDateIso || stock.asOfDate || new Date().toISOString().slice(0, 10);
    const daysToEarnings = daysBetweenIso(refIso, stock.nextEarningsDate);
    const isEarningsSoon = daysToEarnings !== null && daysToEarnings >= 0 && daysToEarnings <= 7;

    const totalScore = Math.round(clamp(fundScore + trendScore + valScore, 0, 100) * 10) / 10;

    // Actionable Tag & Guardrail Flags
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
        summary: `多頭排列 + RS ${rs ?? '—'} + 距 50MA ${dist50 >= 0 ? '+' : ''}${dist50.toFixed(1)}% 健康買點區`
      };
    } else if (passStep3 && above50 && (dist50 === null || dist50 <= 15) && totalScore >= 55) {
      actionTag = {
        key: 'PULLBACK_WATCH',
        label: '🔵 回測觀察',
        tone: 'blue',
        summary: '基本面與趨勢合格，可列入觀察清單分批佈局'
      };
    } else {
      actionTag = {
        key: 'WATCH',
        label: '⚪ 追蹤觀察',
        tone: 'muted',
        summary: '部分條件尚未完全到位，持續追蹤'
      };
    }

    // Unlimited Actionable Focus qualification:
    // Must pass Step 1-3, not overextended (dist50 <= 15% and >= -5%), not within 7-day earnings window, above 50MA & 200MA, score >= 60
    const isActionableFocus = Boolean(
      passStep3 &&
      above50 &&
      above200 &&
      !isEarningsSoon &&
      !isOverextended &&
      (dist50 === null || (dist50 >= -5 && dist50 <= 15)) &&
      totalScore >= 60
    );

    // Concise 3-second plain-language reason
    const reasonParts = [];
    if (styleKey === 'rule40' && r40 !== null) reasonParts.push(`Rule40 ${r40.toFixed(0)}%`);
    if (revG !== null) reasonParts.push(`營收 ${revG >= 0 ? '+' : ''}${revG.toFixed(0)}%`);
    if (epsG !== null && styleKey === 'sepa') reasonParts.push(`EPS ${epsG >= 0 ? '+' : ''}${epsG.toFixed(0)}%`);
    if (roe !== null && styleKey === 'quality') reasonParts.push(`ROE ${roe.toFixed(0)}%`);
    if (rs !== null) reasonParts.push(`RS ${rs}`);
    if (dist50 !== null) {
      const zoneTxt = isHealthyZone ? '健康買點' : (isOverextended ? '乖離過熱' : '距50MA');
      reasonParts.push(`${zoneTxt} ${dist50 >= 0 ? '+' : ''}${dist50.toFixed(1)}%`);
    }
    if (dd52 !== null && dd52 >= -10) {
      reasonParts.push(`距52W高 ${dd52.toFixed(1)}%`);
    }

    return {
      ...stock,
      sop: {
        style: styleKey,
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
   * Run full US 4-Step SOP funnel across the loaded US universe.
   */
  runUsSop(options = {}) {
    const styleKey = US_SOP_STYLES[options.style] ? options.style : 'sepa';
    const sectorFilter = options.sector || 'ALL';
    const strictTrend = options.strictTrend !== false; // default true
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
      const ev = this.evaluateStock(s, styleKey, refDate);
      if (ev.sop.passStep1) step1Safe += 1;
      if (ev.sop.passStep2) step2Fundamental += 1;
      if (ev.sop.passStep3) step3TrendRs += 1;
      evaluated.push(ev);
    }

    // Sort by totalScore desc, then rsRating desc, then marketCapB desc
    evaluated.sort((a, b) =>
      (b.sop.totalScore - a.sop.totalScore) ||
      ((b.rsRating || 0) - (a.rsRating || 0)) ||
      ((b.marketCapB || 0) - (a.marketCapB || 0))
    );

    // Unlimited actionable focus items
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
  }
};

// Register isolated headless module for AI Agent & CLI
agentBridge.registerModule('goodstock-us', {
  description: '好股價美股選股 SOP (S&P 500 + Nasdaq 100)：獨立美股資料與 Step 0 大環境 + Step 1~4 漏斗 + 50MA 乖離防呆 + 財報日雷達',
  actions: {
    runUsSop: (_state, params) => {
      const res = UsGoodStockCore.runUsSop(params || {});
      return {
        loaded: res.loaded,
        asOfDate: res.meta.asOfDate,
        benchmark: res.meta.benchmark,
        style: res.style,
        marketRegime: res.marketRegime,
        funnel: res.funnel,
        focusCount: res.focusItems.length,
        focusItems: res.focusItems.map((s) => ({
          code: s.code,
          name: s.name,
          sector: s.sector,
          price: s.price,
          totalScore: s.sop.totalScore,
          rsRating: s.rsRating,
          distMa50Pct: s.distMa50Pct,
          revenueGrowthPct: s.revenueGrowthPct,
          ruleOf40: s.ruleOf40,
          forwardPe: s.forwardPe,
          nextEarningsDate: s.nextEarningsDate,
          actionTag: s.sop.actionTag.label,
          summaryReason: s.sop.summaryReason
        })),
        itemsCount: res.items.length,
        items: res.items.map((s) => ({
          code: s.code,
          name: s.name,
          sector: s.sector,
          price: s.price,
          totalScore: s.sop.totalScore,
          rsRating: s.rsRating,
          distMa50Pct: s.distMa50Pct,
          revenueGrowthPct: s.revenueGrowthPct,
          earningsGrowthPct: s.earningsGrowthPct,
          ruleOf40: s.ruleOf40,
          forwardPe: s.forwardPe,
          pegRatio: s.pegRatio,
          nextEarningsDate: s.nextEarningsDate,
          actionTag: s.sop.actionTag.label,
          summaryReason: s.sop.summaryReason
        }))
      };
    }
  },
  schemas: [
    {
      name: 'runUsSop',
      description: '執行美股四步選股 SOP（含 Step 0 大環境、50MA 乖離防呆、財報日倒數、無上限優先行動焦點）',
      parameters: {
        type: 'object',
        properties: {
          style: { type: 'string', enum: ['sepa', 'quality', 'rule40'], description: '風格：sepa(動能成長) / quality(穩健複利) / rule40(科技40法則)' },
          sector: { type: 'string', description: '產業過濾，預設 ALL' },
          strictTrend: { type: 'boolean', description: '是否要求 Step 3 多頭趨勢與 RS 門檻，預設 true' },
          onlyFocus: { type: 'boolean', description: '僅回傳今日優先行動焦點標的' },
          limit: { type: 'number', description: '回傳筆數上限（0 或省略為不限制）' }
        }
      }
    }
  ]
});
