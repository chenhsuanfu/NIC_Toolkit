/**
 * GoodStock Time Machine & Financial-Price Consistency Engine (TW + US)
 * Pure functions, zero DOM/network side effects, safe degradation on partial data.
 *
 * Core principles:
 * 1. Point-in-Time (no look-ahead): events are anchored to announcement date (or TW statutory deadline).
 * 2. Plain-language verification: "財報從幾分進步到幾分 → 股價從多少變到多少 → 一致性評分 (0-100)".
 * 3. Taiwan Monthly Revenue Time Machine: truncate at cutoffYm, estimate remaining months, back-calc full-year YoY%.
 */

const toFinite = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const QUADRANT_META = {
  aligned: {
    key: 'aligned',
    icon: '🟢',
    label: '同向共振',
    tone: 'emerald',
    desc: '財報體質變化與後續股價方向一致（基本面主導）'
  },
  lagging: {
    key: 'lagging',
    icon: '🟡',
    label: '尚未反應',
    tone: 'amber',
    desc: '財報明顯進步，但股價尚未反映或僅小幅震盪（潛在觀察機會）'
  },
  leading: {
    key: 'leading',
    icon: '🟠',
    label: '題材／提早反應',
    tone: 'amber',
    desc: '財報持平或轉弱，但股價已先行上漲（留意預期過高或題材炒作）'
  },
  divergent: {
    key: 'divergent',
    icon: '🔴',
    label: '明顯背離',
    tone: 'rose',
    desc: '財報變化與股價走勢強烈相反（利多出盡或籌碼/題材主導）'
  },
  pending: {
    key: 'pending',
    icon: '⚪',
    label: '資料不足',
    tone: 'muted',
    desc: '缺少對應歷史股價或前一期評分，暫無法判定'
  }
};

export const HORIZON_OPTIONS = [
  { key: 'T60', label: 'T+60 交易日 (約1季)', short: 'T+60', retField: 'retT60', priceField: 'priceT60', excessField: 'excessT60' },
  { key: 'T20', label: 'T+20 交易日 (約1月)', short: 'T+20', retField: 'retT20', priceField: 'priceT20', excessField: 'excessT20' },
  { key: 'T5', label: 'T+5 交易日 (短線)', short: 'T+5', retField: 'retT5', priceField: 'priceT5', excessField: 'excessT5' }
];

export const SOP_SIGNAL_META = {
  bullish: {
    key: 'bullish',
    icon: '🟢',
    label: '偏多訊號',
    tone: 'emerald',
    desc: '財報體質達偏多門檻（後續報酬 > 0% 計為做多命中）'
  },
  bearish: {
    key: 'bearish',
    icon: '🔴',
    label: '偏空警戒',
    tone: 'rose',
    desc: '財報體質落入警戒門檻（後續報酬 <= 0% 計為避險命中）'
  },
  neutral: {
    key: 'neutral',
    icon: '⚪',
    label: '中性觀察',
    tone: 'muted',
    desc: '介於多空門檻之間，僅作對照基準不計入多空勝率'
  },
  pending: {
    key: 'pending',
    icon: '—',
    label: '資料不足',
    tone: 'muted',
    desc: '缺少該期財報分數，暫無法判定 SOP 訊號'
  }
};

export const DEFAULT_SOP_PARAMS = {
  TW: {
    bullishMinScore: 3.0,
    bullishMinDelta: -0.5,
    bearishMaxScore: 1.8,
    bearishMaxDelta: 0.5,
    minSampleWarning: 4
  },
  US: {
    bullishMinScore: 3.5,
    bullishMinDelta: -0.5,
    requireGreenForBullish: true,
    bearishMaxScore: 2.2,
    treatRedAsBearish: true,
    minSampleWarning: 4
  }
};

export const SOP_PARAM_BOUNDS = {
  TW: {
    bullishMinScore: { min: 2.0, max: 3.8, step: 0.1, desc: '台股偏多最低六大指標均分 (0~4)' },
    bullishMinDelta: { min: -0.5, max: 1.0, step: 0.05, desc: '台股偏多最低分數季變化（0 表示不限轉強）' },
    bearishMaxScore: { min: 0.5, max: 2.5, step: 0.1, desc: '台股偏空警戒最高均分 (0~4)' },
    bearishMaxDelta: { min: -1.0, max: 0.5, step: 0.05, desc: '台股偏空最高分數季變化' },
    minSampleWarning: { min: 2, max: 12, step: 1, desc: '個股低信心度警示樣本數門檻' }
  },
  US: {
    bullishMinScore: { min: 2.5, max: 4.5, step: 0.1, desc: '美股偏多最低五維年報均分 (0~5)' },
    bullishMinDelta: { min: -0.5, max: 1.0, step: 0.05, desc: '美股偏多最低年度分數變化（0 表示不限轉強）' },
    requireGreenForBullish: { type: 'boolean', desc: '美股偏多是否要求健康燈號為 GREEN' },
    bearishMaxScore: { min: 1.0, max: 3.0, step: 0.1, desc: '美股偏空警戒最高五維均分 (0~5)' },
    treatRedAsBearish: { type: 'boolean', desc: '美股健康燈號為 RED 時是否直接歸類為偏空警戒' },
    minSampleWarning: { min: 2, max: 10, step: 1, desc: '個股低信心度警示樣本數門檻' }
  }
};

/**
 * Return AI-friendly parameter schema (defaults + guardrails) for a given market.
 */
export function getSopCalibrationSchema(market = 'TW') {
  const mkt = String(market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  return {
    market: mkt,
    defaults: { ...DEFAULT_SOP_PARAMS[mkt] },
    bounds: JSON.parse(JSON.stringify(SOP_PARAM_BOUNDS[mkt]))
  };
}

/**
 * Validate and clamp SOP parameters against market-specific guardrails.
 */
export function normalizeSopParams(market = 'TW', overrides = {}) {
  const mkt = String(market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const defaults = DEFAULT_SOP_PARAMS[mkt];
  const bounds = SOP_PARAM_BOUNDS[mkt];
  const src = (overrides && typeof overrides === 'object') ? overrides : {};
  const params = { ...defaults };
  const clampedFields = [];

  for (const [key, spec] of Object.entries(bounds)) {
    if (src[key] === undefined || src[key] === null) continue;
    if (spec.type === 'boolean') {
      params[key] = Boolean(src[key]);
      continue;
    }
    const raw = toFinite(src[key]);
    if (raw === null) continue;
    const clamped = round2(clamp(raw, spec.min, spec.max));
    if (clamped !== round2(raw)) {
      clampedFields.push({ field: key, requested: raw, applied: clamped, min: spec.min, max: spec.max });
    }
    params[key] = spec.step === 1 ? Math.round(clamped) : clamped;
  }

  // Enforce non-overlapping bullish/bearish threshold invariant
  if (params.bearishMaxScore >= params.bullishMinScore - 0.2) {
    const adjusted = round2(Math.max(bounds.bearishMaxScore.min, params.bullishMinScore - 0.2));
    clampedFields.push({
      field: 'bearishMaxScore',
      requested: params.bearishMaxScore,
      applied: adjusted,
      reason: 'must_be_below_bullishMinScore'
    });
    params.bearishMaxScore = adjusted;
  }

  return { market: mkt, params, clampedFields };
}

/**
 * Classify a single Time Machine event into bullish / bearish / neutral / pending
 * based on market-specific SOP parameters.
 */
export function classifySopSignal(event, market = 'TW', sopParams = null) {
  const mkt = String(market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const params = sopParams && typeof sopParams === 'object'
    ? sopParams
    : DEFAULT_SOP_PARAMS[mkt];

  const currScore = toFinite(event?.currScore);
  const scoreDelta = toFinite(event?.scoreDelta);
  const healthColor = event?.healthColor ? String(event.healthColor).toUpperCase() : null;

  if (currScore === null && !(mkt === 'US' && params.treatRedAsBearish && healthColor === 'RED')) {
    return SOP_SIGNAL_META.pending;
  }

  if (mkt === 'US') {
    if (params.treatRedAsBearish && healthColor === 'RED') {
      return SOP_SIGNAL_META.bearish;
    }
    if (currScore !== null && currScore <= params.bearishMaxScore) {
      return SOP_SIGNAL_META.bearish;
    }
    const greenOk = !params.requireGreenForBullish || !healthColor || healthColor === 'GREEN';
    const deltaOk = scoreDelta === null ? (params.bullishMinDelta <= 0) : (scoreDelta >= params.bullishMinDelta);
    if (currScore !== null && currScore >= params.bullishMinScore && greenOk && deltaOk) {
      return SOP_SIGNAL_META.bullish;
    }
    return SOP_SIGNAL_META.neutral;
  }

  // TW
  const bearDeltaOk = scoreDelta === null ? (params.bearishMaxDelta >= 0) : (scoreDelta <= params.bearishMaxDelta);
  if (currScore !== null && currScore <= params.bearishMaxScore && bearDeltaOk) {
    return SOP_SIGNAL_META.bearish;
  }
  const bullDeltaOk = scoreDelta === null ? (params.bullishMinDelta <= 0) : (scoreDelta >= params.bullishMinDelta);
  if (currScore !== null && currScore >= params.bullishMinScore && bullDeltaOk) {
    return SOP_SIGNAL_META.bullish;
  }
  return SOP_SIGNAL_META.neutral;
}

/**
 * Taiwan statutory latest financial statement disclosure dates.
 * Q1 -> YYYY-05-15, Q2 -> YYYY-08-14, Q3 -> YYYY-11-14, Q4 -> (YYYY+1)-03-31
 */
export function getTwQuarterAnnounceDate(qStr) {
  const m = /^(\d{4})Q([1-4])$/.exec(String(qStr || '').trim().toUpperCase());
  if (!m) return null;
  const y = Number(m[1]);
  const q = Number(m[2]);
  if (q === 1) return `${y}-05-15`;
  if (q === 2) return `${y}-08-14`;
  if (q === 3) return `${y}-11-14`;
  return `${y + 1}-03-31`;
}

/**
 * Classify a single reporting event into one of the 4 plain-language quadrants.
 */
export function classifyEventConsistency(scoreDelta, priceChangePct, opts = {}) {
  const ds = toFinite(scoreDelta);
  const dp = toFinite(priceChangePct);
  if (ds === null || dp === null) return QUADRANT_META.pending;

  const scoreThresh = toFinite(opts.scoreThresh) ?? 0.2;
  const priceThresh = toFinite(opts.priceThresh) ?? 3.0;
  const divergeThresh = toFinite(opts.divergeThresh) ?? 8.0;

  const scoreUp = ds >= scoreThresh;
  const scoreDown = ds <= -scoreThresh;
  const scoreFlat = !scoreUp && !scoreDown;

  const priceUp = dp >= priceThresh;
  const priceDown = dp <= -priceThresh;
  const priceFlat = !priceUp && !priceDown;

  // Strong opposite moves -> divergent
  if ((scoreUp && dp <= -divergeThresh) || (scoreDown && dp >= divergeThresh)) {
    return QUADRANT_META.divergent;
  }

  // Same direction (or both flat) -> aligned
  if ((scoreUp && priceUp) || (scoreDown && priceDown) || (scoreFlat && priceFlat)) {
    return QUADRANT_META.aligned;
  }

  // Financial improved, price hasn't followed yet
  if (scoreUp && !priceUp) {
    return QUADRANT_META.lagging;
  }

  // Price rose while financials flat/down
  if (!scoreUp && priceUp) {
    return QUADRANT_META.leading;
  }

  // Financial flat/down while price dropped moderately -> mostly aligned/lagging
  if (scoreFlat && priceDown) {
    return dp <= -divergeThresh ? QUADRANT_META.divergent : QUADRANT_META.lagging;
  }

  // Financial down while price flat
  if (scoreDown && priceFlat) {
    return QUADRANT_META.leading;
  }

  return QUADRANT_META.pending;
}

function pearsonCorr(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const vx = xs[i] - mx;
    const vy = ys[i] - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  if (dx <= 1e-9 || dy <= 1e-9) return null;
  return num / Math.sqrt(dx * dy);
}

export function getConsistencyGrade(score) {
  const s = toFinite(score);
  if (s === null) {
    return { label: '資料不足', tone: 'muted', desc: '有效歷史對照不足 2 期，暫不評分' };
  }
  if (s >= 80) {
    return { label: '高度一致（基本面主導）', tone: 'emerald', desc: '股價高度呼應財報體質變化，適合依好股價 SOP 追蹤' };
  }
  if (s >= 55) {
    return { label: '中度一致（基本面參考）', tone: 'amber', desc: '多數期間與財報同向，偶有提早反應或短線背離' };
  }
  return { label: '低一致性（題材／籌碼主導）', tone: 'rose', desc: '股價常與財報方向背離，進場需更重視趨勢與停損' };
}

/**
 * Normalize eventBacktest records + financial score series into a unified Time Machine report.
 *
 * @param {object} stock - TW or US stock object
 * @param {object} opts
 *   - market: 'TW' | 'US'
 *   - horizon: 'T60' | 'T20' | 'T5' (default 'T60')
 *   - twScoreSeries: optional [{ period, score }] computed by GoodStockCore
 */
export function evaluateTimeMachine(stock, opts = {}) {
  const market = String(opts.market || 'TW').toUpperCase();
  const horizonCfg = HORIZON_OPTIONS.find((h) => h.key === opts.horizon) || HORIZON_OPTIONS[0];
  const rawBacktest = Array.isArray(stock?.eventBacktest) ? stock.eventBacktest : [];
  const btByPeriod = new Map();
  for (const row of rawBacktest) {
    if (row && row.period) btByPeriod.set(String(row.period), row);
  }

  const events = [];

  if (market === 'US') {
    const history = Array.isArray(stock?.finHealth?.yearlyHistory) ? stock.finHealth.yearlyHistory : [];
    // history is usually newest-first (e.g. [2025, 2024, 2023, 2022]); sort ascending by fy
    const asc = [...history]
      .filter((r) => r && r.fy !== undefined && r.fy !== null)
      .sort((a, b) => Number(a.fy) - Number(b.fy));

    // Also include any quarterly earnings events in eventBacktest that are not FY rows
    const fyEvents = [];
    for (let i = 0; i < asc.length; i++) {
      const cur = asc[i];
      const prev = i > 0 ? asc[i - 1] : null;
      const periodKey = `FY${cur.fy}`;
      const bt = btByPeriod.get(periodKey) || btByPeriod.get(String(cur.fy)) || null;
      const currScore = toFinite(cur.avgScore);
      const prevScore = prev ? toFinite(prev.avgScore) : null;
      const scoreDelta = (currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : null;

      const priceT0 = toFinite(bt?.priceAtT0);
      const priceTarget = toFinite(bt?.[horizonCfg.priceField]);
      const retPct = toFinite(bt?.[horizonCfg.retField]);
      const excessPct = toFinite(bt?.[horizonCfg.excessField]);
      const quadrant = classifyEventConsistency(scoreDelta, retPct, { scoreThresh: 0.2, priceThresh: 3.0, divergeThresh: 8.0 });

      fyEvents.push({
        period: periodKey,
        announceDate: bt?.announceDate || `${Number(cur.fy) + 1}-02-28`,
        prevScore,
        currScore,
        scoreDelta,
        healthColor: cur.healthColor || null,
        prevHealthColor: prev?.healthColor || null,
        priceT0,
        priceTarget,
        priceChangePct: retPct,
        excessPct,
        retT5: toFinite(bt?.retT5),
        retT20: toFinite(bt?.retT20),
        retT60: toFinite(bt?.retT60),
        priceT5: toFinite(bt?.priceT5),
        priceT20: toFinite(bt?.priceT20),
        priceT60: toFinite(bt?.priceT60),
        quadrant
      });
    }

    // If yearlyHistory is empty, fall back to raw eventBacktest rows directly
    if (fyEvents.length > 0) {
      events.push(...fyEvents);
    } else {
      for (const bt of rawBacktest) {
        const currScore = toFinite(bt.currScore);
        const prevScore = toFinite(bt.prevScore);
        const scoreDelta = toFinite(bt.scoreDelta) ?? ((currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : null);
        const retPct = toFinite(bt[horizonCfg.retField]);
        events.push({
          period: String(bt.period || ''),
          announceDate: bt.announceDate || '',
          prevScore,
          currScore,
          scoreDelta,
          priceT0: toFinite(bt.priceAtT0),
          priceTarget: toFinite(bt[horizonCfg.priceField]),
          priceChangePct: retPct,
          excessPct: toFinite(bt[horizonCfg.excessField]),
          retT5: toFinite(bt.retT5),
          retT20: toFinite(bt.retT20),
          retT60: toFinite(bt.retT60),
          priceT5: toFinite(bt.priceT5),
          priceT20: toFinite(bt.priceT20),
          priceT60: toFinite(bt.priceT60),
          quadrant: classifyEventConsistency(scoreDelta, retPct)
        });
      }
    }
  } else {
    // TW: pair quarterly score series with eventBacktest by quarter key (e.g. '2025Q3')
    const scoreSeries = Array.isArray(opts.twScoreSeries) ? opts.twScoreSeries : [];
    const scoreByQ = new Map(scoreSeries.map((x) => [String(x.period), toFinite(x.score)]));
    const quarters = Array.isArray(stock?.quarters) ? stock.quarters : [];
    const qKeys = quarters.length
      ? quarters.map((q) => String(q.q))
      : rawBacktest.map((r) => String(r.period));

    const uniqueQs = [...new Set(qKeys)].sort();
    for (let i = 0; i < uniqueQs.length; i++) {
      const q = uniqueQs[i];
      const prevQ = i > 0 ? uniqueQs[i - 1] : null;
      const bt = btByPeriod.get(q) || null;
      const currScore = scoreByQ.has(q) ? scoreByQ.get(q) : toFinite(bt?.currScore);
      const prevScore = (prevQ && scoreByQ.has(prevQ)) ? scoreByQ.get(prevQ) : toFinite(bt?.prevScore);
      const scoreDelta = (currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : toFinite(bt?.scoreDelta);

      const priceT0 = toFinite(bt?.priceAtT0);
      const priceTarget = toFinite(bt?.[horizonCfg.priceField]);
      const retPct = toFinite(bt?.[horizonCfg.retField]);
      const excessPct = toFinite(bt?.[horizonCfg.excessField]);
      const quadrant = classifyEventConsistency(scoreDelta, retPct, { scoreThresh: 0.2, priceThresh: 3.0, divergeThresh: 8.0 });

      events.push({
        period: q,
        announceDate: bt?.announceDate || getTwQuarterAnnounceDate(q) || '',
        prevScore,
        currScore,
        scoreDelta,
        priceT0,
        priceTarget,
        priceChangePct: retPct,
        excessPct,
        retT5: toFinite(bt?.retT5),
        retT20: toFinite(bt?.retT20),
        retT60: toFinite(bt?.retT60),
        priceT5: toFinite(bt?.priceT5),
        priceT20: toFinite(bt?.priceT20),
        priceT60: toFinite(bt?.priceT60),
        quadrant
      });
    }
  }

  // Compute overall 0-100 Consistency Score from valid paired events
  const validEvents = events.filter((e) => e.scoreDelta !== null && e.priceChangePct !== null);
  let consistencyScore = null;
  let alignedCount = 0;
  let laggingCount = 0;
  let leadingCount = 0;
  let divergentCount = 0;

  for (const e of validEvents) {
    if (e.quadrant.key === 'aligned') alignedCount++;
    else if (e.quadrant.key === 'lagging') laggingCount++;
    else if (e.quadrant.key === 'leading') leadingCount++;
    else if (e.quadrant.key === 'divergent') divergentCount++;
  }

  if (validEvents.length >= 2) {
    const dirPoints = validEvents.reduce((sum, e) => {
      if (e.quadrant.key === 'aligned') return sum + 100;
      if (e.quadrant.key === 'lagging' || e.quadrant.key === 'leading') return sum + 55;
      return sum + 10;
    }, 0) / validEvents.length;

    const corr = pearsonCorr(
      validEvents.map((e) => e.scoreDelta),
      validEvents.map((e) => e.priceChangePct)
    );
    if (corr !== null) {
      const corrScore = ((corr + 1) / 2) * 100; // map [-1, 1] -> [0, 100]
      consistencyScore = Math.round(clamp(dirPoints * 0.75 + corrScore * 0.25, 0, 100));
    } else {
      consistencyScore = Math.round(clamp(dirPoints, 0, 100));
    }
  }

  const grade = getConsistencyGrade(consistencyScore);
  const eventsDesc = [...events].reverse();
  const nextEarnings = getNextEarningsInfo(stock, market, opts.now ? new Date(opts.now) : new Date());

  return {
    market,
    horizon: horizonCfg,
    consistencyScore,
    grade,
    validCount: validEvents.length,
    totalCount: events.length,
    counts: { aligned: alignedCount, lagging: laggingCount, leading: leadingCount, divergent: divergentCount },
    events: eventsDesc,
    nextEarnings,
    hasPriceBacktest: rawBacktest.length > 0
  };
}

/**
 * Compute next financial report / earnings countdown for both TW & US stocks (zero extra API calls).
 */
export function getNextEarningsInfo(stock, market = 'TW', now = new Date()) {
  const mkt = String(market || 'TW').toUpperCase();
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());

  if (mkt === 'US') {
    const raw = String(stock?.nextEarningsDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      return {
        market: 'US',
        periodLabel: '下季財報',
        dateStr: null,
        daysLeft: null,
        isImminent: false,
        statusText: '尚未公告／待更新',
        secondaryText: null
      };
    }
    const [y, m, d] = raw.split('-').map(Number);
    const targetUtc = Date.UTC(y, m - 1, d);
    const daysLeft = Math.round((targetUtc - todayUtc) / 86400000);
    if (daysLeft < 0) {
      return {
        market: 'US',
        periodLabel: '下季財報',
        dateStr: raw,
        daysLeft,
        isImminent: false,
        statusText: `前次預定 ${raw}（待更新下次日期）`,
        secondaryText: null
      };
    }
    const isImminent = daysLeft <= 7;
    return {
      market: 'US',
      periodLabel: '下季財報',
      dateStr: raw,
      daysLeft,
      isImminent,
      statusText: daysLeft === 0 ? '今日公布！留意盤後波動' : `倒數 ${daysLeft} 天${isImminent ? '（財報波動警戒）' : ''}`,
      secondaryText: null
    };
  }

  // TW: Statutory quarterly deadlines (3/31, 5/15, 8/14, 11/14) & monthly revenue (10th)
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();

  const qSchedule = [
    { q: `${y - 1}Q4`, due: Date.UTC(y, 2, 31), dateStr: `${y}-03-31` },
    { q: `${y}Q1`, due: Date.UTC(y, 4, 15), dateStr: `${y}-05-15` },
    { q: `${y}Q2`, due: Date.UTC(y, 7, 14), dateStr: `${y}-08-14` },
    { q: `${y}Q3`, due: Date.UTC(y, 10, 14), dateStr: `${y}-11-14` },
    { q: `${y}Q4`, due: Date.UTC(y + 1, 2, 31), dateStr: `${y + 1}-03-31` }
  ];
  let nextQ = qSchedule[qSchedule.length - 1];
  for (const item of qSchedule) {
    if (item.due >= todayUtc) {
      nextQ = item;
      break;
    }
  }
  const qDaysLeft = Math.max(0, Math.round((nextQ.due - todayUtc) / 86400000));

  const nextRevDue = d <= 10 ? Date.UTC(y, m - 1, 10) : Date.UTC(y, m, 10);
  const nextRevDate = new Date(nextRevDue);
  const nextRevStr = `${nextRevDate.getUTCFullYear()}-${String(nextRevDate.getUTCMonth() + 1).padStart(2, '0')}-10`;
  const revDaysLeft = Math.max(0, Math.round((nextRevDue - todayUtc) / 86400000));

  const isImminent = qDaysLeft <= 7;
  return {
    market: 'TW',
    periodLabel: `${nextQ.q} 季報`,
    dateStr: nextQ.dateStr,
    daysLeft: qDaysLeft,
    isImminent,
    statusText: qDaysLeft === 0 ? '今日法定截止' : `法定截止倒數 ${qDaysLeft} 天${isImminent ? '（即將公布）' : ''}`,
    secondaryText: `下次月營收：${nextRevStr} 前（剩 ${revDaysLeft} 天）`,
    nextRevDateStr: nextRevStr,
    revDaysLeft
  };
}

/**
 * Taiwan Monthly Revenue Time Machine (truncate at cutoffYm, estimate remaining months of target year).
 * Mirrors the interactive revenue simulation workflow:
 * - Select cutoffYm (e.g. '2026-09'): months <= cutoffYm show actuals, months > cutoffYm become editable estimates.
 * - Optional forecastYoYPct fills unedited future months as: prevYearSameMonth * (1 + forecastYoYPct / 100).
 * - Back-calculates full-year total revenue and implied full-year YoY%.
 */
export function buildTwRevenueTimeMachine(stock, cutoffYm = null, opts = {}) {
  const rawList = Array.isArray(stock?.monthlyRevenues) ? stock.monthlyRevenues : [];
  const byYm = new Map();
  for (const r of rawList) {
    const ym = String(r?.ym || r?.month || '').slice(0, 7).replace('/', '-');
    if (/^\d{4}-\d{2}$/.test(ym)) {
      byYm.set(ym, {
        ym,
        revM: toFinite(r.revM) ?? 0,
        mom: toFinite(r.mom),
        yoy: toFinite(r.yoy),
        cumYoY: toFinite(r.cumYoY)
      });
    }
  }

  const sortedYms = [...byYm.keys()].sort();
  if (!sortedYms.length) {
    return {
      availableCutoffs: [],
      cutoffYm: '',
      targetYear: null,
      prevYear: null,
      prevYearTotalM: null,
      publishedCount: 0,
      estimatedCount: 0,
      missingCount: 0,
      publishedTotalM: 0,
      combinedTotalM: 0,
      impliedFullYearYoYPct: null,
      rows: []
    };
  }

  const effectiveCutoff = (cutoffYm && byYm.has(cutoffYm))
    ? cutoffYm
    : sortedYms[sortedYms.length - 1];

  const targetYear = Number(effectiveCutoff.slice(0, 4));
  const cutoffMonth = Number(effectiveCutoff.slice(5, 7));
  const prevYear = targetYear - 1;

  const manualForecasts = (opts.manualForecasts && typeof opts.manualForecasts === 'object')
    ? opts.manualForecasts
    : {};
  const autoYoY = toFinite(opts.forecastYoYPct);

  // Prior year full-year sum (if all 12 months exist, or partial sum flag)
  let prevYearMonthsFound = 0;
  let prevYearSum = 0;
  for (let m = 1; m <= 12; m++) {
    const k = `${prevYear}-${String(m).padStart(2, '0')}`;
    if (byYm.has(k)) {
      prevYearMonthsFound++;
      prevYearSum += byYm.get(k).revM;
    }
  }
  const prevYearTotalM = prevYearMonthsFound > 0 ? round2(prevYearSum) : null;

  let cumRev = 0;
  let prevCumRev = 0;
  let prevCumComplete = true;
  let publishedCount = 0;
  let estimatedCount = 0;
  let missingCount = 0;
  let publishedTotalM = 0;

  const rowsAsc = [];
  for (let m = 1; m <= 12; m++) {
    const ym = `${targetYear}-${String(m).padStart(2, '0')}`;
    const prevYm = m === 1 ? `${prevYear}-12` : `${targetYear}-${String(m - 1).padStart(2, '0')}`;
    const prevYearYm = `${prevYear}-${String(m).padStart(2, '0')}`;

    const prevYearRec = byYm.get(prevYearYm) || null;
    if (prevYearRec) prevCumRev += prevYearRec.revM;
    else prevCumComplete = false;

    const isFuture = m > cutoffMonth;
    let revM = null;
    let isEstimated = false;
    let actualFutureRevM = null;

    if (!isFuture) {
      const actual = byYm.get(ym);
      if (actual) {
        revM = actual.revM;
        publishedCount++;
        publishedTotalM += revM;
      }
    } else {
      isEstimated = true;
      actualFutureRevM = byYm.has(ym) ? byYm.get(ym).revM : null;
      const manualVal = toFinite(manualForecasts[ym]);
      if (manualVal !== null && manualVal >= 0) {
        revM = round2(manualVal);
        estimatedCount++;
      } else if (autoYoY !== null && prevYearRec && prevYearRec.revM > 0) {
        revM = round2(prevYearRec.revM * (1 + autoYoY / 100));
        estimatedCount++;
      } else {
        missingCount++;
      }
    }

    let mom = null;
    let yoy = null;
    let cumRevM = null;
    let cumYoY = null;

    if (revM !== null) {
      cumRev = round2(cumRev + revM);
      cumRevM = cumRev;

      const prevMonthRow = m === 1
        ? (byYm.get(prevYm) || null)
        : (rowsAsc[rowsAsc.length - 1] || null);
      const pmVal = prevMonthRow ? toFinite(prevMonthRow.revM) : null;
      if (pmVal !== null && pmVal > 0) {
        mom = round2(((revM - pmVal) / pmVal) * 100);
      }
      if (prevYearRec && prevYearRec.revM > 0) {
        yoy = round2(((revM - prevYearRec.revM) / prevYearRec.revM) * 100);
      }
      if (prevCumComplete && prevCumRev > 0) {
        cumYoY = round2(((cumRev - prevCumRev) / prevCumRev) * 100);
      } else if (!isFuture && byYm.get(ym)?.cumYoY !== null && byYm.get(ym)?.cumYoY !== undefined) {
        cumYoY = byYm.get(ym).cumYoY;
      }
    }

    rowsAsc.push({
      ym,
      label: ym.replace('-', '/'),
      isEstimated,
      revM,
      actualFutureRevM,
      prevYearRevM: prevYearRec ? prevYearRec.revM : null,
      mom,
      yoy,
      cumRevM,
      cumYoY
    });
  }

  const combinedTotalM = round2(cumRev);
  const impliedFullYearYoYPct = (prevYearMonthsFound === 12 && prevYearTotalM && prevYearTotalM > 0 && missingCount === 0)
    ? round2(((combinedTotalM - prevYearTotalM) / prevYearTotalM) * 100)
    : null;

  return {
    availableCutoffs: [...sortedYms].reverse(),
    cutoffYm: effectiveCutoff,
    targetYear,
    prevYear,
    prevYearMonthsFound,
    prevYearTotalM,
    publishedCount,
    estimatedCount,
    missingCount,
    publishedTotalM: round2(publishedTotalM),
    combinedTotalM,
    impliedFullYearYoYPct,
    rows: [...rowsAsc].reverse()
  };
}

function createBucketAcc() {
  return {
    count: 0,
    hitCount: 0,
    retSum: 0,
    excessSum: 0,
    excessCount: 0,
    beatMarketCount: 0
  };
}

function pushToBucket(acc, retPct, excessPct, isHit) {
  acc.count += 1;
  acc.retSum += retPct;
  if (isHit === true) acc.hitCount += 1;
  if (excessPct !== null) {
    acc.excessSum += excessPct;
    acc.excessCount += 1;
    if (excessPct > 0) acc.beatMarketCount += 1;
  }
}

function finalizeBucket(acc, rateFieldName = 'winRatePct') {
  const count = acc.count;
  const avgRetPct = count > 0 ? round2(acc.retSum / count) : null;
  const avgExcessPct = acc.excessCount > 0 ? round2(acc.excessSum / acc.excessCount) : null;
  const beatMarketRatePct = acc.excessCount > 0 ? round2((acc.beatMarketCount / acc.excessCount) * 100) : null;
  const out = {
    count,
    avgRetPct,
    avgExcessPct,
    beatMarketRatePct
  };
  if (rateFieldName) {
    out.hitCount = acc.hitCount;
    out[rateFieldName] = count > 0 ? round2((acc.hitCount / count) * 100) : null;
  }
  return out;
}

/**
 * Compute composite 0-100 calibration score for AI parameter evaluation.
 * Balances directional accuracy (60%), return/excess edge (25%), and signal coverage (15%)
 * so extreme thresholds with tiny sample coverage cannot game the score.
 */
function computeCalibrationScore(directional, bullish, signalCoveragePct) {
  if (!directional || directional.count < 5 || directional.accuracyPct === null) return null;
  const accPart = clamp(directional.accuracyPct, 0, 100);
  const edgeVal = bullish.avgExcessPct !== null ? bullish.avgExcessPct : (bullish.avgRetPct ?? 0);
  // Map edge [-10%, +15%] -> [0, 100]
  const edgePart = clamp(((edgeVal + 10) / 25) * 100, 0, 100);
  // Ideal signal coverage: 20%..80% gets full marks; below 10% heavily penalized
  const cov = signalCoveragePct ?? 0;
  const covPart = cov >= 20 ? 100 : clamp((cov / 20) * 100, 0, 100);
  return round2(clamp(accPart * 0.6 + edgePart * 0.25 + covPart * 0.15, 0, 100));
}

/**
 * Evaluate single-stock SOP signal accuracy from its Time Machine events.
 *
 * @param {object} stock - TW or US stock object
 * @param {object} opts
 *   - market: 'TW' | 'US'
 *   - horizon: 'T60' | 'T20' | 'T5'
 *   - twScoreSeries: optional precomputed TW quarterly scores
 *   - sopParams: optional parameter overrides (clamped to market bounds)
 *   - report: optional precomputed evaluateTimeMachine() output to avoid duplicate work
 */
export function evaluateSopAccuracy(stock, opts = {}) {
  const market = String(opts.market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const { params, clampedFields } = normalizeSopParams(market, opts.sopParams);
  const baseReport = opts.report || evaluateTimeMachine(stock, {
    market,
    horizon: opts.horizon || 'T60',
    twScoreSeries: opts.twScoreSeries,
    now: opts.now
  });

  const bullAcc = createBucketAcc();
  const bearAcc = createBucketAcc();
  const neutAcc = createBucketAcc();

  const annotatedEvents = baseReport.events.map((ev) => {
    const sopSignal = classifySopSignal(ev, market, params);
    const ret = toFinite(ev.priceChangePct);
    const exc = toFinite(ev.excessPct);
    let sopHit = null;

    if (ret !== null) {
      if (sopSignal.key === 'bullish') {
        sopHit = ret > 0;
        pushToBucket(bullAcc, ret, exc, sopHit);
      } else if (sopSignal.key === 'bearish') {
        sopHit = ret <= 0;
        pushToBucket(bearAcc, ret, exc, sopHit);
      } else if (sopSignal.key === 'neutral') {
        pushToBucket(neutAcc, ret, exc, null);
      }
    }

    return {
      ...ev,
      sopSignal,
      sopHit
    };
  });

  const bullish = finalizeBucket(bullAcc, 'winRatePct');
  const bearish = finalizeBucket(bearAcc, 'avoidRatePct');
  const neutral = finalizeBucket(neutAcc, null);

  const dirCount = bullish.count + bearish.count;
  const dirHits = bullish.hitCount + bearish.hitCount;
  const directional = {
    count: dirCount,
    hitCount: dirHits,
    accuracyPct: dirCount > 0 ? round2((dirHits / dirCount) * 100) : null
  };

  const sampleCount = dirCount + neutral.count;
  const lowConfidence = sampleCount < params.minSampleWarning;
  const confidenceLabel = sampleCount === 0
    ? '資料不足'
    : lowConfidence
      ? `樣本偏少（${sampleCount} 期，建議 >= ${params.minSampleWarning} 期）`
      : `樣本充足（${sampleCount} 期）`;

  return {
    market,
    horizon: baseReport.horizon,
    params,
    clampedFields,
    sampleCount,
    lowConfidence,
    confidenceLabel,
    bullish,
    bearish,
    neutral,
    directional,
    signalCoveragePct: sampleCount > 0 ? round2((dirCount / sampleCount) * 100) : null,
    events: annotatedEvents,
    disclaimer: '歷史回測僅反映該組 SOP 參數對過去股性的貼合度，不代表未來績效。'
  };
}

/**
 * Market-wide SOP accuracy benchmark (strictly separated by TW or US).
 * Single-pass O(N) scan over stocks; safely skips stocks without eventBacktest.
 *
 * @param {Array<object>} stocks - Array of TW or US stocks
 * @param {object} opts
 *   - market: 'TW' | 'US'
 *   - horizon: 'T60' | 'T20' | 'T5'
 *   - sopParams: optional parameter overrides
 *   - getScoreSeries: optional (stock) => [{ period, score }] for TW stocks
 */
export function evaluateMarketSopAccuracy(stocks, opts = {}) {
  const market = String(opts.market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const horizonCfg = HORIZON_OPTIONS.find((h) => h.key === opts.horizon) || HORIZON_OPTIONS[0];
  const { params, clampedFields } = normalizeSopParams(market, opts.sopParams);
  const list = Array.isArray(stocks) ? stocks : [];
  const getScoreSeries = typeof opts.getScoreSeries === 'function' ? opts.getScoreSeries : null;

  const bullAcc = createBucketAcc();
  const bearAcc = createBucketAcc();
  const neutAcc = createBucketAcc();

  let stocksScanned = 0;
  let stocksWithEvents = 0;
  let totalEvents = 0;

  for (let i = 0; i < list.length; i++) {
    const stock = list[i];
    if (!stock) continue;
    stocksScanned += 1;
    const rawBt = Array.isArray(stock.eventBacktest) ? stock.eventBacktest : [];
    if (rawBt.length === 0) continue;

    const twScoreSeries = (market === 'TW' && getScoreSeries) ? getScoreSeries(stock) : undefined;
    const rep = evaluateTimeMachine(stock, {
      market,
      horizon: horizonCfg.key,
      twScoreSeries,
      now: opts.now
    });

    let stockValid = 0;
    for (let j = 0; j < rep.events.length; j++) {
      const ev = rep.events[j];
      const ret = toFinite(ev.priceChangePct);
      if (ret === null) continue;
      const sig = classifySopSignal(ev, market, params);
      if (sig.key === 'pending') continue;
      const exc = toFinite(ev.excessPct);
      stockValid += 1;
      totalEvents += 1;

      if (sig.key === 'bullish') {
        pushToBucket(bullAcc, ret, exc, ret > 0);
      } else if (sig.key === 'bearish') {
        pushToBucket(bearAcc, ret, exc, ret <= 0);
      } else {
        pushToBucket(neutAcc, ret, exc, null);
      }
    }

    if (stockValid > 0) stocksWithEvents += 1;
  }

  const bullish = finalizeBucket(bullAcc, 'winRatePct');
  const bearish = finalizeBucket(bearAcc, 'avoidRatePct');
  const neutral = finalizeBucket(neutAcc, null);

  const dirCount = bullish.count + bearish.count;
  const dirHits = bullish.hitCount + bearish.hitCount;
  const directional = {
    count: dirCount,
    hitCount: dirHits,
    accuracyPct: dirCount > 0 ? round2((dirHits / dirCount) * 100) : null
  };
  const signalCoveragePct = totalEvents > 0 ? round2((dirCount / totalEvents) * 100) : null;
  const calibrationScore = computeCalibrationScore(directional, bullish, signalCoveragePct);

  return {
    market,
    horizon: horizonCfg,
    params,
    clampedFields,
    stocksScanned,
    stocksWithEvents,
    totalEvents,
    bullish,
    bearish,
    neutral,
    directional,
    signalCoveragePct,
    calibrationScore,
    disclaimer: '全市場歷史回測僅供檢視 SOP 規則與參數穩健度，不構成投資建議。'
  };
}

/**
 * Compare baseline vs. candidate (e.g., AI-calibrated) SOP parameters on the same market dataset.
 */
export function compareSopParams(stocks, baselineParams = {}, candidateParams = {}, opts = {}) {
  const baseline = evaluateMarketSopAccuracy(stocks, { ...opts, sopParams: baselineParams });
  const candidate = evaluateMarketSopAccuracy(stocks, { ...opts, sopParams: candidateParams });

  const diff = (a, b) => (a !== null && b !== null) ? round2(b - a) : null;

  const delta = {
    directionalAccuracyDelta: diff(baseline.directional.accuracyPct, candidate.directional.accuracyPct),
    bullishWinRateDelta: diff(baseline.bullish.winRatePct, candidate.bullish.winRatePct),
    bullishAvgRetDelta: diff(baseline.bullish.avgRetPct, candidate.bullish.avgRetPct),
    bullishAvgExcessDelta: diff(baseline.bullish.avgExcessPct, candidate.bullish.avgExcessPct),
    bearishAvoidRateDelta: diff(baseline.bearish.avoidRatePct, candidate.bearish.avoidRatePct),
    signalCoverageDelta: diff(baseline.signalCoveragePct, candidate.signalCoveragePct),
    calibrationScoreDelta: diff(baseline.calibrationScore, candidate.calibrationScore)
  };

  let verdict = 'mixed';
  if (candidate.directional.count < 5 || baseline.directional.count < 5) {
    verdict = 'insufficient_sample';
  } else if (delta.calibrationScoreDelta !== null && delta.calibrationScoreDelta >= 1.5) {
    verdict = 'improved';
  } else if (delta.calibrationScoreDelta !== null && delta.calibrationScoreDelta <= -1.5) {
    verdict = 'degraded';
  }

  return {
    market: baseline.market,
    horizon: baseline.horizon,
    baseline,
    candidate,
    delta,
    verdict
  };
}

/**
 * Build an AI market-regime & SOP parameter calibration prompt for TW or US.
 * Injects current macro context, Time Machine market benchmarks, active params, and strict guardrails.
 */
export function buildSopCalibrationPrompt(opts = {}) {
  const market = String(opts.market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const schema = getSopCalibrationSchema(market);
  const active = normalizeSopParams(market, opts.activeParams || {}).params;
  const mktName = market === 'US' ? '美股 (US：五維年報體質 0~5 分 + 健康燈號)' : '台股 (TW：六大財務指標季報 0~4 分)';
  const dateStr = (opts.now ? new Date(opts.now) : new Date()).toISOString().slice(0, 10);

  const fmtBench = (b, label) => {
    if (!b || !b.totalEvents) return `- ${label}：尚無足夠全市場歷史回測事件`;
    const exc = b.bullish?.avgExcessPct !== null && b.bullish?.avgExcessPct !== undefined
      ? `、平均超額 ${b.bullish.avgExcessPct > 0 ? '+' : ''}${b.bullish.avgExcessPct}%`
      : '';
    return [
      `- ${label}（${b.stocksWithEvents} 檔 / ${b.totalEvents} 筆事件，覆蓋率 ${b.signalCoveragePct ?? '—'}%，校準分 ${b.calibrationScore ?? '—'}）：`,
      `  • 多空總命中率：${b.directional?.accuracyPct ?? '—'}% (${b.directional?.hitCount ?? 0}/${b.directional?.count ?? 0})`,
      `  • 偏多訊號：${b.bullish?.count ?? 0} 筆，勝率 ${b.bullish?.winRatePct ?? '—'}%，均報酬 ${b.bullish?.avgRetPct ?? '—'}%${exc}`,
      `  • 偏空警戒：${b.bearish?.count ?? 0} 筆，避險率 ${b.bearish?.avoidRatePct ?? '—'}%，均報酬 ${b.bearish?.avgRetPct ?? '—'}%`,
      `  • 中性對照：${b.neutral?.count ?? 0} 筆，均報酬 ${b.neutral?.avgRetPct ?? '—'}%`
    ].join('\n');
  };

  const boundsLines = Object.entries(schema.bounds).map(([k, spec]) => {
    if (spec.type === 'boolean') {
      return `- ${k}: boolean (現行=${active[k]}) — ${spec.desc}`;
    }
    return `- ${k}: [${spec.min} ~ ${spec.max}], step ${spec.step} (現行=${active[k]}) — ${spec.desc}`;
  }).join('\n');

  const macroText = opts.macroContext && String(opts.macroContext).trim()
    ? String(opts.macroContext).trim()
    : '（請結合你對當前宏觀利率、景氣循環與市場波動環境的判斷補充）';

  return [
    `你是一位嚴謹的量化基本面投資研究員。請針對「好股價 ${mktName}」的 SOP 訊號判定參數進行季度校準評估（評估基準日：${dateStr}）。`,
    '',
    '【一、當前市場大環境摘要】',
    macroText,
    '',
    '【二、現行參數在時光機全市場歷史回測基準（無未來函數）】',
    fmtBench(opts.benchmarkT60, 'T+60 交易日 (約1季)'),
    fmtBench(opts.benchmarkT20, 'T+20 交易日 (約1月)'),
    '',
    '【三、可調整參數與強制護欄（不可超出上下限）】',
    boundsLines,
    '',
    '【四、校準原則（嚴防過度擬合）】',
    '1. 根據當前大環境（多頭/震盪/高利率/空頭警戒）與上方回測弱點做「適度、具經濟邏輯」的調整，切忌為了衝高單一勝率而把門檻設得過於極端導致訊號覆蓋率過低（建議維持覆蓋率 >= 20%）。',
    '2. 必須滿足 bearishMaxScore <= bullishMinScore - 0.2，確保多空區間不重疊。',
    '3. 請嚴格輸出下方 JSON 格式（可放在 ```json 程式碼區塊內），方便系統自動匯入時光機執行 A/B 驗證：',
    '',
    '```json',
    JSON.stringify({
      market,
      regime: '請簡述當前市場體制（例如：高利率震盪／AI資本支出擴張期）',
      rationale: '請用 1~2 句說明這組參數調整如何因應當前市場變化與改善回測弱點',
      params: active
    }, null, 2),
    '```'
  ].join('\n');
}

/**
 * Extract the first balanced JSON object from arbitrary text (handles markdown code fences or prose).
 */
function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  // 1) Prefer fenced ```json ... ``` block
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenceMatch && fenceMatch[1]) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {
      // fall through to brace scanning
    }
  }

  // 2) Direct JSON parse
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) {
    // fall through
  }

  // 3) Balanced-brace scan for first valid JSON object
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
 * Parse AI calibration response text and clamp suggested parameters to market guardrails.
 */
export function parseAiSopCalibrationResponse(rawText, expectedMarket = 'TW') {
  const mkt = String(expectedMarket || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return { ok: false, error: '無法從貼上內容解析出有效的 JSON 物件，請確認包含完整的大括號 `{ ... }`。' };
  }

  if (obj.market && String(obj.market).toUpperCase() !== mkt) {
    return {
      ok: false,
      error: `市場不符：AI 回覆標記為 ${String(obj.market).toUpperCase()}，但目前正在校準 ${mkt} SOP。`
    };
  }

  const rawParams = (obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params))
    ? obj.params
    : obj;

  const knownKeys = Object.keys(SOP_PARAM_BOUNDS[mkt]);
  const matchedKeys = knownKeys.filter((k) => rawParams[k] !== undefined && rawParams[k] !== null);
  if (matchedKeys.length === 0) {
    return {
      ok: false,
      error: `JSON 中未找到任何有效的 ${mkt} SOP 參數欄位（預期如：${knownKeys.slice(0, 3).join(', ')}）。`
    };
  }

  const normalized = normalizeSopParams(mkt, rawParams);
  return {
    ok: true,
    market: mkt,
    regime: typeof obj.regime === 'string' ? obj.regime.trim() : '',
    rationale: typeof obj.rationale === 'string' ? obj.rationale.trim() : '',
    params: normalized.params,
    clampedFields: normalized.clampedFields,
    matchedKeys
  };
}

/**
 * Extract the latest available financial snapshot of a stock for SOP signal preview.
 */
function extractLatestSignalSnapshot(stock, market, getScoreSeries) {
  if (!stock) return null;
  if (market === 'US') {
    const fh = stock.finHealth || {};
    const hist = Array.isArray(fh.yearlyHistory) ? fh.yearlyHistory : [];
    const latestHist = hist.length
      ? [...hist].filter((r) => r && r.fy != null).sort((a, b) => Number(b.fy) - Number(a.fy))
      : [];
    const currScore = toFinite(fh.avgScore) ?? (latestHist[0] ? toFinite(latestHist[0].avgScore) : null);
    const prevScore = toFinite(fh.prevAvgScore) ?? (latestHist[1] ? toFinite(latestHist[1].avgScore) : null);
    const scoreDelta = (currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : null;
    const healthColor = fh.healthColor || latestHist[0]?.healthColor || null;
    const period = latestHist[0] ? `FY${latestHist[0].fy}` : 'Latest';
    if (currScore === null && !healthColor) return null;
    return { period, currScore, prevScore, scoreDelta, healthColor };
  }

  // TW
  let series = typeof getScoreSeries === 'function' ? getScoreSeries(stock) : null;
  if (Array.isArray(series) && series.length > 0) {
    const valid = series.filter((x) => x && toFinite(x.score) !== null);
    if (valid.length > 0) {
      const cur = valid[valid.length - 1];
      const prev = valid.length >= 2 ? valid[valid.length - 2] : null;
      const currScore = toFinite(cur.score);
      const prevScore = prev ? toFinite(prev.score) : null;
      return {
        period: String(cur.period || ''),
        currScore,
        prevScore,
        scoreDelta: (currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : null,
        healthColor: null
      };
    }
  }
  const bt = Array.isArray(stock.eventBacktest) ? stock.eventBacktest : [];
  const btValid = bt.filter((r) => r && toFinite(r.currScore) !== null);
  if (btValid.length > 0) {
    const cur = btValid[btValid.length - 1];
    const currScore = toFinite(cur.currScore);
    const prevScore = toFinite(cur.prevScore);
    return {
      period: String(cur.period || ''),
      currScore,
      prevScore,
      scoreDelta: toFinite(cur.scoreDelta) ?? ((currScore !== null && prevScore !== null) ? round2(currScore - prevScore) : null),
      healthColor: null
    };
  }
  return null;
}

/**
 * Preview which stocks qualify under candidate (AI-calibrated) SOP params vs. baseline params.
 * Single-pass O(N) scan; non-destructive, strictly separated by market (TW / US).
 */
export function previewSopFilteredStocks(stocks, candidateParams = {}, opts = {}) {
  const market = String(opts.market || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const baseNorm = normalizeSopParams(market, opts.baselineParams || {});
  const candNorm = normalizeSopParams(market, candidateParams || {});
  const list = Array.isArray(stocks) ? stocks : [];
  const getScoreSeries = typeof opts.getScoreSeries === 'function' ? opts.getScoreSeries : null;
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : 30;

  const bullishAll = [];
  const removedFromBullishAll = [];
  const bearishAll = [];

  let scanned = 0;
  let evaluated = 0;
  let neutralCount = 0;
  let addedBullishCount = 0;
  let addedBearishCount = 0;

  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || !s.code) continue;
    scanned += 1;
    const snap = extractLatestSignalSnapshot(s, market, getScoreSeries);
    if (!snap) continue;
    evaluated += 1;

    const baseSig = classifySopSignal(snap, market, baseNorm.params);
    const candSig = classifySopSignal(snap, market, candNorm.params);

    const row = {
      code: String(s.code),
      name: String(s.name || s.code),
      sector: String(s.sector || s.industry || ''),
      price: toFinite(s.price),
      period: snap.period,
      currScore: snap.currScore,
      scoreDelta: snap.scoreDelta,
      healthColor: snap.healthColor,
      baselineSignal: baseSig.key,
      candidateSignal: candSig.key
    };

    if (candSig.key === 'bullish') {
      const diffTag = baseSig.key === 'bullish' ? 'kept' : 'added';
      if (diffTag === 'added') addedBullishCount += 1;
      bullishAll.push({ ...row, diffTag });
    } else if (candSig.key === 'bearish') {
      const diffTag = baseSig.key === 'bearish' ? 'kept' : 'added';
      if (diffTag === 'added') addedBearishCount += 1;
      bearishAll.push({ ...row, diffTag });
    } else {
      neutralCount += 1;
    }

    if (baseSig.key === 'bullish' && candSig.key !== 'bullish') {
      removedFromBullishAll.push({ ...row, diffTag: 'removed' });
    }
  }

  const sortDesc = (a, b) => ((b.currScore ?? -99) - (a.currScore ?? -99)) || ((b.scoreDelta ?? -99) - (a.scoreDelta ?? -99));
  const sortAsc = (a, b) => ((a.currScore ?? 99) - (b.currScore ?? 99)) || ((a.scoreDelta ?? 99) - (b.scoreDelta ?? 99));

  bullishAll.sort(sortDesc);
  removedFromBullishAll.sort(sortDesc);
  bearishAll.sort(sortAsc);

  return {
    market,
    baselineParams: baseNorm.params,
    candidateParams: candNorm.params,
    clampedFields: candNorm.clampedFields,
    counts: {
      scanned,
      evaluated,
      bullishCount: bullishAll.length,
      bearishCount: bearishAll.length,
      neutralCount,
      addedBullishCount,
      removedBullishCount: removedFromBullishAll.length,
      addedBearishCount
    },
    bullishList: bullishAll.slice(0, limit),
    removedFromBullish: removedFromBullishAll.slice(0, limit),
    bearishList: bearishAll.slice(0, limit)
  };
}

/**
 * Parse AI per-stock valuation JSON response for TW or US and clamp parameters to safe bounds.
 * Supports markdown ```json blocks, raw JSON, or prose-wrapped JSON.
 */
export function parseAiStockValuationResponse(rawText, expectedMarket = 'TW', expectedCode = null) {
  const mkt = String(expectedMarket || 'TW').toUpperCase() === 'US' ? 'US' : 'TW';
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return { ok: false, error: '無法從貼上內容解析出有效的 JSON 物件，請確認包含完整的大括號 `{ ... }`。' };
  }

  if (obj.market && String(obj.market).toUpperCase() !== mkt) {
    return {
      ok: false,
      error: `市場不符：AI 回覆標記為 ${String(obj.market).toUpperCase()}，但目前檢視的是 ${mkt} 標的。`
    };
  }

  const normCode = expectedCode ? String(expectedCode).trim().toUpperCase() : null;
  const objCode = obj.code ? String(obj.code).trim().toUpperCase() : null;
  if (normCode && objCode && objCode !== normCode) {
    return {
      ok: false,
      error: `代號不符：AI 回覆標的為 ${objCode}，但目前開啟的是 ${normCode}（避免誤套用至錯誤個股）。`
    };
  }

  const src = (obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params))
    ? { ...obj, ...obj.params }
    : obj;

  const overrides = {};
  const clampedFields = [];
  const appliedKeys = [];

  const applyNum = (key, min, max, target = overrides) => {
    const raw = toFinite(src[key]);
    if (raw === null) return null;
    const clamped = round2(clamp(raw, min, max));
    if (clamped !== round2(raw)) {
      clampedFields.push({ field: key, requested: raw, applied: clamped, min, max });
    }
    target[key] = clamped;
    appliedKeys.push(key);
    return clamped;
  };

  let peBands = null;
  let forecastYoY = null;

  if (mkt === 'US') {
    if (src.moat) {
      const m = String(src.moat).trim().toUpperCase();
      if (['WIDE', 'NARROW', 'NONE'].includes(m)) {
        overrides.moat = m;
        appliedKeys.push('moat');
      }
    }
    applyNum('growthRatePct', -10, 35);
    applyNum('discountRatePct', 5.5, 16.0);
  } else {
    applyNum('fairPe', 1, 80);
    applyNum('fairPb', 0.2, 15);
    applyNum('growthRatePct', -10, 25);
    applyNum('discountRatePct', 6.0, 15.0);

    if (Array.isArray(src.peBands) && src.peBands.length === 3) {
      const nums = src.peBands.map((v) => toFinite(v));
      if (nums.every((v) => v !== null && v > 0)) {
        peBands = nums.map((v) => round2(clamp(v, 1, 100))).sort((a, b) => a - b);
        appliedKeys.push('peBands');
      }
    }
    const rawYoY = toFinite(src.forecastYoY);
    if (rawYoY !== null) {
      forecastYoY = round2(clamp(rawYoY, -50, 200));
      appliedKeys.push('forecastYoY');
    }
  }

  const remark = typeof src.aiRemark === 'string'
    ? src.aiRemark.trim().slice(0, 180)
    : (typeof src.rationale === 'string' ? src.rationale.trim().slice(0, 180) : '');
  if (remark) {
    overrides.aiRemark = remark;
    appliedKeys.push('aiRemark');
  }

  const aiSummary = typeof src.aiSummary === 'string'
    ? src.aiSummary.trim().slice(0, 400)
    : (typeof src.summary === 'string' ? src.summary.trim().slice(0, 400) : '');
  if (aiSummary && !/^(?:2~3\s*句綜合總結|權衡上述四象限買賣理由後)/.test(aiSummary)) {
    overrides.aiSummary = aiSummary;
    appliedKeys.push('aiSummary');
  }

  // Optional 2x2 Decision Reasons (each 0..3 items; empty arrays preserved cleanly, never forced)
  const normReasons = (val) => {
    if (!Array.isArray(val)) return null;
    return val
      .map((x) => String(x || '').trim().slice(0, 140))
      .filter((s) => s && !/^（最多\s*3\s*條/.test(s))
      .slice(0, 3);
  };
  const reasonKeys = ['buyReasons', 'avoidReasons', 'sellReasons', 'holdReasons'];
  for (const rk of reasonKeys) {
    const cleaned = normReasons(src[rk]);
    if (cleaned !== null) {
      overrides[rk] = cleaned;
      appliedKeys.push(rk);
    }
  }

  if (appliedKeys.length === 0) {
    return {
      ok: false,
      error: mkt === 'US'
        ? 'JSON 中未找到有效的美股估值參數（如 moat / growthRatePct / discountRatePct / aiRemark）。'
        : 'JSON 中未找到有效的台股估值參數（如 fairPe / fairPb / growthRatePct / discountRatePct / peBands / aiRemark）。'
    };
  }

  return {
    ok: true,
    market: mkt,
    code: normCode || objCode || '',
    overrides,
    peBands,
    forecastYoY,
    clampedFields,
    appliedKeys
  };
}
