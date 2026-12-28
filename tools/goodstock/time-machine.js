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
