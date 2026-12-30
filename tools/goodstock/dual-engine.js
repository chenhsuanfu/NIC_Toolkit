/**
 * GoodStock Dual-Engine Quantitative Screening & Classification Module (TW + US)
 * Pure ES Module: zero DOM/network side effects, safe degradation on partial data.
 *
 * Strictly separates two orthogonal trading engines so stop-loss discipline is never mixed:
 * - Engine A (逆勢左側 / 價值錯殺): Safety Net (incl. Cyclical Low-PE Trap guard) + Valuation Anchor + Extreme Oversold Trigger
 * - Engine B (順勢右側 / 動能突破): Trend Template (50/150/200MA + 52W) + Fundamental Catalyst + Volume Breakout (incl. Extension guard)
 * - Watchlist Tiers (WATCH_A / WATCH_B): Passed core setup layers and is approaching the trigger point.
 */

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round2 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : null);
const round1 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 10) / 10 : null);

export const DUAL_ENGINE_META = {
  ENGINE_A: {
    key: 'ENGINE_A',
    badge: '🛡️ 引擎 A：逆勢左側',
    short: '引擎 A 左側',
    tone: 'blue',
    positionRole: '防禦底倉／估值修復',
    taboo: '嚴禁單筆重壓梭哈；若基本面護城河受損或連兩季 FCF 轉負必須認賠停損，不可盲目死抱。',
    desc: '通過安全網、低估錨定與極端超賣三層濾網，適合分批佈局等待均值回歸。'
  },
  ENGINE_B: {
    key: 'ENGINE_B',
    badge: '🚀 引擎 B：順勢右側',
    short: '引擎 B 右側',
    tone: 'emerald',
    positionRole: '動能進攻倉',
    taboo: '順勢單跌破硬停損價位或 20MA 必須紀律停損，嚴禁改為長抱或向下攤平！',
    desc: '符合多頭趨勢模板、基本面催化與帶量突破（且未過度乖離），適合順勢追蹤。'
  },
  WATCH_A: {
    key: 'WATCH_A',
    badge: '🟡 準左側候選',
    short: '準左側',
    tone: 'amber',
    positionRole: '防禦底倉（觀察待觸發）',
    taboo: '尚未進入極端超賣區，請耐心等待 RSI < 30、破布林下軌或季線負乖離擴大再分批。',
    desc: '安全網與低估值皆已達標，正接近極端超賣觸發區，建議列入左側觀察名單。'
  },
  WATCH_B: {
    key: 'WATCH_B',
    badge: '🟠 準右側候選',
    short: '準右側',
    tone: 'amber',
    positionRole: '動能進攻倉（觀察待突破）',
    taboo: '尚未出現帶量突破訊號，勿在量縮整理區提早重倉，待放量過高點再進場。',
    desc: '多頭趨勢與基本面催化已到位，股價正逼近盤整區間高點，建議列入突破盯盤名單。'
  },
  WAIT: {
    key: 'WAIT',
    badge: '⚪ 不符合／觀望',
    short: '觀望',
    tone: 'muted',
    positionRole: '空手觀望（不建倉）',
    taboo: '未達任一引擎完整條件，切忌憑感覺進場或混用左側與右側理由說服自己買進。',
    desc: '目前條件未達左側錯殺或右側動能標準，建議持續追蹤財報與價量變化。'
  }
};

/**
 * Fallback technical calculation from recent close/volume arrays when long-term fields are absent.
 */
function deriveFallbackTech(stock) {
  const price = toNum(stock?.price);
  const rp = Array.isArray(stock?.recentPrices) ? stock.recentPrices.map(toNum).filter((x) => x !== null && x > 0) : [];
  const rv = Array.isArray(stock?.recentVolumes) ? stock.recentVolumes.map(toNum).filter((x) => x !== null && x >= 0) : [];

  let rsi14 = toNum(stock?.rsi14);
  if (rsi14 === null && rp.length >= 15) {
    let gains = 0;
    let losses = 0;
    const slice = rp.slice(-15);
    for (let i = 1; i < slice.length; i++) {
      const diff = slice[i] - slice[i - 1];
      if (diff > 0) gains += diff;
      else losses += Math.abs(diff);
    }
    const avgG = gains / 14;
    const avgL = losses / 14;
    rsi14 = avgL === 0 ? (avgG > 0 ? 100 : 50) : round1(100 - 100 / (1 + avgG / avgL));
  }

  let ma20 = toNum(stock?.ma20);
  if (ma20 === null && rp.length >= 20) {
    ma20 = round2(rp.slice(-20).reduce((s, x) => s + x, 0) / 20);
  }

  let ma60 = toNum(stock?.ma60);
  if (ma60 === null && rp.length >= 60) {
    ma60 = round2(rp.slice(-60).reduce((s, x) => s + x, 0) / 60);
  }

  let bbLower20 = toNum(stock?.bbLower20);
  if (bbLower20 === null && rp.length >= 20 && ma20 !== null) {
    const last20 = rp.slice(-20);
    const variance = last20.reduce((s, x) => s + (x - ma20) ** 2, 0) / 20;
    bbLower20 = round2(ma20 - 2 * Math.sqrt(variance));
  }

  let high20d = toNum(stock?.high20d);
  if (high20d === null && rp.length >= 20) {
    // Prior 20 sessions excluding today when available so breakout check is clean
    const base = rp.length >= 21 ? rp.slice(-21, -1) : rp.slice(-20);
    high20d = round2(Math.max(...base));
  }

  let high55d = toNum(stock?.high55d);
  if (high55d === null && rp.length >= 55) {
    const base = rp.length >= 56 ? rp.slice(-56, -1) : rp.slice(-55);
    high55d = round2(Math.max(...base));
  }

  let volRatio20d = toNum(stock?.volRatio20d);
  if (volRatio20d === null && rv.length >= 21) {
    const curVol = rv[rv.length - 1];
    const prev20Avg = rv.slice(-21, -1).reduce((s, x) => s + x, 0) / 20;
    if (prev20Avg > 0) volRatio20d = round2(curVol / prev20Avg);
  }

  const ma50 = toNum(stock?.ma50);
  const ma150 = toNum(stock?.ma150);
  const ma200 = toNum(stock?.ma200);
  const ma200Slope20d = toNum(stock?.ma200Slope20d);
  const high52w = toNum(stock?.high52w);
  const low52w = toNum(stock?.low52w);
  const atr14 = toNum(stock?.atr14);
  const atrRatio = toNum(stock?.atrRatio);

  const bias20dPct = (price !== null && ma20 && ma20 > 0) ? round2(((price - ma20) / ma20) * 100) : null;
  const bias60dPct = toNum(stock?.bias60dPct) !== null
    ? toNum(stock?.bias60dPct)
    : ((price !== null && ma60 && ma60 > 0) ? round2(((price - ma60) / ma60) * 100) : null);

  const drawdown52wPct = toNum(stock?.drawdown52wPct) !== null
    ? toNum(stock?.drawdown52wPct)
    : ((price !== null && high52w && high52w > 0) ? round2(((price - high52w) / high52w) * 100) : null);

  const above52wLowPct = toNum(stock?.above52wLowPct) !== null
    ? toNum(stock?.above52wLowPct)
    : ((price !== null && low52w && low52w > 0) ? round2(((price - low52w) / low52w) * 100) : null);

  return {
    price,
    ma20,
    ma50,
    ma60,
    ma150,
    ma200,
    ma200Slope20d,
    high52w,
    low52w,
    drawdown52wPct,
    above52wLowPct,
    rsi14,
    bbLower20,
    atr14,
    atrRatio,
    high20d,
    high55d,
    volRatio20d,
    bias20dPct,
    bias60dPct
  };
}

/**
 * Extract normalized fundamental metrics across TW and US schemas.
 */
function extractFundamentals(stock, market) {
  const mkt = String(market || 'TW').toUpperCase();
  const pe = mkt === 'US' ? (toNum(stock?.trailingPe) ?? toNum(stock?.forwardPe) ?? toNum(stock?.pe)) : toNum(stock?.pe);
  const pb = toNum(stock?.pb);
  const pe5yPct = toNum(stock?.pe5yPct);
  const pb5yPct = toNum(stock?.pb5yPct);

  if (mkt === 'US') {
    const fh = stock?.finHealth || {};
    const healthColor = String(fh.healthColor || 'GRAY').toUpperCase();
    const avgScore = toNum(fh.avgScore);
    const deltaYoY = toNum(fh.deltaYoY);
    const fcfB = toNum(stock?.freeCashflowB);
    const yearly = Array.isArray(fh.yearlyHistory) ? fh.yearlyHistory : [];
    const fcfPos = fcfB !== null ? fcfB > 0 : (yearly.length > 0 ? toNum(yearly[0]?.fcfMarginPct) > 0 : null);
    const revYoY = toNum(stock?.revenueGrowthPct);
    const epsYoY = toNum(stock?.earningsGrowthPct);
    const opMargin = toNum(stock?.operatingMarginPct);
    const d2e = toNum(stock?.debtToEquity);
    const moatKey = String(stock?.moat?.key || stock?.moatKey || '').toUpperCase();
    const marketCapB = toNum(stock?.marketCapB);
    const fvEval = stock?.fairValueEval || {};
    const fairValue = toNum(fvEval.fairValue ?? stock?.fairValue);
    const marginOfSafetyPct = toNum(fvEval.marginOfSafetyPct ?? stock?.marginOfSafetyPct);
    const rsRating = toNum(stock?.rsRating);

    // Cyclical low-PE trap guard: steep revenue contraction + deteriorating margin/health
    const cyclicalTrapWarning = Boolean(
      (revYoY !== null && revYoY < -25 && ((deltaYoY !== null && deltaYoY <= -0.5) || (opMargin !== null && opMargin < 5))) ||
      (healthColor === 'RED')
    );

    const hasMoatOrScale = moatKey === 'WIDE' || moatKey === 'NARROW' || (marketCapB !== null && marketCapB >= 10);
    const balanceHealthy = healthColor === 'GREEN' || (healthColor === 'YELLOW' && (d2e === null || d2e <= 2.0));

    return {
      market: 'US',
      pe,
      pb,
      pe5yPct,
      pb5yPct,
      fairValue,
      marginOfSafetyPct,
      fcfPositive: fcfPos,
      fcfSummary: fcfB !== null ? `TTM FCF $${fcfB}B` : (fcfPos === true ? '年報 FCF 率為正' : 'FCF 待補齊'),
      balanceHealthy,
      balanceSummary: `體質 ${healthColor}${avgScore !== null ? ` (${avgScore}/5)` : ''}${d2e !== null ? ` / D/E ${d2e}x` : ''}`,
      hasMoatOrScale,
      cyclicalTrapWarning,
      epsYoY,
      revYoY,
      revAccelerating: revYoY !== null && revYoY >= 15,
      instBullish: rsRating !== null && rsRating >= 80,
      instSummary: rsRating !== null ? `RS Rating ${rsRating}` : 'RS 資料待補',
      qualityScore: avgScore,
      qualityMax: 5
    };
  }

  // TW Market
  const qList = Array.isArray(stock?.quarters) ? stock.quarters : [];
  const qPrev4 = qList.slice(-4);
  const fcfVals = qPrev4.map((q) => toNum(q?.fcfM)).filter((x) => x !== null);
  const fcfSum4q = fcfVals.length >= 2 ? round2(fcfVals.reduce((s, x) => s + x, 0)) : null;
  const fcfPositive = fcfSum4q !== null ? fcfSum4q > 0 : null;

  const q0 = qList[qList.length - 1] || {};
  const q1 = qList[qList.length - 2] || {};
  const q2 = qList[qList.length - 3] || {};
  const qYoYPrev = qList.length >= 5 ? qList[qList.length - 5] : null;

  let epsYoY = null;
  const eps0 = toNum(q0.eps);
  const epsPrev = qYoYPrev ? toNum(qYoYPrev.eps) : null;
  if (eps0 !== null && epsPrev !== null && epsPrev > 0) {
    epsYoY = round1(((eps0 - epsPrev) / epsPrev) * 100);
  } else if (toNum(q0.netProfitYoY) !== null) {
    epsYoY = round1(toNum(q0.netProfitYoY));
  }

  const mList = Array.isArray(stock?.monthlyRevenues) ? stock.monthlyRevenues : [];
  const m0 = mList[mList.length - 1] || {};
  const m1 = mList[mList.length - 2] || {};
  const latestRevYoY = toNum(m0.yoy) ?? toNum(q0.revYoY);
  const prevRevYoY = toNum(m1.yoy);
  const revAccelerating = Boolean(
    latestRevYoY !== null && latestRevYoY >= 15 && (prevRevYoY === null || latestRevYoY >= prevRevYoY - 2)
  );

  const op0 = toNum(q0.opMargin);
  const op1 = toNum(q1.opMargin);
  const op2 = toNum(q2.opMargin);
  const opMarginDeclining2Q = Boolean(op0 !== null && op1 !== null && op2 !== null && op0 < op1 && op1 < op2);

  // Cyclical low-PE trap guard for TW: steep revenue drop + 2-quarter operating margin contraction
  const cyclicalTrapWarning = Boolean(latestRevYoY !== null && latestRevYoY < -25 && opMarginDeclining2Q);

  const sixAvg = toNum(stock?.sixAvg ?? stock?.sixIndicators?.avg ?? stock?.scoreAvg);
  const marketCap = toNum(stock?.marketCap); // 億元
  const hasMoatOrScale = (marketCap !== null && marketCap >= 150) || (op0 !== null && op0 >= 12);
  const balanceHealthy = sixAvg !== null ? sixAvg >= 2.0 : (op0 !== null ? op0 > 0 : null);

  // Fair value proxy for TW: use explicit fairValue if provided, else PE bands mid-point * TTM EPS
  let fairValue = toNum(stock?.fairValue);
  const ttmEps = qPrev4.length === 4 ? round2(qPrev4.reduce((s, q) => s + (toNum(q.eps) || 0), 0)) : null;
  if (fairValue === null && ttmEps !== null && ttmEps > 0 && Array.isArray(stock?.peBands) && stock.peBands.length >= 2) {
    const midPe = toNum(stock.peBands[1]);
    if (midPe && midPe > 0) fairValue = round2(ttmEps * midPe);
  }
  const price = toNum(stock?.price);
  const marginOfSafetyPct = (fairValue !== null && fairValue > 0 && price !== null && price > 0)
    ? round1(((fairValue - price) / fairValue) * 100)
    : null;

  const trust5d = toNum(stock?.trustNet5d);
  const foreign5d = toNum(stock?.foreignNet5d);
  const instBullish = Boolean((trust5d !== null && trust5d > 0) || (foreign5d !== null && foreign5d > 0));
  const instParts = [];
  if (trust5d !== null) instParts.push(`投信5日 ${trust5d >= 0 ? '+' : ''}${trust5d}張`);
  if (foreign5d !== null) instParts.push(`外資5日 ${foreign5d >= 0 ? '+' : ''}${foreign5d}張`);

  return {
    market: 'TW',
    pe,
    pb,
    pe5yPct,
    pb5yPct,
    fairValue,
    marginOfSafetyPct,
    fcfPositive,
    fcfSummary: fcfSum4q !== null ? `近4季 FCF ${fcfSum4q >= 0 ? '+' : ''}${fcfSum4q}M` : '季報 FCF 待補齊',
    balanceHealthy,
    balanceSummary: sixAvg !== null
      ? `六大指標 ${sixAvg}/4${op0 !== null ? ` / 營益率 ${op0}%` : ''}`
      : (op0 !== null ? `最新營益率 ${op0}%` : '財報體質待補齊'),
    hasMoatOrScale,
    cyclicalTrapWarning,
    epsYoY,
    revYoY: latestRevYoY,
    revAccelerating,
    instBullish,
    instSummary: instParts.length ? instParts.join('、') : '法人籌碼待補',
    qualityScore: sixAvg,
    qualityMax: 4
  };
}

/**
 * Evaluate a single TW or US stock with the Dual-Engine framework.
 * @param {object} stock - Enriched TW or US stock object
 * @param {object} opts - { market: 'TW'|'US', marketRegime?: object }
 */
export function evaluateDualEngine(stock, opts = {}) {
  const market = String(opts.market || (stock?.finHealth || stock?.marketCapB !== undefined ? 'US' : 'TW')).toUpperCase();
  const tech = deriveFallbackTech(stock || {});
  const fund = extractFundamentals(stock || {}, market);
  const price = tech.price;

  // =========================================================================
  // ENGINE A: 違反人性選股（逆勢／左側價值錯殺）
  // =========================================================================
  const aSafetyPass = Boolean(
    fund.fcfPositive === true &&
    fund.balanceHealthy !== false &&
    !fund.cyclicalTrapWarning
  );
  const aSafetyDataMissing = fund.fcfPositive === null && fund.balanceHealthy === null;

  const aValByPe = fund.pe5yPct !== null && fund.pe5yPct <= 20;
  const aValByPb = fund.pb5yPct !== null && fund.pb5yPct <= 20;
  const aValByDiscount = fund.marginOfSafetyPct !== null && fund.marginOfSafetyPct >= 15;
  const aValuationPass = Boolean(aValByPe || aValByPb || aValByDiscount);
  const aValuationDataMissing = fund.pe5yPct === null && fund.pb5yPct === null && fund.marginOfSafetyPct === null;

  const aSentByRsi = tech.rsi14 !== null && tech.rsi14 < 30;
  const aSentByBb = price !== null && tech.bbLower20 !== null && price < tech.bbLower20;
  const aSentByBias60 = tech.bias60dPct !== null && tech.bias60dPct <= -10;
  const aSentimentPass = Boolean(aSentByRsi || aSentByBb || aSentByBias60);
  const aSentimentNear = Boolean(
    !aSentimentPass && (
      (tech.rsi14 !== null && tech.rsi14 <= 36) ||
      (tech.bias60dPct !== null && tech.bias60dPct <= -6) ||
      (price !== null && tech.bbLower20 !== null && tech.bbLower20 > 0 && price <= tech.bbLower20 * 1.03)
    )
  );
  const aSentimentDataMissing = tech.rsi14 === null && tech.bbLower20 === null && tech.bias60dPct === null;

  const aPassCount = (aSafetyPass ? 1 : 0) + (aValuationPass ? 1 : 0) + (aSentimentPass ? 1 : 0);
  const engineAPass = aSafetyPass && aValuationPass && aSentimentPass;
  const watchAPass = !engineAPass && aSafetyPass && aValuationPass && aSentimentNear;

  // Engine A Plan (Pyramid 30/30/40 + Mean Reversion Target)
  const aTranche1 = price !== null ? round2(price) : null;
  const aTranche2 = price !== null ? round2(price * 0.92) : null;
  const aTranche3 = price !== null ? round2(price * 0.85) : null;
  const aTargetLow = tech.ma60 && price && tech.ma60 > price * 1.05 ? round2(tech.ma60) : (price ? round2(price * 1.15) : null);
  const aTargetHigh = fund.fairValue && price && fund.fairValue > price * 1.08 ? round2(fund.fairValue) : (price ? round2(price * 1.25) : null);

  const engineAChecks = [
    {
      layer: '1. 安全網（防倒閉與陷阱）',
      status: fund.cyclicalTrapWarning ? 'fail' : (aSafetyPass ? 'pass' : (aSafetyDataMissing ? 'missing' : 'fail')),
      label: fund.cyclicalTrapWarning ? '⚠️ 景氣循環陷阱預警' : (aSafetyPass ? '符合' : (aSafetyDataMissing ? '資料待補' : '不符合')),
      detail: `${fund.fcfSummary}；${fund.balanceSummary}${fund.cyclicalTrapWarning ? '；⚠️ 營收斷崖衰退且獲利轉弱，防低 PE 陷阱' : ''}`
    },
    {
      layer: '2. 估值錨定（夠便宜）',
      status: aValuationPass ? 'pass' : (aValuationDataMissing ? 'missing' : 'fail'),
      label: aValuationPass ? '符合' : (aValuationDataMissing ? '資料待補' : '不符合'),
      detail: [
        fund.pe !== null ? `PE ${fund.pe}x` : 'PE N/A',
        fund.pe5yPct !== null ? `5Y百分位 ${fund.pe5yPct}%` : null,
        fund.marginOfSafetyPct !== null ? `合理價折價 ${fund.marginOfSafetyPct}%` : null,
        fund.pb !== null ? `PB ${fund.pb}x` : null
      ].filter(Boolean).join(' ｜ ')
    },
    {
      layer: '3. 情緒觸發（極端超賣）',
      status: aSentimentPass ? 'pass' : (aSentimentNear ? 'near' : (aSentimentDataMissing ? 'missing' : 'fail')),
      label: aSentimentPass ? '符合' : (aSentimentNear ? '接近超賣' : (aSentimentDataMissing ? '資料待補' : '不符合')),
      detail: [
        tech.rsi14 !== null ? `RSI(14) ${tech.rsi14}` : 'RSI 待補',
        tech.bbLower20 !== null ? `布林下軌 ${tech.bbLower20}` : null,
        tech.bias60dPct !== null ? `60MA乖離 ${tech.bias60dPct > 0 ? '+' : ''}${tech.bias60dPct}%` : null
      ].filter(Boolean).join(' ｜ ')
    },
    {
      layer: '4. 進場與風控紀律',
      status: 'info',
      label: '金字塔 30/30/40',
      detail: aTranche1 !== null
        ? `分批參考：${aTranche1} (30%) → ${aTranche2} (30%) → ${aTranche3} (40%)；均值回歸停利：${aTargetLow}～${aTargetHigh}；基本面停損：連兩季 FCF 轉負或護城河受損`
        : '缺最新股價，無法試算分批區間'
    }
  ];

  // =========================================================================
  // ENGINE B: 順勢交易選股（右側／動能突破）
  // =========================================================================
  const bTrendDataMissing = tech.ma50 === null || tech.ma150 === null || tech.ma200 === null || tech.high52w === null || tech.low52w === null;
  const bMaAligned = Boolean(
    price !== null && tech.ma50 !== null && tech.ma150 !== null && tech.ma200 !== null &&
    price > tech.ma50 && tech.ma50 > tech.ma150 && tech.ma150 > tech.ma200
  );
  const bMa200Rising = tech.ma200Slope20d !== null ? tech.ma200Slope20d > 0 : false;
  const b52wPosOk = Boolean(
    tech.above52wLowPct !== null && tech.above52wLowPct >= 30 &&
    tech.drawdown52wPct !== null && tech.drawdown52wPct >= -15
  );
  const bTrendPass = bMaAligned && bMa200Rising && b52wPosOk;

  const bCatByEps = fund.epsYoY !== null && fund.epsYoY >= 15;
  const bCatByRev = fund.revAccelerating === true;
  const bCatByInst = fund.instBullish === true;
  const bCatalystPass = Boolean(bCatByEps || bCatByRev || bCatByInst);
  const bCatalystDataMissing = fund.epsYoY === null && fund.revYoY === null && !bCatByInst;

  const pivotHigh = (tech.high55d !== null && tech.high20d !== null)
    ? Math.max(tech.high20d, tech.high55d)
    : (tech.high20d ?? tech.high55d);
  const nearBreakoutRef = tech.high20d ?? tech.high55d;

  const bVolSurge = tech.volRatio20d !== null && tech.volRatio20d >= 1.5;
  const bBreakoutPrice = Boolean(
    price !== null && (
      (tech.high20d !== null && price >= tech.high20d * 0.995) ||
      (tech.high55d !== null && price >= tech.high55d * 0.995)
    )
  );
  const bAtrHealthy = tech.atrRatio === null || tech.atrRatio <= 1.15;
  const bExtensionOk = tech.bias20dPct === null || tech.bias20dPct <= 12;
  const bBreakoutPass = bVolSurge && bBreakoutPrice && bAtrHealthy && bExtensionOk;

  const bBreakoutNear = Boolean(
    !bBreakoutPass &&
    price !== null &&
    nearBreakoutRef !== null &&
    nearBreakoutRef > 0 &&
    price >= nearBreakoutRef * 0.96 &&
    bExtensionOk
  );
  const bBreakoutDataMissing = tech.volRatio20d === null && tech.high20d === null;

  const bPassCount = (bTrendPass ? 1 : 0) + (bCatalystPass ? 1 : 0) + (bBreakoutPass ? 1 : 0);
  const engineBPass = bTrendPass && bCatalystPass && bBreakoutPass;
  const watchBPass = !engineBPass && bTrendPass && bCatalystPass && bBreakoutNear;

  // Engine B Hard Stop & Trailing Stop Plan
  const pivotRef = nearBreakoutRef ?? price;
  let hardStop = null;
  if (price !== null && price > 0) {
    const pctStop = round2((pivotRef || price) * 0.93); // -7% below breakout pivot
    const candidates = [pctStop];
    if (tech.ma20 !== null && tech.ma20 < price) candidates.push(round2(tech.ma20));
    hardStop = Math.max(...candidates);
    if (hardStop >= price) hardStop = round2(price * 0.93);
  }
  const stopLossPct = (price !== null && price > 0 && hardStop !== null)
    ? round1(((hardStop - price) / price) * 100)
    : null;

  const engineBChecks = [
    {
      layer: '1. 趨勢模板（多頭排列）',
      status: bTrendPass ? 'pass' : (bTrendDataMissing ? 'missing' : 'fail'),
      label: bTrendPass ? '符合' : (bTrendDataMissing ? '長均線待補' : '不符合'),
      detail: bTrendDataMissing
        ? `長週期日線待輪巡補齊（目前 50MA=${tech.ma50 ?? 'N/A'}, 150MA=${tech.ma150 ?? 'N/A'}, 200MA=${tech.ma200 ?? 'N/A'}）`
        : `MA排列 ${bMaAligned ? '多頭' : '未排列'}（50/150/200MA: ${tech.ma50}/${tech.ma150}/${tech.ma200}）｜200MA斜率 ${tech.ma200Slope20d !== null ? (tech.ma200Slope20d > 0 ? '+' : '') + tech.ma200Slope20d + '%' : 'N/A'}｜距52W低 +${tech.above52wLowPct ?? 'N/A'}% / 高 ${tech.drawdown52wPct ?? 'N/A'}%`
    },
    {
      layer: '2. 基本面催化（燃料）',
      status: bCatalystPass ? 'pass' : (bCatalystDataMissing ? 'missing' : 'fail'),
      label: bCatalystPass ? '符合' : (bCatalystDataMissing ? '資料待補' : '不符合'),
      detail: [
        fund.epsYoY !== null ? `EPS YoY ${fund.epsYoY >= 0 ? '+' : ''}${fund.epsYoY}%` : null,
        fund.revYoY !== null ? `營收 YoY ${fund.revYoY >= 0 ? '+' : ''}${fund.revYoY}%` : null,
        fund.instSummary
      ].filter(Boolean).join(' ｜ ')
    },
    {
      layer: '3. 突破觸發（量價與乖離）',
      status: bBreakoutPass ? 'pass' : (bBreakoutNear ? 'near' : (bBreakoutDataMissing ? 'missing' : 'fail')),
      label: bBreakoutPass ? '符合' : (bBreakoutNear ? '逼近突破' : (bBreakoutDataMissing ? '資料待補' : (!bExtensionOk ? '乖離過大' : '不符合'))),
      detail: [
        tech.volRatio20d !== null ? `量比 ${tech.volRatio20d}x` : '量比待補',
        tech.high20d !== null ? `20日高 ${tech.high20d}` : null,
        tech.high55d !== null ? `55日高 ${tech.high55d}` : null,
        tech.atrRatio !== null ? `ATR比 ${tech.atrRatio}x` : null,
        tech.bias20dPct !== null ? `20MA乖離 ${tech.bias20dPct > 0 ? '+' : ''}${tech.bias20dPct}%` : null
      ].filter(Boolean).join(' ｜ ')
    },
    {
      layer: '4. 進場與風控紀律',
      status: 'info',
      label: hardStop !== null ? `硬停損 ${hardStop}` : '硬停損試算',
      detail: hardStop !== null
        ? `硬停損價位：${hardStop}（約 ${stopLossPct}%，取突破點下 7% 與 20MA 較嚴格者）；移動停利：跌破 20MA 或高點回落 10% 分批出場；嚴禁跌破改長抱攤平`
        : '缺最新股價，無法試算硬停損價位'
    }
  ];

  // =========================================================================
  // FINAL VERDICT (Strict Mutual Exclusion)
  // =========================================================================
  let verdict = 'WAIT';
  if (engineAPass && !engineBPass) verdict = 'ENGINE_A';
  else if (engineBPass && !engineAPass) verdict = 'ENGINE_B';
  else if (engineAPass && engineBPass) {
    // Extremely rare edge case: pick based on 60MA trend direction
    verdict = (tech.bias60dPct !== null && tech.bias60dPct < 0) ? 'ENGINE_A' : 'ENGINE_B';
  } else if (watchBPass) verdict = 'WATCH_B';
  else if (watchAPass) verdict = 'WATCH_A';

  const meta = DUAL_ENGINE_META[verdict];

  return {
    code: String(stock?.code || ''),
    name: String(stock?.name || stock?.code || ''),
    market,
    verdict,
    meta,
    dataIncomplete: bTrendDataMissing || (aSafetyDataMissing && aValuationDataMissing),
    cyclicalTrapWarning: fund.cyclicalTrapWarning,
    engineA: {
      passed: engineAPass,
      watch: watchAPass,
      passCount: aPassCount,
      totalCoreLayers: 3,
      checks: engineAChecks,
      plan: {
        tranches: [
          { ratioPct: 30, price: aTranche1, note: '首批試單（現價）' },
          { ratioPct: 30, price: aTranche2, note: '第二批加碼（-8%）' },
          { ratioPct: 40, price: aTranche3, note: '第三批抄底（-15%）' }
        ],
        targetRange: [aTargetLow, aTargetHigh],
        fundamentalStop: '護城河受損、連兩季自由現金流轉負、或體質轉為紅燈／營收斷崖衰退'
      }
    },
    engineB: {
      passed: engineBPass,
      watch: watchBPass,
      passCount: bPassCount,
      totalCoreLayers: 3,
      checks: engineBChecks,
      plan: {
        pivotPrice: pivotHigh ?? pivotRef,
        hardStop,
        stopLossPct,
        trailingStopRule: '獲利達 +15% 後停損上移至成本保本；跌破 20MA 或自波段高點回落 10% 分批停利'
      }
    },
    metrics: {
      price,
      ma20: tech.ma20,
      ma50: tech.ma50,
      ma60: tech.ma60,
      ma150: tech.ma150,
      ma200: tech.ma200,
      ma200Slope20d: tech.ma200Slope20d,
      high52w: tech.high52w,
      low52w: tech.low52w,
      drawdown52wPct: tech.drawdown52wPct,
      above52wLowPct: tech.above52wLowPct,
      rsi14: tech.rsi14,
      bbLower20: tech.bbLower20,
      atr14: tech.atr14,
      atrRatio: tech.atrRatio,
      high20d: tech.high20d,
      high55d: tech.high55d,
      volRatio20d: tech.volRatio20d,
      bias20dPct: tech.bias20dPct,
      bias60dPct: tech.bias60dPct,
      pe: fund.pe,
      pb: fund.pb,
      pe5yPct: fund.pe5yPct,
      marginOfSafetyPct: fund.marginOfSafetyPct,
      epsYoY: fund.epsYoY,
      revYoY: fund.revYoY
    }
  };
}

/**
 * Summarize dual-engine counts across an evaluated universe (single O(N) pass).
 */
export function summarizeDualEngineUniverse(stocks, opts = {}) {
  const counts = {
    total: 0,
    ENGINE_A: 0,
    ENGINE_B: 0,
    WATCH_A: 0,
    WATCH_B: 0,
    WAIT: 0,
    cyclicalTrapCount: 0,
    dataIncompleteCount: 0
  };
  const list = Array.isArray(stocks) ? stocks : [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const res = item?.dualEngine || evaluateDualEngine(item, opts);
    counts.total += 1;
    if (counts[res.verdict] !== undefined) counts[res.verdict] += 1;
    if (res.cyclicalTrapWarning) counts.cyclicalTrapCount += 1;
    if (res.dataIncomplete) counts.dataIncompleteCount += 1;
  }
  return counts;
}

/**
 * Single-pass O(N) Data Completeness Breakdown & Dual-Engine Filter Funnel Diagnostics.
 * Reveals exactly which fields are missing and which layer filters out candidates.
 */
export function buildDualEngineDiagnostics(stocks, opts = {}) {
  const list = Array.isArray(stocks) ? stocks : [];
  const total = list.length;
  const missing = {
    ma200: 0,
    rsi14: 0,
    pe5yPct: 0,
    fcf: 0,
    high52w: 0,
    volRatio20d: 0
  };
  const funnelA = {
    total,
    passSafety: 0,
    passSafetyAndVal: 0,
    triggeredA: 0,
    watchA: 0,
    cyclicalTrapBlocked: 0
  };
  const funnelB = {
    total,
    passTrend: 0,
    passTrendAndCat: 0,
    triggeredB: 0,
    watchB: 0,
    overextendedBlocked: 0
  };
  let incompleteCount = 0;

  for (let i = 0; i < total; i++) {
    const raw = list[i];
    const res = raw?.dualEngine || evaluateDualEngine(raw, opts);
    const m = res.metrics || {};

    if (res.dataIncomplete) incompleteCount += 1;
    if (m.ma200 === null || m.ma200 === undefined) missing.ma200 += 1;
    if (m.rsi14 === null || m.rsi14 === undefined) missing.rsi14 += 1;
    if (m.pe5yPct === null || m.pe5yPct === undefined) missing.pe5yPct += 1;
    if (m.high52w === null || m.high52w === undefined) missing.high52w += 1;
    if (m.volRatio20d === null || m.volRatio20d === undefined) missing.volRatio20d += 1;
    const safetyChk = res.engineA?.checks?.[0];
    if (safetyChk?.status === 'missing') missing.fcf += 1;

    // Funnel A
    if (res.cyclicalTrapWarning) funnelA.cyclicalTrapBlocked += 1;
    const a1 = res.engineA?.checks?.[0]?.status === 'pass';
    const a2 = res.engineA?.checks?.[1]?.status === 'pass';
    if (a1) {
      funnelA.passSafety += 1;
      if (a2) funnelA.passSafetyAndVal += 1;
    }
    if (res.verdict === 'ENGINE_A') funnelA.triggeredA += 1;
    if (res.verdict === 'WATCH_A') funnelA.watchA += 1;

    // Funnel B
    const b1 = res.engineB?.checks?.[0]?.status === 'pass';
    const b2 = res.engineB?.checks?.[1]?.status === 'pass';
    const b3Label = res.engineB?.checks?.[2]?.label || '';
    if (b1) {
      funnelB.passTrend += 1;
      if (b2) funnelB.passTrendAndCat += 1;
    }
    if (b3Label === '乖離過大') funnelB.overextendedBlocked += 1;
    if (res.verdict === 'ENGINE_B') funnelB.triggeredB += 1;
    if (res.verdict === 'WATCH_B') funnelB.watchB += 1;
  }

  const incompletePct = total > 0 ? round1((incompleteCount / total) * 100) : 0;
  const isDegraded = total === 0 || incompletePct > 20;
  const trapOverlapPct = funnelA.passSafetyAndVal + funnelA.cyclicalTrapBlocked > 0
    ? round1((funnelA.cyclicalTrapBlocked / (funnelA.passSafetyAndVal + funnelA.cyclicalTrapBlocked)) * 100)
    : 0;

  return {
    completeness: {
      total,
      completeCount: total - incompleteCount,
      incompleteCount,
      incompletePct,
      isDegraded,
      missingBreakdown: missing
    },
    funnelA,
    funnelB,
    trapOverlapPct
  };
}

/**
 * Build the structured Dual-Engine AI Qualitative Review Prompt pre-filled with GoodStock quantitative data.
 */
export function buildDualEngineAiPrompt(stock, evalResult = null, opts = {}) {
  const res = evalResult || evaluateDualEngine(stock, opts);
  const m = res.metrics;
  const isUs = res.market === 'US';
  const symbolDisplay = isUs ? `${res.code} (${res.name})` : `${res.code}.TW (${res.name})`;
  const unit = isUs ? 'USD' : 'TWD';

  const priceLine = [
    `收盤價 ${m.price ?? 'N/A'} ${unit}`,
    `20MA=${m.ma20 ?? 'N/A'}`,
    `50MA=${m.ma50 ?? 'N/A'}`,
    `60MA=${m.ma60 ?? 'N/A'}`,
    `150MA=${m.ma150 ?? 'N/A'}`,
    `200MA=${m.ma200 ?? 'N/A'}(斜率:${m.ma200Slope20d ?? 'N/A'}%)`,
    `52W高/低=${m.high52w ?? 'N/A'}/${m.low52w ?? 'N/A'}`,
    `RSI(14)=${m.rsi14 ?? 'N/A'}`,
    `布林下軌=${m.bbLower20 ?? 'N/A'}`,
    `60MA乖離=${m.bias60dPct ?? 'N/A'}%`,
    `20日量比=${m.volRatio20d ?? 'N/A'}x`,
    `ATR比=${m.atrRatio ?? 'N/A'}x`
  ].join('、');

  const valLine = [
    `PE=${m.pe ?? 'N/A'}x`,
    m.pe5yPct !== null ? `近5年PE百分位=${m.pe5yPct}%` : null,
    `PB=${m.pb ?? 'N/A'}x`,
    m.marginOfSafetyPct !== null ? `合理價折價=${m.marginOfSafetyPct}%` : null,
    `EPS YoY=${m.epsYoY ?? 'N/A'}%`,
    `營收 YoY=${m.revYoY ?? 'N/A'}%`,
    `產業=${stock?.industry || stock?.sector || '未知'}`
  ].filter(Boolean).join('、');

  const quantSummary = `系統量化初判：${res.meta.badge}（引擎A通過 ${res.engineA.passCount}/3、引擎B通過 ${res.engineB.passCount}/3${res.cyclicalTrapWarning ? '、⚠️系統觸發景氣循環低PE陷阱預警' : ''}）`;

  return [
    '# 角色設定',
    '你是一位兼具價值投資風控思維與動能交易紀律的量化選股分析師。請協助我針對指定標的進行「雙引擎選股篩選與分類」，嚴格區分「逆勢左側（違反人性）」與「順勢右側（動能突破）」兩種策略，絕不混用停損邏輯。',
    '',
    '# 分析標的與數據（由 NIC_Toolkit 好股價自動帶入）',
    `- 股票代碼／名稱：${symbolDisplay}`,
    `- 目前股價／均線／成交量：${priceLine}`,
    `- 估值與基本面：${valLine}`,
    `- ${quantSummary}`,
    '',
    '# 評估標準與邏輯分流',
    '',
    '## 引擎 A：違反人性選股（逆勢／左側價值錯殺）',
    '必須同時檢核以下四層條件：',
    '1. **安全網（防倒閉）**：是否為產業龍頭或具明確護城河？近 4 季自由現金流（FCF）是否為正？負債與流動比率是否健康？（特別檢查是否為「景氣循環股頂部低 PE 陷阱」）',
    '2. **估值錨定（夠便宜）**：PE / PB 是否落入近 5 年歷史百分位 < 20%，或較合理價折價 > 15%～20%？',
    '3. **情緒觸發（極端超賣）**：RSI(14) 是否 < 30、跌破布林通道下軌，或季線（60MA）負乖離大於 10%～15%？',
    '4. **進場與風控**：建議金字塔分批比例（30% / 30% / 40%），並明確列出「基本面停損條件」（例如護城河受損、連兩季 FCF 轉負）與均值回歸停利區間。',
    '',
    '## 引擎 B：順勢交易選股（右側／動能突破）',
    '必須同時檢核以下四層條件：',
    '1. **趨勢模板（多頭排列）**：是否符合 股價 > 50MA > 150MA > 200MA，且 200MA 上彎？現價是否距離 52 週低點 > 30% 且距離 52 週高點 15% 以內？',
    '2. **基本面催化（燃料）**：近一季 EPS YoY 是否 > 15%～20%，或營收呈現加速度成長？法人／機構籌碼是否呈現淨買超？',
    '3. **突破觸發（找買點）**：是否帶量（> 20 日均量 1.5 倍）突破 20 日或 55 日盤整區間高點？突破前波動率（ATR）是否收斂？且現價距 20MA 乖離不過熱（<= 12%）？',
    '4. **進場與風控**：明確給出硬停損價位（突破點下方 5%～8% 或 20MA）與移動停利規則（Trailing Stop）。',
    '',
    '# 輸出格式要求',
    '1. **策略判定**：明確歸類為 `[引擎 A：逆勢左側]`、`[引擎 B：順勢右側]` 或 `[不符合／觀望]`，並說明與系統量化初判是否一致。',
    '2. **條件檢核表**：用表格逐項列出 符合／不符合 與關鍵數據（特別補充質化護城河與景氣循環位階分析）。',
    '3. **執行計畫與部位屬性**：說明建議歸類於「防禦底倉／估值修復」或「動能進攻倉」，並給出具體的進出場價位與禁忌（例如：順勢單跌破不得改為長抱攤平）。',
    '4. **買賣決策理由評估（2×2 四象限，各最多 3 條、找不到可留空不硬湊）**：',
    '   - 🟢 買入理由（0～3 條）',
    '   - 🔴 不買理由（0～3 條）',
    '   - 🟠 賣出／減碼理由（0～3 條，供已持有者評估）',
    '   - 🔵 不賣／續抱理由（0～3 條，供已持有者評估）',
    '5. **🧭 AI 綜合總結與策略操作建議**：權衡上述四象限買賣理由與雙引擎判定後，用 2～3 句話明確告訴使用者具體怎麼操作——空手者「該觀望還是分批進場、掛單價位與觸發條件」，持股者「該續抱、逢高減碼還是跌破哪個價位紀律停損」。'
  ].join('\n');
}
