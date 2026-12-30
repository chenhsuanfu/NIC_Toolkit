import { agentBridge } from '../../core/agent-bridge.js';
import { GoodStockData } from './data.js';
import {
  evaluateTimeMachine,
  buildTwRevenueTimeMachine,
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

const TW_SOP_CALIBRATION_STORAGE_KEY = 'nic_goodstock_tw_sop_calibration_v1';

const toNum = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const cleaned = String(v).replace(/(?:NT\$|US\$|[$,%\s,])/gi, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mean = (arr) => (arr.length ? arr.reduce((s, x) => s + Number(x || 0), 0) / arr.length : 0);

export const GoodStockCore = {
  _universeIndex: null,
  _universePromise: null,
  _enrichedCache: null,
  _marketSopAccCache: new Map(),

  invalidateCache() {
    this._enrichedCache = null;
  },

  async loadUniverseIndex(force = false) {
    if (!force && this._universeIndex) return this._universeIndex;
    if (!force && this._universePromise) return this._universePromise;
    this._universePromise = (async () => {
      try {
        const url = './tools/goodstock/tw-universe-index.json' + (force ? `?t=${Date.now()}` : '');
        const resp = await fetch(url, { cache: 'no-cache' });
        if (!resp.ok) return null;
        const json = await resp.json();
        if (json && Array.isArray(json.stocks) && json.stocks.length > 0) {
          this._universeIndex = json;
          this.invalidateCache();
          return json;
        }
      } catch (_) {}
      return null;
    })();
    return this._universePromise;
  },

  /**
   * 台灣法定月營收 (每月10日前) 與季報 (3/31, 5/15, 8/14, 11/14) 公布提醒
   */
  getDisclosureReminder(stock, now = new Date()) {
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const d = now.getDate();

    // 1. Monthly Revenue (due 10th of each month for previous month)
    const mList = stock?.monthlyRevenues || [];
    const lastRev = mList.length ? mList[mList.length - 1] : null;
    const latestRevYm = lastRev ? String(lastRev.ym || lastRev.month || '').slice(0, 7) : '';

    const prevM1 = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const nextRevDate = d <= 10 ? new Date(y, m - 1, 10) : new Date(y, m, 10);
    const revDaysLeft = Math.max(0, Math.ceil((nextRevDate - now) / 86400000));
    const nextRevDeadline = `${nextRevDate.getFullYear()}/${String(nextRevDate.getMonth() + 1).padStart(2, '0')}/10`;
    const revNeedsUpdate = d >= 11 && (!latestRevYm || latestRevYm < prevM1);

    // 2. Quarterly Financials (Q4: 3/31, Q1: 5/15, Q2: 8/14, Q3: 11/14)
    const qList = stock?.quarters || [];
    const latestQ = qList.length ? String(qList[qList.length - 1].q || '') : '';
    const schedule = [
      { q: `${y - 1}Q4`, due: new Date(y, 2, 31), label: `${y}/03/31` },
      { q: `${y}Q1`, due: new Date(y, 4, 15), label: `${y}/05/15` },
      { q: `${y}Q2`, due: new Date(y, 7, 14), label: `${y}/08/14` },
      { q: `${y}Q3`, due: new Date(y, 10, 14), label: `${y}/11/14` },
      { q: `${y}Q4`, due: new Date(y + 1, 2, 31), label: `${y + 1}/03/31` }
    ];
    let expectedQ = `${y - 1}Q3`;
    let nextSchedule = schedule[0];
    for (const s of schedule) {
      if (now > s.due) {
        expectedQ = s.q;
      } else {
        nextSchedule = s;
        break;
      }
    }
    const qDaysLeft = Math.max(0, Math.ceil((nextSchedule.due - now) / 86400000));
    const qNeedsUpdate = !latestQ || latestQ < expectedQ;

    return {
      latestRevYm: latestRevYm || '尚無',
      nextRevDeadline,
      revDaysLeft,
      revNeedsUpdate,
      latestQ: latestQ || '尚無',
      expectedQ,
      nextQ: nextSchedule.q,
      nextQDeadline: nextSchedule.label,
      qDaysLeft,
      qNeedsUpdate
    };
  },

  /**
   * Retrieve all enriched stock objects (cross-referenced with user's holdings & watchlist in state)
   */
  getEnrichedUniverse(state) {
    const overview = state?.stock?.overview || [];
    const watchlist = state?.stock?.watchlist || [];
    let storageSig = '';
    try {
      if (typeof localStorage !== 'undefined') {
        storageSig = `${(localStorage.getItem('nic_goodstock_custom_db_v1') || '').length}:${(localStorage.getItem('nic_goodstock_live_prices_v1') || '').length}`;
      }
    } catch (_) {}
    const cacheKey = `${this._universeIndex?.updatedAt || ''}:${this._universeIndex?.stocks?.length || 0}:${overview.length}:${watchlist.length}:${storageSig}`;
    if (this._enrichedCache && this._enrichedCache.key === cacheKey && this._enrichedCache.idxRef === this._universeIndex) {
      return this._enrichedCache.list;
    }

    const baseList = GoodStockData.getAllStocks();
    const byCode = new Map(baseList.map((s) => [s.code, s]));
    if (this._universeIndex && Array.isArray(this._universeIndex.stocks)) {
      for (const u of this._universeIndex.stocks) {
        if (!u || !u.code) continue;
        const existing = byCode.get(u.code);
        if (!existing) {
          byCode.set(u.code, {
            code: u.code,
            name: u.name || u.code,
            market: u.market || 'TWSE',
            industry: u.industry || '其他',
            price: toNum(u.price, 0),
            pe: u.pe ?? null,
            pb: u.pb ?? null,
            yield: u.yield ?? null,
            marketCap: u.marketCap ?? null,
            peBands: [12, 16, 20],
            monthlyRevenues: Array.isArray(u.monthlyRevenues) ? u.monthlyRevenues : [],
            quarters: Array.isArray(u.quarters) ? u.quarters : [],
            eventBacktest: Array.isArray(u.eventBacktest) ? u.eventBacktest : [],
            recentPrices: Array.isArray(u.recentPrices) ? u.recentPrices : [],
            recentVolumes: Array.isArray(u.recentVolumes) ? u.recentVolumes : [],
            volumeLots: u.volumeLots ?? 0,
            ma10: u.ma10 ?? null,
            ma20: u.ma20 ?? null,
            ma50: u.ma50 ?? null,
            ma60: u.ma60 ?? null,
            ma150: u.ma150 ?? null,
            ma200: u.ma200 ?? null,
            ma200Slope20d: u.ma200Slope20d ?? null,
            high52w: u.high52w ?? null,
            low52w: u.low52w ?? null,
            drawdown52wPct: u.drawdown52wPct ?? null,
            above52wLowPct: u.above52wLowPct ?? null,
            rsi14: u.rsi14 ?? null,
            bbLower20: u.bbLower20 ?? null,
            atr14: u.atr14 ?? null,
            atrRatio: u.atrRatio ?? null,
            high20d: u.high20d ?? null,
            high55d: u.high55d ?? null,
            volRatio20d: u.volRatio20d ?? null,
            bias60dPct: u.bias60dPct ?? null,
            pe5yPct: u.pe5yPct ?? null,
            trustNet5d: u.trustNet5d ?? null,
            foreignNet5d: u.foreignNet5d ?? null,
            annualDividends: [],
            priceHistory: [],
            finSyncedAt: u.finSyncedAt || '',
            dataSource: u.finSyncedAt ? 'finmind-batch' : 'universe-index'
          });
        } else {
          if (u.marketCap != null && existing.marketCap == null) {
            existing.marketCap = u.marketCap;
          }
          if (u.yield != null && existing.yield == null) {
            existing.yield = u.yield;
          }
          if (u.pb != null && existing.pb == null) {
            existing.pb = u.pb;
          }
          if (Array.isArray(u.recentPrices) && u.recentPrices.length > 0) {
            existing.recentPrices = u.recentPrices;
          }
          if (Array.isArray(u.eventBacktest) && u.eventBacktest.length > 0) {
            existing.eventBacktest = u.eventBacktest;
          }
          if (Array.isArray(u.recentVolumes) && u.recentVolumes.length > 0) {
            existing.recentVolumes = u.recentVolumes;
          }
          if (u.volumeLots != null) existing.volumeLots = u.volumeLots;
          if (u.ma10 != null) existing.ma10 = u.ma10;
          if (u.ma20 != null) existing.ma20 = u.ma20;
          if (u.ma50 != null) existing.ma50 = u.ma50;
          if (u.ma60 != null) existing.ma60 = u.ma60;
          if (u.ma150 != null) existing.ma150 = u.ma150;
          if (u.ma200 != null) existing.ma200 = u.ma200;
          if (u.ma200Slope20d != null) existing.ma200Slope20d = u.ma200Slope20d;
          if (u.high52w != null) existing.high52w = u.high52w;
          if (u.low52w != null) existing.low52w = u.low52w;
          if (u.drawdown52wPct != null) existing.drawdown52wPct = u.drawdown52wPct;
          if (u.above52wLowPct != null) existing.above52wLowPct = u.above52wLowPct;
          if (u.rsi14 != null) existing.rsi14 = u.rsi14;
          if (u.bbLower20 != null) existing.bbLower20 = u.bbLower20;
          if (u.atr14 != null) existing.atr14 = u.atr14;
          if (u.atrRatio != null) existing.atrRatio = u.atrRatio;
          if (u.high20d != null) existing.high20d = u.high20d;
          if (u.high55d != null) existing.high55d = u.high55d;
          if (u.volRatio20d != null) existing.volRatio20d = u.volRatio20d;
          if (u.bias60dPct != null) existing.bias60dPct = u.bias60dPct;
          if (u.pe5yPct != null) existing.pe5yPct = u.pe5yPct;
          if (u.trustNet5d != null) existing.trustNet5d = u.trustNet5d;
          if (u.foreignNet5d != null) existing.foreignNet5d = u.foreignNet5d;
          if (u.finSyncedAt && existing.dataSource !== 'finmind-live') {
            if (Array.isArray(u.quarters) && u.quarters.length >= 4) existing.quarters = u.quarters;
            if (Array.isArray(u.monthlyRevenues) && u.monthlyRevenues.length > 0) existing.monthlyRevenues = u.monthlyRevenues;
            existing.finSyncedAt = u.finSyncedAt;
            existing.dataSource = 'finmind-batch';
          }
        }
      }
    }
    const rawList = Array.from(byCode.values());

    const holdingSet = new Set(
      overview
        .filter((r) => toNum(r['剩餘股數']) > 0)
        .map((r) => String(r['代號'] || '').replace(/\.TW$/i, '').trim())
    );
    const watchSet = new Set(
      watchlist.map((r) => String(r['代號'] || '').replace(/\.TW$/i, '').trim())
    );

    // Sync latest price from user's live portfolio overview if available
    const livePriceMap = new Map();
    for (const r of overview) {
      const code = String(r['代號'] || '').replace(/\.TW$/i, '').trim();
      const p = toNum(r['現價(原幣)'], 0);
      if (code && p > 0) livePriceMap.set(code, p);
    }

    const enriched = rawList.map((stock) => {
      const s = { ...stock };
      if (livePriceMap.has(s.code)) {
        s.price = livePriceMap.get(s.code);
      }
      s.isHolding = holdingSet.has(s.code) || Boolean(s.inUserPortfolio);
      s.isWatchlist = watchSet.has(s.code);

      const qList = s.quarters || [];
      const q0 = qList[qList.length - 1] || {};
      const qPrev4 = qList.slice(-4);
      const ttmEps = round2(qPrev4.reduce((sum, q) => sum + toNum(q.eps), 0));
      const pe = ttmEps > 0 ? round2(s.price / ttmEps) : (s.pe ?? null);

      const mList = s.monthlyRevenues || [];
      const m0 = mList[mList.length - 1] || {};
      const doubleArrow = round2(toNum(m0.yoy) + toNum(q0.opMargin));

      // Compute true YTD cumulative revenue YoY when sufficient monthly history is present
      let computedCumYoY = toNum(m0.cumYoY);
      const latestYmStr = String(m0.ym || m0.month || '').trim().replace('/', '-');
      const ymMatch = latestYmStr.match(/^(\d{4})-(\d{2})$/);
      if (ymMatch && mList.length >= 2) {
        const curY = Number(ymMatch[1]);
        const curM = Number(ymMatch[2]);
        const ymRevMap = new Map();
        for (const item of mList) {
          const k = String(item.ym || item.month || '').trim().replace('/', '-');
          if (/^\d{4}-\d{2}$/.test(k)) ymRevMap.set(k, toNum(item.revM, 0));
        }
        let curYtd = 0;
        let prevYtd = 0;
        let hasFullYtd = true;
        for (let mm = 1; mm <= curM; mm++) {
          const kCur = `${curY}-${String(mm).padStart(2, '0')}`;
          const kPrev = `${curY - 1}-${String(mm).padStart(2, '0')}`;
          if (!ymRevMap.has(kCur) || !ymRevMap.has(kPrev)) {
            hasFullYtd = false;
            break;
          }
          curYtd += ymRevMap.get(kCur);
          prevYtd += ymRevMap.get(kPrev);
        }
        if (hasFullYtd && prevYtd > 0) {
          computedCumYoY = round2(((curYtd - prevYtd) / prevYtd) * 100);
        }
      }

      const prices = Array.isArray(s.recentPrices) ? s.recentPrices.map((v) => toNum(v, NaN)).filter((v) => Number.isFinite(v) && v > 0) : [];
      const vols = Array.isArray(s.recentVolumes) ? s.recentVolumes.map((v) => toNum(v, NaN)).filter((v) => Number.isFinite(v) && v >= 0) : [];

      const countTrailingHigh = (arr) => {
        if (!arr.length) return 0;
        const latest = arr[arr.length - 1];
        let streak = 1;
        for (let i = arr.length - 2; i >= 0; i--) {
          if (latest >= arr[i]) streak += 1;
          else break;
        }
        return streak;
      };
      const countTrailingLow = (arr) => {
        if (!arr.length) return 0;
        const latest = arr[arr.length - 1];
        let streak = 1;
        for (let i = arr.length - 2; i >= 0; i--) {
          if (latest <= arr[i]) streak += 1;
          else break;
        }
        return streak;
      };
      const avgLast = (arr, n) => {
        if (!arr.length || n <= 0) return null;
        if (arr.length < n) return null;
        let sum = 0;
        for (let i = arr.length - n; i < arr.length; i++) sum += arr[i];
        return round2(sum / n);
      };
      const pctOverDays = (arr, days) => {
        if (!arr.length || days <= 0 || arr.length <= days) return null;
        const latest = arr[arr.length - 1];
        const base = arr[arr.length - 1 - days];
        return base > 0 ? round2(((latest - base) / base) * 100) : null;
      };

      const revSeries = mList.map((m) => toNum(m.revM, NaN)).filter(Number.isFinite);
      const opSeries = qList.map((q) => toNum(q.opMargin, NaN)).filter(Number.isFinite);
      const epsSeries = qList.map((q) => toNum(q.eps, NaN)).filter(Number.isFinite);

      const revNewHighMonths = revSeries.length > 0 ? countTrailingHigh(revSeries) : toNum(s.revNewHighMonths, 0);
      const opMarginNewHighQuarters = opSeries.length > 0 ? countTrailingHigh(opSeries) : toNum(s.opMarginNewHighQuarters, 0);
      const epsNewHighQuarters = epsSeries.length > 0 ? countTrailingHigh(epsSeries) : toNum(s.epsNewHighQuarters, 0);
      const priceNewHighDays = prices.length > 0 ? countTrailingHigh(prices) : toNum(s.priceNewHighDays, 0);
      const priceNewLowDays = prices.length > 0 ? countTrailingLow(prices) : toNum(s.breakLowDays, 0);
      const volNewHighDays = vols.length > 0 ? countTrailingHigh(vols) : toNum(s.volNewHighDays, 0);

      const ma10 = s.ma10 ?? avgLast(prices, 10);
      const ma20 = s.ma20 ?? avgLast(prices, 20);
      const ma60 = s.ma60 ?? avgLast(prices, 60);
      let maAlignment = 'NEUTRAL';
      if (ma10 !== null && ma20 !== null && ma60 !== null) {
        if (ma10 >= ma20 && ma20 >= ma60) maAlignment = 'BULL';
        else if (ma10 <= ma20 && ma20 <= ma60) maAlignment = 'BEAR';
      }

      const change5dPct = pctOverDays(prices, 5) ?? toNum(s.change5dPct, 0);
      const change10dPct = pctOverDays(prices, 10) ?? toNum(s.change10dPct, 0);
      const change20dPct = pctOverDays(prices, 20) ?? toNum(s.change20dPct, 0);
      const change1mPct = pctOverDays(prices, 20) ?? toNum(s.change1mPct, 0);
      const volumeLots = vols.length > 0 ? Math.round(vols[vols.length - 1]) : toNum(s.volumeLots, 0);

      let volRatioPct = s.vol30dAvg > 0 ? round2(((s.vol5dAvg - s.vol30dAvg) / s.vol30dAvg) * 100) : 0;
      if (vols.length >= 13) {
        const recent3 = avgLast(vols, 3);
        const prev10 = avgLast(vols.slice(0, -3), 10);
        if (prev10 > 0 && recent3 !== null) {
          volRatioPct = round2(((recent3 - prev10) / prev10) * 100);
        }
      }

      const sixEval = this.evaluateSixIndicatorsWithHistory(s);
      const landmines = this.checkSevenLandmines(s);
      const prevQAvg = sixEval.prevQuarter?.avgScore;
      const curAvg = sixEval.current?.avgScore;
      const isInflection = curAvg !== null && prevQAvg !== null && prevQAvg < 3.0 && curAvg >= 3.0;

      return {
        ...s,
        latestQuarter: q0.q || '2026Q2',
        latestMonth: m0.ym || '2026/08',
        latestOpMargin: toNum(q0.opMargin),
        latestNetMargin: toNum(q0.netMargin),
        latestNetIncomeYoY: toNum(q0.netIncomeYoY ?? q0.netProfitYoY),
        latestEps: toNum(q0.eps),
        latestInvTurnover: s.noInventory ? null : toNum(q0.invTurnover),
        latestFcfM: toNum(q0.fcfM),
        latestRevM: toNum(m0.revM),
        latestRevMoM: toNum(m0.mom),
        latestRevYoY: toNum(m0.yoy),
        latestCumYoY: computedCumYoY,
        ttmEps,
        pe,
        doubleArrow,
        recentPrices: prices,
        recentVolumes: vols,
        volumeLots,
        change5dPct,
        change10dPct,
        change20dPct,
        change1mPct,
        volRatioPct,
        revNewHighMonths,
        opMarginNewHighQuarters,
        epsNewHighQuarters,
        priceNewHighDays,
        priceNewLowDays,
        volNewHighDays,
        ma10,
        ma20,
        ma60,
        maAlignment,
        trustNet5d: s.trustNet5d != null ? toNum(s.trustNet5d, null) : null,
        foreignNet5d: s.foreignNet5d != null ? toNum(s.foreignNet5d, null) : null,
        isInflection,
        sixEval,
        landmines
      };
    });
    this._enrichedCache = { key: cacheKey, idxRef: this._universeIndex, list: enriched };
    return enriched;
  },

  /**
   * Exact implementation of the user's "財務六大指標" spreadsheet scoring rubric (0.0 ~ 4.0)
   * Evaluated at a specific rolling window:
   * - qOffset = 0 (latest quarter Q0), qOffset = 1 (previous quarter Q-1)
   * - mOffset = 0 (latest month M0), mOffset = 1 (previous month M-1), mOffset = 3 (3 months ago M-3)
   */
  scoreSixIndicatorsAtWindow(stock, qOffset = 0, mOffset = 0, opts = {}) {
    const allQ = stock.quarters || [];
    const allM = stock.monthlyRevenues || [];

    const qEnd = Math.max(4, allQ.length - qOffset);
    const mEnd = Math.max(6, allM.length - mOffset);

    const qWin4 = allQ.slice(Math.max(0, qEnd - 4), qEnd);
    const qWin6 = allQ.slice(Math.max(0, qEnd - 6), qEnd);
    const mWin6 = allM.slice(Math.max(0, mEnd - 6), mEnd);

    // 1. 營收成長性 (以每個月營收年增率 YoY% 為基準) - Sheet Rows A2:C7
    const r = mWin6.map((m) => toNum(m.yoy));
    const r6 = r[r.length - 1] ?? 0;
    const r5 = r[r.length - 2] ?? 0;
    const r4 = r[r.length - 3] ?? 0;
    const rAvg6 = round2(mean(r));
    const rAllPos = r.length > 0 && r.every((v) => v > 0);
    const rDec3 = r6 < r5 && r5 < r4;
    const rLastNonDec = r6 >= r5;
    const rLastDropRatio = r5 > 0 ? (r5 - r6) / r5 : 1;

    let revScore = 2.0;
    let revReason = '';
    if (mWin6.length === 0) {
      revScore = null;
      revReason = '尚無月營收資料';
    } else if (rAvg6 < 0 || r6 < 0) {
      revScore = 0.0;
      revReason = `近6月均年增 ${rAvg6}% / 最新月 ${r6}% (平均或最近一月為負數)`;
    } else if (rAvg6 > 0 && rDec3) {
      // B7 備註：若同時符合 AA or A & B，則取 B(1分)，因為連三個月遞減
      revScore = 1.0;
      revReason = `近6月均年增 ${rAvg6}% 為正，但近3月連續遞減 (${r4}%→${r5}%→${r6}%)`;
    } else if (rAllPos && rAvg6 > 25 && rLastNonDec) {
      revScore = 4.0;
      revReason = `近6月皆正且平均 ${rAvg6}% > 25%，最新月 (${r6}%) >= 上月 (${r5}%)`;
    } else if (
      (rAllPos && rAvg6 >= 10 && rAvg6 <= 25 && rLastNonDec) ||
      (rAllPos && rAvg6 > 25 && r6 < r5 && rLastDropRatio <= 0.5)
    ) {
      revScore = 3.0;
      revReason = rAvg6 > 25
        ? `近6月皆正且平均 ${rAvg6}% > 25%，最新月小幅回檔在50%內 (${r5}%→${r6}%)`
        : `近6月皆正且平均 ${rAvg6}% 介於10~25%，最新月持平或上升`;
    } else {
      revScore = 2.0;
      revReason = rAllPos
        ? `近6月平均 ${rAvg6}%，最新月 (${r6}%) 較上月 (${r5}%) 回檔`
        : `近6月內曾出現單月負成長，平均 ${rAvg6}%`;
    }

    // 2. 營業利益率評分標準 - Sheet Rows A8:C13
    const op = qWin4.map((q) => toNum(q.opMargin));
    const m1 = op[0] ?? 0, m2 = op[1] ?? 0, m3 = op[2] ?? 0, m4 = op[3] ?? 0;
    const opAvg4 = round2(mean(op));
    const dropRatio = (a, b) => (a > 0 ? (a - b) / a : b < a ? 1 : 0);
    const lastDrop20 = dropRatio(m3, m4) >= 0.20;
    const priorDrop20 = dropRatio(m1, m2) >= 0.20 || dropRatio(m2, m3) >= 0.20;
    const stableNoDrop = !lastDrop20 && !priorDrop20;
    const risingLast = m4 > m3;

    let opScore = 2.0;
    let opReason = '';
    if (opAvg4 < 0 || m4 < 0) {
      opScore = 0.0;
      opReason = `近4季平均營益率 ${opAvg4}% 或最新季 ${m4}% 為負`;
    } else if (lastDrop20 || opAvg4 < 5) {
      opScore = 1.0;
      opReason = opAvg4 < 5
        ? `近4季平均營益率 ${opAvg4}% < 5%`
        : `最新季營益率 (${m4}%) 比上季 (${m3}%) 下跌逾 20%`;
    } else if ((stableNoDrop && opAvg4 >= 15) || (stableNoDrop && opAvg4 >= 10 && opAvg4 < 15 && risingLast)) {
      opScore = 4.0;
      opReason = `近4季穩定無跌逾20%，平均營益率 ${opAvg4}% (最新季 ${m4}%)`;
    } else if ((stableNoDrop && opAvg4 >= 10 && opAvg4 < 15) || (stableNoDrop && opAvg4 >= 5 && opAvg4 < 10 && risingLast)) {
      opScore = 3.0;
      opReason = `近4季穩定無跌逾20%，平均營益率 ${opAvg4}% (最新季 ${m4}%)`;
    } else {
      opScore = 2.0;
      opReason = `近4季平均營益率 ${opAvg4}%，曾有季減逾20%但非最新一季`;
    }

    // 3. 獲利成長性評分標準 (以稅後淨利年增率 YoY% 為標準) - Sheet Rows A14:C19
    // 相容 finmind-live / seed (netIncomeYoY) 與 finmind-batch (netProfitYoY)
    const g = qWin4.map((q) => toNum(q.netIncomeYoY ?? q.netProfitYoY));
    const g1 = g[0] ?? 0, g2 = g[1] ?? 0, g3 = g[2] ?? 0, g4 = g[3] ?? 0;
    const negCount4 = g.filter((v) => v < 0).length;
    const dec3Profit = g4 < g3 && g3 < g2;
    const lastDrop50 = g3 > 0 ? (g3 - g4) / g3 >= 0.50 : false;

    let profitScore = 2.0;
    let profitReason = '';
    if (g3 < 0 && g4 < 0) {
      profitScore = 0.0;
      profitReason = `最近兩季稅後淨利年增率皆為負 (${g3}%、${g4}%)`;
    } else if (g4 < 0 || negCount4 >= 2 || (dec3Profit && g4 < 50)) {
      profitScore = 1.0;
      profitReason = g4 < 0
        ? `最新一季稅後淨利年增率為負 (${g4}%)`
        : negCount4 >= 2
          ? `過去四季出現 ${negCount4} 季負成長`
          : `近三季連續遞減且最新季 (${g4}%) < 50%`;
    } else if ((g2 > 0 && g3 > 0 && g4 > 0 && g4 >= g3) || (g2 >= 50 && g3 >= 50 && g4 >= 50)) {
      profitScore = 4.0;
      profitReason = g2 >= 50 && g3 >= 50 && g4 >= 50
        ? `近三季稅後淨利年增率皆在 50% 以上 (${g2}% / ${g3}% / ${g4}%)`
        : `近三季皆正且最新季 (${g4}%) 較上季 (${g3}%) 成長`;
    } else if (g3 > 0 && g4 > 0 && !lastDrop50) {
      profitScore = 3.0;
      profitReason = `近兩季皆為正數 (${g3}% → ${g4}%) 且無50%以上大幅衰退`;
    } else {
      profitScore = 2.0;
      profitReason = g3 < 0 && g4 > 0
        ? `最新一季稅後淨利年增率由負轉正 (${g3}% → ${g4}%)`
        : `近兩季為正但最新一季衰退幅度較大 (${g3}% → ${g4}%)`;
    }

    // 4. 獲利能力 (EPS) 評分標準 - Sheet Rows A20:C25
    const epsArr = qWin4.map((q) => toNum(q.eps));
    const e4 = epsArr[epsArr.length - 1] ?? 0;
    const ttmEps = round2(epsArr.reduce((s, v) => s + v, 0));

    let epsScore = 2.0;
    let epsReason = '';
    if (ttmEps <= 0) {
      epsScore = 0.0;
      epsReason = `最新四季累積 EPS 虧損 (${ttmEps} 元)`;
    } else if (e4 < 0 || ttmEps <= 1) {
      epsScore = 1.0;
      epsReason = e4 < 0
        ? `最新一季出現虧損 (EPS ${e4} 元，近四季累積 ${ttmEps} 元)`
        : `最新四季累積 EPS ${ttmEps} 元 (0~1元區間)`;
    } else if (ttmEps > 5) {
      epsScore = 4.0;
      epsReason = `最新四季累積 EPS 達 ${ttmEps} 元 (> 5 元)`;
    } else if (ttmEps > 3) {
      epsScore = 3.0;
      epsReason = `最新四季累積 EPS 達 ${ttmEps} 元 (3~5 元)`;
    } else {
      epsScore = 2.0;
      epsReason = `最新四季累積 EPS 達 ${ttmEps} 元 (1~3 元)`;
    }

    // 5. 存貨 (周轉率) 評分標準 - Sheet Rows A26:C32
    let invScore = null;
    let invReason = '';
    if (stock.noInventory || qWin4.every((q) => q.invTurnover === null || q.invTurnover === undefined)) {
      invScore = null;
      invReason = '產業屬性為無庫存或低庫存者（不評分，以5項計算均分）';
    } else {
      const inv = qWin4.map((q) => toNum(q.invTurnover));
      const v1 = inv[0] || 0.01, v2 = inv[1] || 0.01, v3 = inv[2] || 0.01, v4 = inv[3] || 0.01;
      const invAvg4 = round2(mean(inv));
      const d12 = (v1 - v2) / v1;
      const d23 = (v2 - v3) / v2;
      const d34 = (v3 - v4) / v3;
      const twoConsec20 =
        (v2 < v1 && v3 < v2 && (v1 - v3) / v1 >= 0.20) ||
        (v3 < v2 && v4 < v3 && (v2 - v4) / v2 >= 0.20);

      if (d34 >= 0.20) {
        invScore = 0.0;
        invReason = `最新季存貨周轉率 (${v4}次) 較上季 (${v3}次) 下跌逾 20%`;
      } else if (d12 >= 0.20 || d23 >= 0.20) {
        invScore = 1.0;
        invReason = `近四季曾出現單季 20% 以上跌幅 (四平均 ${invAvg4} 次)`;
      } else if (twoConsec20) {
        invScore = 2.0;
        invReason = `近四季連續兩季下跌且累積跌幅逾 20% (平均 ${invAvg4} 次)`;
      } else if (invAvg4 >= 1.5) {
        invScore = 4.0;
        invReason = `近四季穩定不下跌且平均 ${invAvg4} 次 >= 1.5 次`;
      } else {
        invScore = 3.0;
        invReason = `近四季穩定不下跌，平均 ${invAvg4} 次 (< 1.5 次)`;
      }
    }

    // 6. 自由現金流量評分標準 - Sheet Rows A33:C38
    const fcf6 = qWin6.map((q) => toNum(q.fcfM));
    const fcf4 = fcf6.slice(-4);
    const all6Pos = fcf6.every((v) => v > 0);
    const sum6 = Math.round(fcf6.reduce((s, v) => s + v, 0));
    const sum4 = Math.round(fcf4.reduce((s, v) => s + v, 0));

    let fcfScore = 2.0;
    let fcfReason = '';
    if (all6Pos) {
      fcfScore = 4.0;
      fcfReason = `連續六季自由現金流皆為正數 (近6季合計 +${sum6.toLocaleString()} 百萬)`;
    } else if (sum6 > 0 && sum4 > 0) {
      fcfScore = 3.0;
      fcfReason = `近6季累積 (+${sum6.toLocaleString()}) 與近4季累積 (+${sum4.toLocaleString()}) 皆為正數`;
    } else if (sum6 <= 0 && sum4 > 0) {
      fcfScore = 2.0;
      fcfReason = `近6季累積為負 (${sum6.toLocaleString()})，但近4季轉正 (+${sum4.toLocaleString()})`;
    } else if (sum6 > 0 && sum4 <= 0) {
      fcfScore = 1.0;
      fcfReason = `近6季累積為正 (+${sum6.toLocaleString()})，但近4季轉負 (${sum4.toLocaleString()})`;
    } else {
      fcfScore = 0.0;
      fcfReason = `近6季累積 (${sum6.toLocaleString()}) 與近4季累積 (${sum4.toLocaleString()}) 皆為負數`;
    }

    const isSyncedSource = stock.dataSource === 'finmind-live' || stock.dataSource === 'finmind-batch';
    const isSeedFallback = Boolean(opts?.allowSeedFallback) && !stock.dataSource && allQ.length >= 6;
    const hasRealFinancials = (isSyncedSource && allQ.length >= 4) || isSeedFallback;
    if (!hasRealFinancials) {
      opScore = null; opReason = '待同步完整財報';
      profitScore = null; profitReason = '待同步完整財報';
      epsScore = null; epsReason = '待同步完整財報';
      invScore = null; invReason = '待同步完整財報';
      fcfScore = null; fcfReason = '待同步完整財報';
    }

    const items = [
      { key: 'revGrowth', label: '營收成長性', score: revScore, reason: revReason },
      { key: 'opMargin', label: '營業利益率', score: opScore, reason: opReason },
      { key: 'profitGrowth', label: '獲利成長性', score: profitScore, reason: profitReason },
      { key: 'eps', label: '獲利能力 (EPS)', score: epsScore, reason: epsReason },
      { key: 'invTurnover', label: '存貨周轉率', score: invScore, excluded: invScore === null, reason: invReason },
      { key: 'fcf', label: '自由現金流量', score: fcfScore, reason: fcfReason }
    ];

    const scoredItems = items.filter((i) => i.score !== null);
    const totalScore = hasRealFinancials && scoredItems.length > 0 ? round2(scoredItems.reduce((s, i) => s + i.score, 0)) : null;
    const avgScore = hasRealFinancials && scoredItems.length > 0 ? round2(totalScore / scoredItems.length) : null;

    let grade = '待同步';
    if (avgScore !== null) {
      grade = 'C';
      if (avgScore >= 3.6) grade = 'AA';
      else if (avgScore >= 3.1) grade = 'A';
      else if (avgScore >= 2.5) grade = 'BB';
      else if (avgScore >= 1.8) grade = 'B';
    }

    const byKey = {};
    for (const it of items) byKey[it.key] = it.score;

    return {
      refQuarter: qWin4[qWin4.length - 1]?.q || '',
      refMonth: mWin6[mWin6.length - 1]?.ym || '',
      totalScore,
      maxTotalScore: scoredItems.length * 4,
      scoredCount: scoredItems.length,
      avgScore,
      grade,
      byKey,
      items
    };
  },

  /**
   * Evaluate Current (T0), Previous Month (M-1), and Previous Quarter (Q-1) Six-Indicator Scores
   * for MoM and QoQ score comparison screening and health check display.
   */
  evaluateSixIndicatorsWithHistory(stock, opts = {}) {
    const current = this.scoreSixIndicatorsAtWindow(stock, 0, 0, opts);
    const prevMonth = this.scoreSixIndicatorsAtWindow(stock, 0, 1, opts);
    const prevQuarter = this.scoreSixIndicatorsAtWindow(stock, 1, 3, opts);

    const deltaMoM = current.avgScore !== null && prevMonth.avgScore !== null ? round2(current.avgScore - prevMonth.avgScore) : null;
    const deltaQoQ = current.avgScore !== null && prevQuarter.avgScore !== null ? round2(current.avgScore - prevQuarter.avgScore) : null;

    const itemComparisons = current.items.map((curItem) => {
      const m1Score = prevMonth.byKey[curItem.key];
      const q1Score = prevQuarter.byKey[curItem.key];
      return {
        ...curItem,
        prevMonthScore: m1Score,
        prevQuarterScore: q1Score,
        deltaMoM: curItem.score !== null && m1Score !== null ? round2(curItem.score - m1Score) : 0,
        deltaQoQ: curItem.score !== null && q1Score !== null ? round2(curItem.score - q1Score) : 0
      };
    });

    const mList = stock.monthlyRevenues || [];
    const monthlySeries = [];
    for (let mOffset = 11; mOffset >= 0; mOffset--) {
      const qOffset = Math.floor(mOffset / 3);
      const win = this.scoreSixIndicatorsAtWindow(stock, qOffset, mOffset, opts);
      const mRec = mList[mList.length - 1 - mOffset];
      let label = mRec?.month || mRec?.date || `M-${mOffset}`;
      if (label.length >= 7) label = label.slice(0, 7);
      monthlySeries.push({
        label,
        avgScore: win.avgScore,
        byKey: win.byKey
      });
    }

    return {
      current,
      prevMonth,
      prevQuarter,
      deltaMoM,
      deltaQoQ,
      itemComparisons,
      monthlySeries
    };
  },

  /**
   * Build rolling 4-quarter six-indicator score series for a TW stock.
   */
  buildTwScoreSeries(stock) {
    const allQ = Array.isArray(stock?.quarters) ? stock.quarters : [];
    const hasFinFields = allQ.some((q) => q && (q.opMargin !== undefined || q.eps !== undefined));
    const evalStock = (!stock?.dataSource && allQ.length >= 4 && hasFinFields)
      ? { ...stock, dataSource: 'finmind-batch' }
      : stock;
    const twScoreSeries = [];
    for (let idx = 0; idx < allQ.length; idx++) {
      const qKey = String(allQ[idx]?.q || '');
      if (!qKey) continue;
      if (idx + 1 < 4) {
        twScoreSeries.push({ period: qKey, score: null });
        continue;
      }
      const qOffset = allQ.length - 1 - idx;
      const mOffset = qOffset * 3;
      const win = this.scoreSixIndicatorsAtWindow(evalStock, qOffset, mOffset, { allowSeedFallback: false });
      twScoreSeries.push({ period: qKey, score: win.avgScore });
    }
    return twScoreSeries;
  },

  /**
   * ⏳ 台股時光機驗證：逐季回推六大指標分數，對照 eventBacktest 股價變化計算一致性評分
   */
  getTimeMachineReport(stock, opts = {}) {
    const twScoreSeries = this.buildTwScoreSeries(stock);
    return evaluateTimeMachine(stock, {
      market: 'TW',
      horizon: opts.horizon || 'T60',
      twScoreSeries
    });
  },

  /**
   * 🤖 讀取 / 儲存 / 重設台股 AI 校準 SOP 參數（安全降級，Node.js 環境不報錯）
   */
  getActiveSopCalibration() {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(TW_SOP_CALIBRATION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.params) return null;
      const norm = normalizeSopParams('TW', parsed.params);
      return {
        market: 'TW',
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
    const norm = normalizeSopParams('TW', params || {});
    const record = {
      market: 'TW',
      params: norm.params,
      regime: String(regime || '').trim(),
      rationale: String(rationale || '').trim(),
      updatedAt: new Date().toISOString()
    };
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(TW_SOP_CALIBRATION_STORAGE_KEY, JSON.stringify(record));
      }
    } catch (_) {}
    this._marketSopAccCache.clear();
    return record;
  },

  resetActiveSopCalibration() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(TW_SOP_CALIBRATION_STORAGE_KEY);
      }
    } catch (_) {}
    this._marketSopAccCache.clear();
  },

  /**
   * 🎯 台股個股 SOP 準確度驗證（支援自訂 sopParams，未傳時自動套用已保存之 AI 校準參數）
   */
  getSopAccuracy(stock, opts = {}) {
    const report = opts.report || this.getTimeMachineReport(stock, opts);
    const activeParams = opts.sopParams !== undefined
      ? opts.sopParams
      : (this.getActiveSopCalibration()?.params || undefined);
    return evaluateSopAccuracy(stock, {
      market: 'TW',
      horizon: opts.horizon || 'T60',
      sopParams: activeParams,
      report
    });
  },

  /**
   * 🎯 台股全市場 SOP 整體準確度基準（與美股完全分開統計，具快取避免重複掃描）
   */
  getMarketSopAccuracy(opts = {}) {
    const stocks = Array.isArray(opts.stocks)
      ? opts.stocks
      : (Array.isArray(this._universeIndex?.stocks) && this._universeIndex.stocks.length > 0
        ? this._universeIndex.stocks
        : GoodStockData.getAllStocks());
    const horizon = opts.horizon || 'T60';
    const effectiveParams = opts.sopParams !== undefined
      ? opts.sopParams
      : (this.getActiveSopCalibration()?.params || undefined);
    const paramsSig = effectiveParams ? JSON.stringify(effectiveParams) : 'DEFAULT';
    const cacheKey = opts.stocks ? null : `${this._universeIndex?.updatedAt || 'seed'}:${stocks.length}:${horizon}:${paramsSig}`;
    if (cacheKey && this._marketSopAccCache.has(cacheKey)) {
      return this._marketSopAccCache.get(cacheKey);
    }
    const res = evaluateMarketSopAccuracy(stocks, {
      market: 'TW',
      horizon,
      sopParams: effectiveParams,
      getScoreSeries: (s) => this.buildTwScoreSeries(s)
    });
    if (cacheKey) {
      if (this._marketSopAccCache.size > 24) this._marketSopAccCache.clear();
      this._marketSopAccCache.set(cacheKey, res);
    }
    return res;
  },

  /**
   * ⚡ 台股雙引擎策略分流評估（逆勢左側 vs 順勢右側）
   */
  evaluateDualEngine(stock, opts = {}) {
    return evaluateDualEngine(stock, { market: 'TW', ...opts });
  },

  buildDualEngineAiPrompt(stock, evalResult = null) {
    return buildDualEngineAiPrompt(stock, evalResult, { market: 'TW' });
  },

  summarizeDualEngine(stocks) {
    return summarizeDualEngineUniverse(stocks, { market: 'TW' });
  },

  DUAL_ENGINE_META,

  /**
   * 🤖 台股 SOP 參數校準 A/B 對照（供 AI 校準參數使用）
   */
  compareSopParams(candidateParams = {}, opts = {}) {
    const stocks = Array.isArray(opts.stocks)
      ? opts.stocks
      : (Array.isArray(this._universeIndex?.stocks) && this._universeIndex.stocks.length > 0
        ? this._universeIndex.stocks
        : GoodStockData.getAllStocks());
    return compareSopParams(stocks, opts.baselineParams || {}, candidateParams, {
      market: 'TW',
      horizon: opts.horizon || 'T60',
      getScoreSeries: (s) => this.buildTwScoreSeries(s)
    });
  },

  /**
   * 🤖 產生台股 AI 參數校準 Prompt（自動注入大盤風險溫度計與時光機基準）
   */
  buildSopCalibrationPrompt(opts = {}) {
    const active = this.getActiveSopCalibration();
    const activeParams = opts.activeParams || active?.params || {};
    const benchmarkT60 = opts.benchmarkT60 || this.getMarketSopAccuracy({ horizon: 'T60', sopParams: activeParams, stocks: opts.stocks });
    const benchmarkT20 = opts.benchmarkT20 || this.getMarketSopAccuracy({ horizon: 'T20', sopParams: activeParams, stocks: opts.stocks });
    let macroContext = opts.macroContext || '';
    if (!macroContext) {
      try {
        const mr = this.getTwseMacroRisk();
        if (mr) macroContext = `台股大盤風險溫度計：${mr.label || mr.level || '—'}（${mr.detail || '無詳細說明'}）`;
      } catch (_) {}
    }
    return buildSopCalibrationPrompt({
      market: 'TW',
      macroContext,
      benchmarkT60,
      benchmarkT20,
      activeParams,
      now: opts.now
    });
  },

  parseAiSopCalibration(rawText) {
    return parseAiSopCalibrationResponse(rawText, 'TW');
  },

  /**
   * 📋 預覽套用 AI 參數後的台股篩選清單與增減差異（不更動原選股主清單）
   */
  previewSopFilteredStocks(candidateParams = {}, opts = {}) {
    const stocks = Array.isArray(opts.stocks)
      ? opts.stocks
      : (Array.isArray(this._universeIndex?.stocks) && this._universeIndex.stocks.length > 0
        ? this._universeIndex.stocks
        : GoodStockData.getAllStocks());
    return previewSopFilteredStocks(stocks, candidateParams, {
      market: 'TW',
      baselineParams: opts.baselineParams || {},
      getScoreSeries: (s) => this.buildTwScoreSeries(s),
      limit: opts.limit || 30
    });
  },

  getSopCalibrationSchema() {
    return getSopCalibrationSchema('TW');
  },

  /**
   * ⏳ 台股月營收時光機（截斷至指定月份，剩餘月份可預估並回推全年營收年增率）
   */
  getRevenueTimeMachine(stock, cutoffYm = null, opts = {}) {
    return buildTwRevenueTimeMachine(stock, cutoffYm, opts);
  },

  /**
   * 7 Financial Landmines Check (財務地雷 7 項檢查)
   * Rigorous evaluation of core operations, net profit, consecutive losses,
   * non-operating reliance, free cash flow (recent & 4Q cumulative),
   * revenue momentum (quarterly & recent 3-month YoY), and inventory turnover health.
   */
  checkSevenLandmines(stock) {
    const qList = stock.quarters || [];
    const q0 = qList[qList.length - 1] || {};
    const q1 = qList[qList.length - 2] || {};
    const q2 = qList[qList.length - 3] || {};
    const q3 = qList[qList.length - 4] || {};
    const q4 = qList[qList.length - 5] || qList[0] || {};
    const qWin4 = qList.slice(-4);

    const mList = stock.monthlyRevenues || [];
    const mWin3 = mList.slice(-3);
    const m0 = mList[mList.length - 1] || {};
    const avgRevYoY3M = mWin3.length
      ? round2(mWin3.reduce((s, m) => s + toNum(m.yoy), 0) / mWin3.length)
      : toNum(q0.revYoY);

    const opMargin0 = toNum(q0.opMargin);
    const opMargin1 = toNum(q1.opMargin);
    const netMargin0 = toNum(q0.netMargin);
    const eps0 = toNum(q0.eps);
    const eps1 = toNum(q1.eps);
    const fcf0 = toNum(q0.fcfM);
    const fcf4Sum = Math.round(qWin4.reduce((s, q) => s + toNum(q.fcfM), 0));
    const revYoY0 = toNum(q0.revYoY);
    const inv0 = toNum(q0.invTurnover);
    const inv1 = toNum(q1.invTurnover);
    const inv4 = toNum(q4.invTurnover);
    const diffMargin = round2(netMargin0 - opMargin0);
    const lossQuarters4 = qWin4.filter((q) => toNum(q.eps) < 0).length;

    // 1. 本業虧損或營益率大幅惡化
    const opDropPct = opMargin1 > 0 ? round2(((opMargin1 - opMargin0) / opMargin1) * 100) : 0;
    const hitOpLoss = opMargin0 < 0 || (opMargin1 >= 5 && opDropPct >= 30);

    // 2. 稅後虧損（最新季 EPS <= 0）
    const hitNetLoss = eps0 <= 0;

    // 3. 連續虧損或近四季 ≥2 季虧損
    const hitConsecLoss = (eps0 < 0 && eps1 < 0) || lossQuarters4 >= 2;

    // 4. 獲利靠業外（稅後淨利率高於營業利益率 > 3.0 個百分點，或本業低迷靠業外撐場）
    const hitNonOp = diffMargin > 3.0 || (opMargin0 < 3.0 && netMargin0 > opMargin0 + 1.5);

    // 5. 自由現金流為負（最新一季燒錢 < 0 或近四季累計自由現金流為負）
    const hitFcfNeg = fcf0 < 0 || fcf4Sum < 0;

    // 6. 營收動能衰退（最新季營收年增率 < 0，或最新月營收年增率 < 0，或近3月平均年增 < 0）
    const hitRevDecline = revYoY0 < 0 || toNum(m0.yoy) < 0 || avgRevYoY3M < 0;

    // 7. 存貨去化惡化（周轉率較去年同季年減 >= 5%，或較上季季減 >= 10%，或存貨周轉率過低 < 0.8 次）
    const invYoYDropPct = inv4 > 0 ? round2(((inv4 - inv0) / inv4) * 100) : 0;
    const invQoQDropPct = inv1 > 0 ? round2(((inv1 - inv0) / inv1) * 100) : 0;
    const hitInvSlow = !stock.noInventory && (invYoYDropPct >= 5.0 || invQoQDropPct >= 10.0 || (inv0 > 0 && inv0 < 0.8));

    const items = [
      {
        id: 'op_loss',
        label: '本業虧損或驟降（營益率為負或季減逾30%）',
        hit: hitOpLoss,
        detail: `${q0.q || '最新季'} 營業利益率 ${opMargin0.toFixed(2)}%（上季 ${opMargin1.toFixed(2)}%${opDropPct > 0 ? `，季減 ${opDropPct}%` : ''}）`
      },
      {
        id: 'net_loss',
        label: '稅後虧損（單季 EPS ≤ 0）',
        hit: hitNetLoss,
        detail: `${q0.q || '最新季'} EPS ${eps0.toFixed(2)} 元`
      },
      {
        id: 'consec_loss',
        label: '連續或頻繁虧損（近四季 ≥2 季虧損）',
        hit: hitConsecLoss,
        detail: lossQuarters4 > 0
          ? `近四季共有 ${lossQuarters4} 季虧損 (${qWin4.map((q) => `${q.q}:${toNum(q.eps).toFixed(2)}`).join(', ')})`
          : '近四季皆為獲利'
      },
      {
        id: 'non_op_rely',
        label: '獲利靠業外（淨利率＞營益率逾 3 個百分點）',
        hit: hitNonOp,
        detail: `淨利率(歸母) ${netMargin0.toFixed(2)}% − 營業利益率 ${opMargin0.toFixed(2)}% = ${diffMargin >= 0 ? '+' : ''}${diffMargin.toFixed(2)} pp`
      },
      {
        id: 'fcf_neg',
        label: '自由現金流為負（單季或近四季累計燒錢）',
        hit: hitFcfNeg,
        detail: `${q0.q || '最新季'} FCF ${fcf0.toLocaleString()} 百萬（近四季累計 ${fcf4Sum >= 0 ? '+' : ''}${fcf4Sum.toLocaleString()} 百萬）`
      },
      {
        id: 'rev_decline',
        label: '營收動能衰退（季營收或最新月營收年增為負）',
        hit: hitRevDecline,
        detail: `${q0.q || '最新季'} 營收年增 ${revYoY0.toFixed(1)}% ｜ 最新月(${m0.ym || '-'}) 年增 ${toNum(m0.yoy).toFixed(1)}%`
      },
      {
        id: 'inv_slowdown',
        label: '存貨去化變慢（周轉率年減≥5% / 季減≥10% / 低於0.8次）',
        hit: hitInvSlow,
        detail: stock.noInventory
          ? '無存貨產業（免檢）'
          : `最新季周轉率 ${inv0.toFixed(2)} 次（上季 ${inv1.toFixed(2)} 次，去年同季 ${inv4.toFixed(2)} 次）`
      }
    ];

    const hitCount = items.filter((i) => i.hit).length;
    return {
      hitCount,
      totalCount: items.length,
      items
    };
  },

  /**
   * Growth Power Analysis (成長力分析 QoQ vs YoY)
   * Matches screenshot: 營收(%), 營益率(pp), 淨利率(pp), EPS(%)
   */
  computeGrowthAnalysis(stock) {
    const qList = stock.quarters || [];
    const q0 = qList[qList.length - 1] || {};
    const q1 = qList[qList.length - 2] || q0;
    const q4 = qList[qList.length - 5] || qList[0] || q0;

    const pctDiff = (cur, base) => (Math.abs(base) > 0 ? round2(((cur - base) / Math.abs(base)) * 100) : 0);
    const ppDiff = (cur, base) => round2(cur - base);

    const qRev = (q) => toNum(q?.revenueM ?? q?.revM);

    return {
      latestQ: q0.q || '2026Q2',
      prevQ: q1.q || '2026Q1',
      prevYearQ: q4.q || '2025Q2',
      rows: [
        {
          label: '營收(季,百萬)',
          latestVal: qRev(q0).toLocaleString(),
          qoq: pctDiff(qRev(q0), qRev(q1)),
          yoy: pctDiff(qRev(q0), qRev(q4)),
          unit: '%'
        },
        {
          label: '營業利益率(%)',
          latestVal: `${toNum(q0.opMargin).toFixed(2)}%`,
          qoq: ppDiff(toNum(q0.opMargin), toNum(q1.opMargin)),
          yoy: ppDiff(toNum(q0.opMargin), toNum(q4.opMargin)),
          unit: ' pp'
        },
        {
          label: '淨利率(歸母)(%)',
          latestVal: `${toNum(q0.netMargin).toFixed(2)}%`,
          qoq: ppDiff(toNum(q0.netMargin), toNum(q1.netMargin)),
          yoy: ppDiff(toNum(q0.netMargin), toNum(q4.netMargin)),
          unit: ' pp'
        },
        {
          label: 'EPS(元)',
          latestVal: toNum(q0.eps).toFixed(2),
          qoq: pctDiff(toNum(q0.eps), toNum(q1.eps)),
          yoy: pctDiff(toNum(q0.eps), toNum(q4.eps)),
          unit: '%'
        }
      ]
    };
  },

  /**
   * Estimate 1-Year and 3-Year Target Prices (PE Bands × Optimistic/Neutral/Pessimistic Scenarios)
   * Matches screenshot: 股價走勢 vs 目標價 (PE=20/30/40 × 樂觀/中性/悲觀)
   */
  estimateTargetPrices(stock, customOpts = {}) {
    const qList = stock.quarters || [];
    const last4 = qList.slice(-4);
    const ttmEps = Math.max(0.5, round2(last4.reduce((s, q) => s + toNum(q.eps), 0)));
    const latestRevYoY = Math.max(5, Math.min(60, toNum(qList[qList.length - 1]?.revYoY, 20)));

    const horizon = customOpts.horizon === 3 ? 3 : 1; // 1-year or 3-year

    // Determine current PE and dynamic PE bands
    const currentPrice = toNum(stock.price, 0);
    let currentPe = null;
    let peSource = 'fallback';

    if (currentPrice > 0 && ttmEps > 0) {
      currentPe = round2(currentPrice / ttmEps);
      peSource = 'dynamic-live';
    } else if (toNum(stock.pe, 0) > 0) {
      currentPe = toNum(stock.pe);
      peSource = 'dynamic-static';
    }

    let peBands;
    if (Array.isArray(customOpts.peBands) && customOpts.peBands.length === 3) {
      peBands = customOpts.peBands.map((n) => Math.max(0.1, toNum(n, 20)));
      peSource = 'custom';
    } else if (currentPe && currentPe > 0) {
      // Dynamic bands around current PE: [0.8x, 1.0x, 1.25x]
      if (currentPe >= 10) {
        let b1 = Math.round(currentPe * 0.8);
        let b2 = Math.round(currentPe);
        let b3 = Math.round(currentPe * 1.25);
        if (b1 < 1) b1 = 1;
        if (b2 <= b1) b2 = b1 + 1;
        if (b3 <= b2) b3 = b2 + 1;
        peBands = [b1, b2, b3];
      } else {
        let b1 = round2(Math.round(currentPe * 0.8 * 10) / 10);
        let b2 = round2(Math.round(currentPe * 10) / 10);
        let b3 = round2(Math.round(currentPe * 1.25 * 10) / 10);
        if (b1 < 0.5) b1 = 0.5;
        if (b2 <= b1) b2 = round2(b1 + 0.5);
        if (b3 <= b2) b3 = round2(b2 + 0.5);
        peBands = [b1, b2, b3];
      }
    } else {
      peBands = stock.peBands || [12, 16, 20];
      peSource = 'fallback';
    }

    // Growth multipliers for Optimistic / Neutral / Pessimistic
    const gOpt = Math.min(0.55, Math.max(0.18, (latestRevYoY * 0.9) / 100));
    const gNeu = Math.min(0.35, Math.max(0.10, (latestRevYoY * 0.55) / 100));
    const gPes = Math.min(0.15, Math.max(-0.05, (latestRevYoY * 0.2) / 100));

    const epsOpt = round2(ttmEps * Math.pow(1 + gOpt, horizon));
    const epsNeu = round2(ttmEps * Math.pow(1 + gNeu, horizon));
    const epsPes = round2(ttmEps * Math.pow(1 + gPes, horizon));

    const lines = [];
    const colors = [
      ['#a3e635', '#84cc16', '#4d7c0f'],
      ['#fb923c', '#eab308', '#16a34a'],
      ['#f43f5e', '#f59e0b', '#65a30d']
    ];

    peBands.forEach((pe, peIdx) => {
      lines.push({
        pe,
        scenario: '樂觀',
        eps: epsOpt,
        targetPrice: Math.round(epsOpt * pe),
        color: colors[peIdx]?.[0] || '#f43f5e'
      });
      lines.push({
        pe,
        scenario: '中性',
        eps: epsNeu,
        targetPrice: Math.round(epsNeu * pe),
        color: colors[peIdx]?.[1] || '#eab308'
      });
      lines.push({
        pe,
        scenario: '悲觀',
        eps: epsPes,
        targetPrice: Math.round(epsPes * pe),
        color: colors[peIdx]?.[2] || '#22c55e'
      });
    });

    return {
      horizon,
      ttmEps,
      currentPe,
      peSource,
      peBands,
      scenarios: {
        optimistic: { label: '樂觀', growthPct: round2(gOpt * 100), eps: epsOpt },
        neutral: { label: '中性', growthPct: round2(gNeu * 100), eps: epsNeu },
        pessimistic: { label: '悲觀', growthPct: round2(gPes * 100), eps: epsPes }
      },
      lines
    };
  },

  /**
   * Dual-Stock PK Comparison (雙股 PK 對比：股價與價差、八季財報、三年營收、六大指標)
   */
  compareDualStocks(state, codeA = '5274', codeB = '2059') {
    const universe = this.getEnrichedUniverse(state);
    const cleanA = String(codeA || '5274').replace(/\.TW$/i, '').trim();
    const cleanB = String(codeB || '2059').replace(/\.TW$/i, '').trim();
    const stockA = universe.find((s) => s.code === cleanA || s.name === cleanA) || universe[1] || universe[0];
    const stockB = universe.find((s) => s.code === cleanB || s.name === cleanB) || universe[2] || universe[0];

    const priceSeries = (stockA.monthlyPrices || []).map((pA, idx) => {
      const pB = stockB.monthlyPrices?.[idx] || { ym: pA.ym, close: 0 };
      const spread = round2(toNum(pA.close) - toNum(pB.close));
      return {
        ym: pA.ym,
        closeA: toNum(pA.close),
        closeB: toNum(pB.close),
        spread
      };
    });

    const qA8 = (stockA.quarters || []).slice(-8);
    const qB8 = (stockB.quarters || []).slice(-8);
    const quarterSeries = qA8.map((qA, idx) => {
      const qB = qB8[idx] || {};
      return {
        q: qA.q,
        opMarginA: toNum(qA.opMargin),
        opMarginB: toNum(qB.opMargin),
        epsA: toNum(qA.eps),
        epsB: toNum(qB.eps),
        revYoYA: toNum(qA.revYoY),
        revYoYB: toNum(qB.revYoY)
      };
    });

    const mA36 = (stockA.monthlyRevenues || []).slice(-36);
    const mB36 = (stockB.monthlyRevenues || []).slice(-36);
    const revenueSeries = mA36.map((mA, idx) => {
      const mB = mB36[idx] || {};
      return {
        ym: mA.ym,
        revMA: toNum(mA.revM),
        revMB: toNum(mB.revM),
        yoyA: toNum(mA.yoy),
        yoyB: toNum(mB.yoy)
      };
    });

    return {
      stockA,
      stockB,
      priceSeries,
      quarterSeries,
      revenueSeries
    };
  },

  /**
   * 5-Mode Full-Market & Portfolio Screener (五大選股引擎)
   * Modes:
   * - 'six_indicators': 六大指標評分選股 (含前月 MoM / 前季 QoQ 評分比較!)
   * - 'strong': 近期強勢股
   * - 'financial': 財務選股 (含財務雙箭頭)
   * - 'trend': 趨勢選股
   * - 'newhigh': 創新高選股 (五面向共振)
   */
  /**
   * Detect universe-wide latest baseline quarter & revenue month with sufficient coverage.
   */
  getUniverseBaselinePeriods(state) {
    const list = this.getEnrichedUniverse(state);
    const qCounts = new Map();
    const mCounts = new Map();

    for (const s of list) {
      const qList = Array.isArray(s.quarters) ? s.quarters : [];
      if (qList.length > 0) {
        const qLabel = String(qList[qList.length - 1]?.q || '').trim();
        if (qLabel) qCounts.set(qLabel, (qCounts.get(qLabel) || 0) + 1);
      }
      const mList = Array.isArray(s.monthlyRevenues) ? s.monthlyRevenues : [];
      if (mList.length > 0) {
        const rawYm = String(mList[mList.length - 1]?.ym || '').trim().replace('-', '/');
        if (rawYm) mCounts.set(rawYm, (mCounts.get(rawYm) || 0) + 1);
      }
    }

    const pickLatestSufficient = (map, fallback) => {
      const entries = Array.from(map.entries());
      if (!entries.length) return { period: fallback, count: 0 };
      const maxCount = Math.max(...entries.map(([, c]) => c));
      const minThreshold = Math.max(1, Math.floor(maxCount * 0.3));
      const qualified = entries.filter(([, c]) => c >= minThreshold);
      qualified.sort((a, b) => b[0].localeCompare(a[0]));
      return { period: qualified[0][0], count: qualified[0][1] };
    };

    const qRes = pickLatestSufficient(qCounts, '2026Q3');
    const mRes = pickLatestSufficient(mCounts, '2026/11');
    return {
      baseQuarter: qRes.period,
      quarterCount: qRes.count,
      baseMonth: mRes.period,
      monthCount: mRes.count
    };
  },

  /**
   * Taiwan Sector-Aware Fair Value Model (Pure function, zero DOM dependency)
   * - Handles Taiwan's 4 archetypes: TECH_CAPEX, CYCLICAL, FIN_CONST, CASH_COW
   * - De-cumulates Taiwan YTD quarterly FCF (fcfM) and smooths over 2 years (8 quarters)
   * - Adds Cyclical Position Alert (PEAK_RISK / TROUGH_TURN / NEUTRAL) for cyclical stocks
   */
  estimateTwFairValue(stock, overrides = {}) {
    const code = String(stock?.code || '').trim();
    const industry = String(stock?.industry || '');
    const price = toNum(stock?.price, 0);
    const marketCap = toNum(stock?.marketCap, 0); // 億元新台幣
    const pb = stock?.pb !== null && stock?.pb !== undefined && Number(stock.pb) > 0 ? Number(stock.pb) : null;
    const divYield = stock?.yield !== null && stock?.yield !== undefined && Number(stock.yield) > 0 ? Number(stock.yield) : null;
    const quarters = Array.isArray(stock?.quarters) ? stock.quarters : [];
    const monthly = Array.isArray(stock?.monthlyRevenues) ? stock.monthlyRevenues : [];
    const avgSix = stock?.sixEval?.current?.avgScore ?? null;
    const latestOpMargin = toNum(quarters[quarters.length - 1]?.opMargin, 0);

    const STAR_TABLE = {
      5: { stars: 5, label: '★★★★★', short: '5★ 大幅低估', tone: 'emerald', score: 25 },
      4: { stars: 4, label: '★★★★☆', short: '4★ 低估具邊際', tone: 'emerald', score: 20 },
      3: { stars: 3, label: '★★★☆☆', short: '3★ 合理價', tone: 'blue', score: 13 },
      2: { stars: 2, label: '★★☆☆☆', short: '2★ 估值偏貴', tone: 'amber', score: 6 },
      1: { stars: 1, label: '★☆☆☆☆', short: '1★ 嚴重高估', tone: 'rose', score: 0 }
    };

    // Exclude ETFs or missing price
    const isEtf = /^00\d+/.test(code) || /ETF/i.test(industry);
    if (isEtf || price <= 0) {
      return {
        applicable: false,
        archetype: 'ETF_OR_INVALID',
        modelType: '不適用',
        reason: isEtf ? 'ETF 不適用個股公允價模型' : '缺少有效股價資料',
        fairValue: null,
        priceToFairValue: null,
        marginOfSafetyPct: null,
        upsidePct: null,
        stars: null,
        starMeta: null,
        cycleAlert: null
      };
    }

    // 1. Classify Taiwan stock archetype
    let archetype = 'CASH_COW';
    let archetypeLabel = '穩健現金牛';
    if (/金融|保險|建材營造|證券/.test(industry)) {
      archetype = 'FIN_CONST';
      archetypeLabel = '金融/營建';
    } else if (/航運|鋼鐵|水泥|塑膠|造紙|玻璃|油電|橡膠|紡織|化學工業/.test(industry)) {
      archetype = 'CYCLICAL';
      archetypeLabel = '景氣循環';
    } else if (/半導體|電腦|電子|光電|通信網路|資訊服務|電機機械/.test(industry)) {
      archetype = 'TECH_CAPEX';
      archetypeLabel = '科技/高資本支出';
    }

    // 2. Compute TTM EPS & 8-quarter normalized annualized EPS
    const last4Q = quarters.slice(-4);
    const last8Q = quarters.slice(-8);
    const ttmEps = last4Q.length >= 4
      ? round2(last4Q.reduce((s, q) => s + toNum(q.eps, 0), 0))
      : (stock?.pe && Number(stock.pe) > 0 ? round2(price / Number(stock.pe)) : null);
    const normEps = last8Q.length >= 4
      ? round2((last8Q.reduce((s, q) => s + toNum(q.eps, 0), 0) / last8Q.length) * 4)
      : ttmEps;

    // 3. De-cumulate Taiwan YTD quarterly fcfM and smooth over up to 2 annual periods
    const byYear = new Map();
    for (const q of quarters) {
      const m = String(q?.q || '').match(/^(\d{4})Q([1-4])$/);
      if (!m) continue;
      const yr = Number(m[1]);
      const qn = Number(m[2]);
      if (q.fcfM === null || q.fcfM === undefined || !Number.isFinite(Number(q.fcfM))) continue;
      if (!byYear.has(yr)) byYear.set(yr, {});
      byYear.get(yr)[qn] = Number(q.fcfM);
    }
    const annualFcfs = [];
    const sortedYears = Array.from(byYear.keys()).sort((a, b) => a - b);
    for (const yr of sortedYears) {
      const ym = byYear.get(yr);
      if (Number.isFinite(ym[4])) {
        annualFcfs.push(ym[4]);
      } else if (yr === sortedYears[sortedYears.length - 1]) {
        // Latest partial year -> build TTM FCF using prior year's Q4 - sameQ
        const latestQn = Math.max(...Object.keys(ym).map(Number));
        const prevYm = byYear.get(yr - 1);
        if (prevYm && Number.isFinite(prevYm[4]) && Number.isFinite(prevYm[latestQn])) {
          annualFcfs.push(ym[latestQn] + (prevYm[4] - prevYm[latestQn]));
        }
      }
    }
    const recentAnnualFcfs = annualFcfs.slice(-2);
    const smoothedAnnualFcfM = recentAnnualFcfs.length
      ? (recentAnnualFcfs.reduce((a, b) => a + b, 0) / recentAnnualFcfs.length)
      : null;
    // marketCap is in 億元 (= 100 百萬元), fcfM is in 百萬元
    const fcfPerShare = (smoothedAnnualFcfM !== null && smoothedAnnualFcfM > 0 && marketCap > 0)
      ? price * (smoothedAnnualFcfM / (marketCap * 100))
      : null;

    // 4. Quality / Moat tier & conservative growth rate
    const moatKey = (avgSix !== null && avgSix >= 3.2 && latestOpMargin >= 15) ? 'WIDE'
      : (avgSix !== null && avgSix >= 2.4 && latestOpMargin >= 8) ? 'NARROW'
        : 'NONE';
    const defaultFade = moatKey === 'WIDE' ? 8 : moatKey === 'NARROW' ? 5 : 2;
    const defaultWaccPct = moatKey === 'WIDE' ? 8.5 : moatKey === 'NARROW' ? 9.5 : 10.5;
    const waccPct = clamp(overrides.discountRatePct !== undefined ? Number(overrides.discountRatePct) : defaultWaccPct, 6.0, 15.0);
    const fadeYears = clamp(overrides.fadeYears !== undefined ? Number(overrides.fadeYears) : defaultFade, 0, 12);

    const qRevYoYs = last4Q.map((q) => (q.revYoY !== null && q.revYoY !== undefined ? Number(q.revYoY) : null)).filter((v) => v !== null && Number.isFinite(v) && v !== 0);
    const latestMonthYoY = monthly.length && monthly[monthly.length - 1]?.yoy !== undefined ? Number(monthly[monthly.length - 1].yoy) : null;
    let rawG = 6.0;
    if (qRevYoYs.length && latestMonthYoY !== null && Number.isFinite(latestMonthYoY)) {
      const avgQ = qRevYoYs.reduce((a, b) => a + b, 0) / qRevYoYs.length;
      rawG = avgQ * 0.6 + latestMonthYoY * 0.4;
    } else if (qRevYoYs.length) {
      rawG = qRevYoYs.reduce((a, b) => a + b, 0) / qRevYoYs.length;
    } else if (latestMonthYoY !== null && Number.isFinite(latestMonthYoY)) {
      rawG = latestMonthYoY;
    }
    const defaultGrowthPct = round2(clamp(rawG, -5, 20));
    const growthRatePct = clamp(overrides.growthRatePct !== undefined ? Number(overrides.growthRatePct) : defaultGrowthPct, -10, 25);

    const runTwDcf = (fcf0, gPct, rPct, fYears) => {
      if (!fcf0 || fcf0 <= 0) return null;
      const g1 = gPct / 100;
      const gTerm = 0.02;
      const r = Math.max(rPct / 100, gTerm + 0.02);
      let pv = 0;
      let fcf = fcf0;
      for (let t = 1; t <= 5; t += 1) {
        fcf *= (1 + g1);
        pv += fcf / Math.pow(1 + r, t);
      }
      for (let k = 1; k <= fYears; k += 1) {
        const t = 5 + k;
        const gFade = g1 - ((g1 - gTerm) * (k / (fYears + 1)));
        fcf *= (1 + gFade);
        pv += fcf / Math.pow(1 + r, t);
      }
      const tv = (fcf * (1 + gTerm)) / (r - gTerm);
      pv += tv / Math.pow(1 + r, 5 + fYears);
      return Number.isFinite(pv) && pv > 0 ? pv : null;
    };

    // 5. Evaluate Cyclical Position Alert (for CYCLICAL archetype)
    let cycleAlert = null;
    if (archetype === 'CYCLICAL') {
      const epsRatio = (normEps && normEps > 0 && ttmEps && ttmEps > 0) ? (ttmEps / normEps) : null;
      const prevOpM = quarters.length >= 2 ? toNum(quarters[quarters.length - 2]?.opMargin, null) : null;
      const opImproving = prevOpM !== null && latestOpMargin > prevOpM;
      const revTurningUp = latestMonthYoY !== null && Number.isFinite(latestMonthYoY) && latestMonthYoY > 0;
      const revTurningDown = latestMonthYoY !== null && Number.isFinite(latestMonthYoY) && latestMonthYoY < 0;

      if ((epsRatio !== null && epsRatio >= 1.3) || (pb !== null && pb > 1.8 && revTurningDown)) {
        cycleAlert = {
          status: 'PEAK_RISK',
          label: '⚠️ 景氣高檔區｜慎防低PE陷阱',
          tone: 'rose',
          advice: '當下獲利高於近 2 年常態水準或高 PB 轉弱，低本益比恐為景氣高點陷阱，慎防追高'
        };
      } else if (pb !== null && pb <= 1.2 && (revTurningUp || opImproving)) {
        cycleAlert = {
          status: 'TROUGH_TURN',
          label: '🟢 景氣谷底轉強｜具下檔保護',
          tone: 'emerald',
          advice: '股價淨值比低 (PB ≤ 1.2) 具淨值支撐，且營收或營益率出現回溫訊號，可分批觀察'
        };
      } else {
        cycleAlert = {
          status: 'NEUTRAL',
          label: '🟡 景氣中性區｜搭配PB判斷',
          tone: 'amber',
          advice: '處於景氣循環中性或磨底階段，建議搭配 PB 淨值與月營收 YoY 轉折判斷，勿單看 PE'
        };
      }
    }

    // 6. Compute Fair Value by Archetype (supports custom fairPe / fairPb overrides)
    const bvps = pb ? (price / pb) : null;
    const yieldValue = (divYield && divYield >= 3.0) ? ((price * (divYield / 100)) / 0.05) : null;
    const customFairPe = overrides.fairPe !== undefined && overrides.fairPe !== null && overrides.fairPe !== '' && Number(overrides.fairPe) > 0
      ? clamp(Number(overrides.fairPe), 1, 80)
      : null;
    const customFairPb = overrides.fairPb !== undefined && overrides.fairPb !== null && overrides.fairPb !== '' && Number(overrides.fairPb) > 0
      ? clamp(Number(overrides.fairPb), 0.2, 15)
      : null;

    let fairValueRaw = null;
    let modelType = '';
    let reason = '';
    let usedFairPe = null;
    let usedFairPb = null;

    if (archetype === 'FIN_CONST') {
      const roePct = (ttmEps && ttmEps > 0 && bvps && bvps > 0) ? (ttmEps / bvps) * 100 : 10;
      const defaultFairPb = round2(clamp(roePct / 10, 0.8, 2.2));
      const fairPb = customFairPb ?? defaultFairPb;
      usedFairPb = fairPb;
      const pbValue = bvps ? bvps * fairPb : null;
      if (pbValue && yieldValue) {
        fairValueRaw = pbValue * 0.6 + yieldValue * 0.4;
        modelType = '金融營建 PB+殖利率';
        reason = `合理 PB ${fairPb.toFixed(2)}x (60%) ＋ 5% 殖利率支撐 (40%)`;
      } else if (pbValue) {
        fairValueRaw = pbValue;
        modelType = '金融營建 PB 估值';
        reason = `依 ROE 推估合理 PB ${fairPb.toFixed(2)}x × 淨值 ${bvps.toFixed(1)} 元`;
      } else if (yieldValue) {
        fairValueRaw = yieldValue;
        modelType = '殖利率支撐估值';
        reason = `依 5% 目標殖利率推估合理價`;
      }
    } else if (archetype === 'CYCLICAL') {
      const defaultCycPe = clamp(10 + (avgSix !== null && avgSix >= 3.0 ? 2 : 0), 9, 13);
      const cycPe = customFairPe ?? defaultCycPe;
      const cycPb = customFairPb ?? 1.15;
      usedFairPe = cycPe;
      usedFairPb = cycPb;
      const epsValue = (normEps && normEps > 0) ? (normEps * cycPe) : null;
      const pbAnchor = bvps ? (bvps * cycPb) : null;
      if (epsValue && pbAnchor) {
        fairValueRaw = epsValue * 0.55 + pbAnchor * 0.45;
        modelType = '景氣循環常態化';
        reason = `近 8 季常態 EPS ${normEps.toFixed(2)} × ${cycPe.toFixed(1)}x (55%) ＋ ${cycPb.toFixed(2)}x PB 淨值錨 (45%)`;
      } else if (pbAnchor) {
        fairValueRaw = pbAnchor;
        modelType = '景氣循環 PB 淨值錨';
        reason = `獲利波動大，改以 ${cycPb.toFixed(2)}x 淨值 (${bvps.toFixed(1)} 元) 作為循環公允錨`;
      }
    } else if (archetype === 'TECH_CAPEX') {
      const defaultFairPe = round2(clamp(12 + Math.max(0, growthRatePct) * 0.45 + (avgSix !== null && avgSix >= 3.0 ? 2.5 : avgSix !== null && avgSix >= 2.5 ? 1 : 0), 11, 22));
      const fairPe = customFairPe ?? defaultFairPe;
      usedFairPe = fairPe;
      const peValue = (ttmEps && ttmEps > 0) ? (ttmEps * fairPe) : null;
      const dcfValue = runTwDcf(fcfPerShare, growthRatePct, waccPct, fadeYears);
      const pbAnchor = (customFairPb && bvps) ? (bvps * customFairPb) : null;
      if (pbAnchor) usedFairPb = customFairPb;

      if (peValue && dcfValue && pbAnchor) {
        fairValueRaw = peValue * 0.50 + pbAnchor * 0.20 + dcfValue * 0.30;
        modelType = '科技PE+PB+平滑DCF';
        reason = `合理 PE ${fairPe.toFixed(1)}x (50%) ＋ 合理 PB ${customFairPb.toFixed(2)}x (20%) ＋ 2年平滑 DCF (30%, WACC ${waccPct}%)`;
      } else if (peValue && dcfValue) {
        fairValueRaw = peValue * 0.70 + dcfValue * 0.30;
        modelType = '科技成長PE+平滑DCF';
        reason = `成長合理 PE ${fairPe.toFixed(1)}x (70%) ＋ 2年平滑 DCF (30%, WACC ${waccPct}%)`;
      } else if (peValue && pbAnchor) {
        fairValueRaw = peValue * 0.70 + pbAnchor * 0.30;
        modelType = '科技PE+PB (擴廠保護)';
        reason = `合理 PE ${fairPe.toFixed(1)}x (70%) ＋ 合理 PB ${customFairPb.toFixed(2)}x (30%)`;
      } else if (peValue) {
        fairValueRaw = peValue;
        modelType = '科技成長合理PE (擴廠保護)';
        reason = `擴廠期 FCF 偏低，自動 100% 採成長合理 PE ${fairPe.toFixed(1)}x × TTM EPS ${ttmEps.toFixed(2)}`;
      } else if (dcfValue) {
        fairValueRaw = dcfValue;
        modelType = '2年平滑 DCF';
        reason = `依 2 年平滑自由現金流折現 (成長 ${growthRatePct}% / WACC ${waccPct}%)`;
      } else if (pbAnchor) {
        fairValueRaw = pbAnchor;
        modelType = '自訂 PB 估值';
        reason = `依自訂合理 PB ${customFairPb.toFixed(2)}x × 淨值 ${bvps.toFixed(1)} 元`;
      }
    } else {
      // CASH_COW
      const defaultSteadyPe = round2(clamp(12 + Math.max(0, growthRatePct) * 0.35 + (avgSix !== null && avgSix >= 3.0 ? 2 : 0), 10, 20));
      const steadyPe = customFairPe ?? defaultSteadyPe;
      usedFairPe = steadyPe;
      const peValue = (ttmEps && ttmEps > 0) ? (ttmEps * steadyPe) : null;
      const anchorVal = (peValue && yieldValue) ? (peValue * 0.65 + yieldValue * 0.35) : (peValue || yieldValue);
      const dcfValue = runTwDcf(fcfPerShare, growthRatePct, waccPct, fadeYears);
      const pbAnchor = (customFairPb && bvps) ? (bvps * customFairPb) : null;
      if (pbAnchor) usedFairPb = customFairPb;

      if (dcfValue && anchorVal && pbAnchor) {
        fairValueRaw = dcfValue * 0.50 + anchorVal * 0.30 + pbAnchor * 0.20;
        modelType = '穩健DCF+PE+PB混合';
        reason = `2年平滑 DCF (50%) ＋ 合理 PE ${steadyPe.toFixed(1)}x (30%) ＋ 合理 PB ${customFairPb.toFixed(2)}x (20%)`;
      } else if (dcfValue && anchorVal) {
        fairValueRaw = dcfValue * 0.60 + anchorVal * 0.40;
        modelType = '穩健DCF+PE混合';
        reason = `2年平滑 3-Stage DCF (60%) ＋ 合理 PE ${steadyPe.toFixed(1)}x / 殖利率 (40%)`;
      } else if (dcfValue) {
        fairValueRaw = dcfValue;
        modelType = '2年平滑 DCF';
        reason = `依 2 年平滑自由現金流折現 (成長 ${growthRatePct}% / WACC ${waccPct}%)`;
      } else if (anchorVal && pbAnchor) {
        fairValueRaw = anchorVal * 0.70 + pbAnchor * 0.30;
        modelType = '穩健PE+PB估值';
        reason = `合理 PE ${steadyPe.toFixed(1)}x (70%) ＋ 合理 PB ${customFairPb.toFixed(2)}x (30%)`;
      } else if (anchorVal) {
        fairValueRaw = anchorVal;
        modelType = '穩健PE/殖利率估值';
        reason = `合理 PE ${steadyPe.toFixed(1)}x 與殖利率支撐推估`;
      } else if (pbAnchor) {
        fairValueRaw = pbAnchor;
        modelType = '自訂 PB 估值';
        reason = `依自訂合理 PB ${customFairPb.toFixed(2)}x × 淨值 ${bvps.toFixed(1)} 元`;
      }
    }

    if (!fairValueRaw || !Number.isFinite(fairValueRaw) || fairValueRaw <= 0) {
      return {
        applicable: false,
        archetype,
        archetypeLabel,
        modelType: '虧損/資料不足',
        reason: '近期虧損或缺少有效 EPS/FCF/淨值資料，暫不適用公允價模型',
        fairValue: null,
        priceToFairValue: null,
        marginOfSafetyPct: null,
        upsidePct: null,
        stars: null,
        starMeta: null,
        cycleAlert
      };
    }

    const fairValue = round2(fairValueRaw);
    const priceToFairValue = round2(price / fairValue);
    const marginOfSafetyPct = Math.round(((fairValue - price) / fairValue) * 1000) / 10;
    const upsidePct = Math.round(((fairValue - price) / price) * 1000) / 10;
    const stars = priceToFairValue <= 0.80 ? 5
      : priceToFairValue <= 0.95 ? 4
        : priceToFairValue <= 1.15 ? 3
          : priceToFairValue <= 1.35 ? 2
            : 1;

    return {
      applicable: true,
      archetype,
      archetypeLabel,
      modelType,
      reason,
      fairValue,
      priceToFairValue,
      marginOfSafetyPct,
      upsidePct,
      stars,
      starMeta: STAR_TABLE[stars],
      cycleAlert,
      assumptions: {
        moat: moatKey,
        fairPe: usedFairPe,
        fairPb: usedFairPb,
        growthRatePct,
        discountRatePct: waccPct,
        fadeYears,
        ttmEps,
        normEps,
        fcfPerShare: fcfPerShare ? round2(fcfPerShare) : null
      }
    };
  },

  /**
   * Build a structured Traditional Chinese prompt for Taiwan stock AI valuation calibration.
   */
  buildTwAiValuationPrompt(stock) {
    const fv = this.estimateTwFairValue(stock);
    const q4 = (stock?.quarters || []).slice(-4).map((q) =>
      `- ${q.q}: 營收 ${q.revM ?? '—'}M (YoY ${q.revYoY ?? '—'}%), 營益率 ${q.opMargin ?? '—'}%, EPS ${q.eps ?? '—'}, 累計FCF ${q.fcfM ?? '—'}M`
    ).join('\n') || '- 無季報資料';
    const cycleLine = fv.cycleAlert ? `- 景氣循環位階：${fv.cycleAlert.label} (${fv.cycleAlert.advice})` : '';

    return [
      `你是一位專精台股基本面與產業週期的資深估值分析師，請針對以下台股進行「公允價值與買點風險深度診斷」：`,
      ``,
      `【標的資訊】`,
      `- 代號與名稱：${stock.code} ${stock.name || ''} (${stock.industry || '—'})`,
      `- 現價：$${stock.price ?? '—'} ｜ 市值：${stock.marketCap ?? '—'} 億 ｜ PE：${stock.pe ?? '—'} ｜ PB：${stock.pb ?? '—'} ｜ 殖利率：${stock.yield ?? '—'}%`,
      `- 六大指標均分：${stock.sixEval?.current?.avgScore ?? '—'} / 4.0`,
      ``,
      `【近 4 季財報】`,
      q4,
      ``,
      `【系統產業分流初估】`,
      `- 模型：${fv.modelType} ｜ 預估公允價：${fv.applicable ? `$${fv.fairValue} (${fv.stars}★, 安全邊際 ${fv.marginOfSafetyPct}%)` : '不適用'}`,
      `- 說明：${fv.reason}`,
      cycleLine,
      ``,
      `請用繁體中文簡潔回答：`,
      `1. 目前該公司處於產業週期的哪個階段（擴張 / 高峰 / 衰退 / 谷底轉折）？是否可能有資本支出或景氣高點低 PE 陷阱？`,
      `2. 未來 6~12 個月最關鍵的 2 個上行催化劑與 2 個最大風險。`,
      `3. 請從「空手者（買入 vs 不買）」與「已持有者（賣出 vs 不賣／續抱）」兩個視角，分別列出最多 3 個有具體數據或事實支撐的理由；**寧缺勿濫，若某項找不到紮實理由請直接留空陣列 \`[]\`，嚴禁硬湊**。`,
      `4. 最後請嚴格附上以下 JSON 程式碼區塊（系統會自動讀取並更新工具內所有估值與決策理由卡片，無需手動輸入；不適用數值欄位可填 null）：`,
      ``,
      '```json',
      JSON.stringify({
        market: 'TW',
        code: String(stock.code || ''),
        fairPe: fv.assumptions?.fairPe ?? 15,
        fairPb: fv.assumptions?.fairPb ?? null,
        growthRatePct: fv.assumptions?.growthRatePct ?? 10,
        discountRatePct: fv.assumptions?.discountRatePct ?? 9.5,
        peBands: Array.isArray(stock.peBands) && stock.peBands.length === 3 ? stock.peBands : [12, 16, 20],
        forecastYoY: null,
        aiRemark: '一句話總結合理價區間與週期位階（例如：AI估 $190-$225 · 擴張期）',
        aiSummary: '權衡上述四象限買賣理由後，給出具體策略操作建議（2~3 句）：明確告訴空手者「進場條件／分批價位／或觀望理由」，以及持股者「續抱條件／停利減碼點／停損紀律」。',
        buyReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
        avoidReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
        sellReasons: ['（最多 3 條；找不到紮實理由可填 []）'],
        holdReasons: ['（最多 3 條；找不到紮實理由可填 []）']
      }, null, 2),
      '```'
    ].filter(Boolean).join('\n');
  },

  /**
   * 4-Step Winning Stock SOP Funnel (Fundamental x Momentum x Institutional Chip x TW Fair Value)
   */
  runFourStepSop(state, { style = 'golden', requireMomentum = false, onlyUndervalued = false, minStars = 0, fairValueOverridesMap = null, sopParams = null, limit = 20 } = {}) {
    const universe = this.getEnrichedUniverse(state);
    const baseline = this.getUniverseBaselinePeriods(state);
    const starFloor = Number(minStars) > 0 ? Number(minStars) : (onlyUndervalued ? 4 : 0);
    const activeCal = this.getActiveSopCalibration();
    const calParams = sopParams ? normalizeSopParams('TW', sopParams).params : (activeCal?.params || null);

    // Step 2: Fundamental Quality & Catalyst Pool (strictly filter out landmine stocks)
    const step2Pool = [];
    for (const s of universe) {
      if (!s.price || s.price <= 0) continue;
      const avg = s.sixEval?.current?.avgScore;
      const dQoQ = s.sixEval?.deltaQoQ;
      const hitCount = s.landmines?.hitCount ?? 0;
      if (hitCount > 0) continue; // Zero-landmine guardrail

      const hasRevHigh = (s.revNewHighMonths || 0) >= 3;
      const hasOpHigh = (s.opMarginNewHighQuarters || 0) >= 3;
      const hasEpsHigh = (s.epsNewHighQuarters || 0) >= 3;
      const hasStrongArrow = (s.doubleArrow || 0) >= 40;
      const hasGrowthCatalyst = hasRevHigh || hasOpHigh || hasEpsHigh || hasStrongArrow;

      if (style === 'golden') {
        const minScore = calParams ? calParams.bullishMinScore : 3.0;
        if (avg === null || avg < minScore) continue;
        if (calParams && calParams.bullishMinDelta > -0.5 && (dQoQ === null || dQoQ === undefined || dQoQ < calParams.bullishMinDelta)) continue;
        if (!hasGrowthCatalyst) continue;
      } else if (style === 'inflection') {
        const minScore = calParams ? Math.max(2.0, round2(calParams.bullishMinScore - 0.2)) : 2.8;
        const minDelta = calParams && calParams.bullishMinDelta > -0.5 ? Math.max(0.1, calParams.bullishMinDelta) : 0.3;
        const qDelta = dQoQ ?? 0;
        if (!(s.isInflection || (avg !== null && avg >= minScore && qDelta >= minDelta))) continue;
      } else if (style === 'defensive') {
        const minScore = calParams ? calParams.bullishMinScore : 3.2;
        if (avg === null || avg < minScore) continue;
        if (calParams && calParams.bullishMinDelta > -0.5 && (dQoQ === null || dQoQ === undefined || dQoQ < calParams.bullishMinDelta)) continue;
        if (s.latestOpMargin < 10) continue;
        if (s.pe !== null && s.pe > 22) continue;
      }
      step2Pool.push(s);
    }

    // Step 3 & Step 4: Momentum + Chip confirmation & TW Fair Value safety margin
    const scored = [];
    let momentumCount = 0;

    for (const s of step2Pool) {
      const avg = s.sixEval?.current?.avgScore ?? 0;
      const isBullMa = s.maAlignment === 'BULL';
      const hasVolSurge = (s.volRatioPct || 0) >= 30;
      const hasPriceBreakout = (s.priceNewHighDays || 0) >= 10 || (s.change5dPct || 0) >= 3;
      const hasTrustBuy = s.trustNet5d !== null && s.trustNet5d > 0;
      const hasForeignBuy = s.foreignNet5d !== null && s.foreignNet5d > 0;
      const hasMomentumOrChip = isBullMa || hasVolSurge || hasPriceBreakout || hasTrustBuy || hasForeignBuy;
      if (hasMomentumOrChip) momentumCount += 1;
      if (requireMomentum && !hasMomentumOrChip) continue;

      const fairValueModel = this.estimateTwFairValue(s, fairValueOverridesMap ? fairValueOverridesMap[s.code] : undefined);
      if (starFloor > 0 && (!fairValueModel.applicable || (fairValueModel.stars || 0) < starFloor)) continue;

      // Valuation status driven by TW Fair Value + Cyclical Position Alert
      let valuationLevel = 'FAIR'; // 'CHEAP' | 'FAIR' | 'EXPENSIVE'
      let valuationLabel = '🟡 合理區間｜可分批';
      if (fairValueModel.cycleAlert?.status === 'PEAK_RISK') {
        valuationLevel = 'EXPENSIVE';
        valuationLabel = fairValueModel.cycleAlert.label;
      } else if (fairValueModel.applicable) {
        if (fairValueModel.stars >= 4) {
          valuationLevel = 'CHEAP';
          valuationLabel = `🟢 ${fairValueModel.stars}★低估｜優先布局`;
        } else if (fairValueModel.stars === 3) {
          valuationLevel = 'FAIR';
          valuationLabel = '🟡 3★合理｜可分批';
        } else {
          valuationLevel = 'EXPENSIVE';
          valuationLabel = `🟠 ${fairValueModel.stars}★偏貴｜等拉回`;
        }
      } else if (s.pe !== null && s.pe > 0) {
        if (s.pe <= 15) {
          valuationLevel = 'CHEAP';
          valuationLabel = '🟢 估值偏低｜優先布局';
        } else if (s.pe >= 28) {
          valuationLevel = 'EXPENSIVE';
          valuationLabel = '🟠 估值偏高｜先觀察等拉回';
        }
      }

      // Build human-readable badges (max 4 concise badges)
      const badges = [];
      badges.push({ text: `六大 ${avg.toFixed(2)}★`, tone: 'emerald' });
      if (fairValueModel.cycleAlert) {
        badges.push({ text: fairValueModel.cycleAlert.status === 'PEAK_RISK' ? '⚠️ 景氣高檔' : fairValueModel.cycleAlert.status === 'TROUGH_TURN' ? '🟢 谷底轉強' : '🟡 景氣循環', tone: fairValueModel.cycleAlert.tone });
      }
      if (s.isInflection) badges.push({ text: '拐點翻紅', tone: 'blue' });
      if ((s.revNewHighMonths || 0) >= 3) badges.push({ text: `營收${s.revNewHighMonths}M新高`, tone: 'emerald' });
      else if ((s.opMarginNewHighQuarters || 0) >= 3) badges.push({ text: `營益率${s.opMarginNewHighQuarters}Q新高`, tone: 'emerald' });
      else if ((s.doubleArrow || 0) >= 40) badges.push({ text: `雙箭頭 ${s.doubleArrow.toFixed(0)}%`, tone: 'emerald' });

      if (isBullMa) badges.push({ text: '均線多頭', tone: 'blue' });
      else if (hasVolSurge) badges.push({ text: `量增 +${Math.round(s.volRatioPct)}%`, tone: 'blue' });

      if (hasTrustBuy) badges.push({ text: `投信5日 +${s.trustNet5d}張`, tone: 'amber' });
      else if (hasForeignBuy) badges.push({ text: `外資5日 +${s.foreignNet5d}張`, tone: 'amber' });

      // Composite SOP score (0..100): Fundamental & Catalysts (45) + TW Fair Value (25) + Momentum & Chips (30)
      let rawFund = Math.min(30, (avg / 4.0) * 30);
      if ((s.revNewHighMonths || 0) >= 3) rawFund += 5;
      if ((s.opMarginNewHighQuarters || 0) >= 3) rawFund += 4;
      if ((s.epsNewHighQuarters || 0) >= 3) rawFund += 3;
      if (s.isInflection) rawFund += 3;
      const fundPts = clamp(rawFund, 0, 45);

      const fvPts = fairValueModel.applicable && fairValueModel.starMeta
        ? fairValueModel.starMeta.score
        : 10;

      let momChipPts = 0;
      if (isBullMa) momChipPts += 10;
      if (hasVolSurge) momChipPts += 6;
      if (hasTrustBuy) momChipPts += 9;
      if (hasForeignBuy) momChipPts += 5;
      momChipPts = clamp(momChipPts, 0, 30);

      let sopScore = fundPts + fvPts + momChipPts;
      if (fairValueModel.cycleAlert?.status === 'PEAK_RISK') sopScore -= 12;
      sopScore = Math.max(10, Math.min(99, Math.round(sopScore)));

      scored.push({
        ...s,
        fairValueModel,
        sopScore,
        sopDimensions: {
          fundamental: Math.round(fundPts),
          fairValue: Math.round(fvPts),
          momentumChips: Math.round(momChipPts)
        },
        hasMomentumOrChip,
        valuationLevel,
        valuationLabel,
        badges: badges.slice(0, 4)
      });
    }

    scored.sort((a, b) => (b.sopScore - a.sopScore) || ((b.doubleArrow || 0) - (a.doubleArrow || 0)));
    const actionableCount = scored.filter((x) => x.valuationLevel !== 'EXPENSIVE').length;

    return {
      style,
      baseline,
      funnel: {
        total: universe.length,
        step2Fundamental: step2Pool.length,
        step3Momentum: momentumCount,
        step4Actionable: actionableCount
      },
      items: scored.slice(0, limit)
    };
  },

  /**
   * Multi-mode Stock Screener Engine
   */
  screenStocks(state, mode = 'six_indicators', filters = {}) {
    let list = this.getEnrichedUniverse(state);

    // Common scope filter (ALL | ETF_0050 | HOLDINGS | WATCHLIST)
    if (filters.scope === 'ETF_0050') {
      list = list.filter((s) => s.is0050);
    } else if (filters.scope === 'SYNCED_FIN') {
      list = list.filter((s) => s.dataSource === 'finmind-live' || s.dataSource === 'finmind-batch');
    } else if (filters.scope === 'HOLDINGS') {
      list = list.filter((s) => s.isHolding);
    } else if (filters.scope === 'WATCHLIST') {
      list = list.filter((s) => s.isWatchlist);
    }

    // Industry filter
    if (filters.industry && filters.industry !== 'ALL') {
      list = list.filter((s) => s.industry === filters.industry);
    }

    if (mode === 'six_indicators') {
      const minAvg = toNum(filters.minAvgScore, 0);
      const maxAvg = filters.maxAvgScore !== undefined && filters.maxAvgScore !== '' ? toNum(filters.maxAvgScore, 4) : 4;
      const maxLandmines = filters.maxLandmines !== undefined && filters.maxLandmines !== '' ? toNum(filters.maxLandmines, 7) : 7;
      const minRev = toNum(filters.minRevScore, 0);
      const minOp = toNum(filters.minOpScore, 0);
      const minProfit = toNum(filters.minProfitScore, 0);
      const minEps = toNum(filters.minEpsScore, 0);
      const minInv = toNum(filters.minInvScore, 0);
      const minFcf = toNum(filters.minFcfScore, 0);
      const momMode = filters.momDeltaMode || 'ALL'; // ALL | UP | UP_015 | NON_DEC | DOWN
      const qoqMode = filters.qoqDeltaMode || 'ALL'; // ALL | UP | UP_030 | UP_050 | NON_DEC | DOWN
      const improvedItem = filters.improvedItem || 'ALL';
      const onlyInflection = Boolean(filters.onlyInflection);
      const needsScore =
        minAvg > 0 ||
        maxAvg < 4 ||
        onlyInflection ||
        momMode !== 'ALL' ||
        qoqMode !== 'ALL' ||
        improvedItem !== 'ALL' ||
        minRev > 0 ||
        minOp > 0 ||
        minProfit > 0 ||
        minEps > 0 ||
        minInv > 0 ||
        minFcf > 0;

      list = list.filter((s) => {
        const cur = s.sixEval.current;
        const byKey = cur.byKey;
        if (needsScore && cur.avgScore === null) return false;
        if (cur.avgScore !== null && (cur.avgScore < minAvg || cur.avgScore > maxAvg)) return false;
        if (onlyInflection && !s.isInflection) return false;
        if (s.landmines.hitCount > maxLandmines) return false;
        if (minRev > 0 && (byKey.revGrowth === null || byKey.revGrowth < minRev)) return false;
        if (minOp > 0 && (byKey.opMargin === null || byKey.opMargin < minOp)) return false;
        if (minProfit > 0 && (byKey.profitGrowth === null || byKey.profitGrowth < minProfit)) return false;
        if (minEps > 0 && (byKey.eps === null || byKey.eps < minEps)) return false;
        if (minInv > 0 && byKey.invTurnover !== null && byKey.invTurnover < minInv) return false;
        if (minFcf > 0 && (byKey.fcf === null || byKey.fcf < minFcf)) return false;

        // MoM comparison filter (與前一個月評分比較)
        const dMoM = s.sixEval.deltaMoM;
        if (momMode === 'UP' && !(dMoM > 0)) return false;
        if (momMode === 'UP_015' && !(dMoM >= 0.15)) return false;
        if (momMode === 'NON_DEC' && !(dMoM >= 0)) return false;
        if (momMode === 'DOWN' && !(dMoM < 0)) return false;

        // QoQ comparison filter (與前一季評分比較)
        const dQoQ = s.sixEval.deltaQoQ;
        if (qoqMode === 'UP' && !(dQoQ > 0)) return false;
        if (qoqMode === 'UP_030' && !(dQoQ >= 0.30)) return false;
        if (qoqMode === 'UP_050' && !(dQoQ >= 0.50)) return false;
        if (qoqMode === 'NON_DEC' && !(dQoQ >= 0)) return false;
        if (qoqMode === 'DOWN' && !(dQoQ < 0)) return false;

        // Specific single-indicator MoM / QoQ improvement filter
        if (improvedItem !== 'ALL') {
          const [itemKey, period] = improvedItem.split('_');
          const comp = s.sixEval.itemComparisons.find((c) => c.key === itemKey);
          if (!comp) return false;
          if (period === 'MoM' && !(comp.deltaMoM > 0)) return false;
          if (period === 'QoQ' && !(comp.deltaQoQ > 0)) return false;
        }

        return true;
      });

      const sortBy = filters.sortBy || 'avgScore';
      list.sort((a, b) => {
        if (sortBy === 'deltaMoM') return b.sixEval.deltaMoM - a.sixEval.deltaMoM || b.sixEval.current.avgScore - a.sixEval.current.avgScore;
        if (sortBy === 'deltaQoQ') return b.sixEval.deltaQoQ - a.sixEval.deltaQoQ || b.sixEval.current.avgScore - a.sixEval.current.avgScore;
        if (sortBy === 'doubleArrow') return b.doubleArrow - a.doubleArrow;
        if (sortBy === 'price') return b.price - a.price;
        return b.sixEval.current.avgScore - a.sixEval.current.avgScore || b.sixEval.deltaQoQ - a.sixEval.deltaQoQ;
      });
    } else if (mode === 'strong') {
      const hasVal = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v));
      const minPrice = hasVal(filters.minPrice) ? Number(filters.minPrice) : null;
      const minOpMargin = hasVal(filters.minOpMargin) ? Number(filters.minOpMargin) : null;
      const minVol = hasVal(filters.minVolumeLots) ? Number(filters.minVolumeLots) : null;

      // Support both new flexible fields (cond1Days/cond1GainPct, cond2Days/cond2PrevDays/cond2VolSurgePct, cond3Days/cond3GainPct)
      // and legacy fields (lookbackDays, minGainPct, minVolSurgePct)
      const c1Days = hasVal(filters.cond1Days ?? filters.lookbackDays) ? Math.max(1, Math.round(Number(filters.cond1Days ?? filters.lookbackDays))) : null;
      const c1Gain = hasVal(filters.cond1GainPct ?? filters.minGainPct) ? Number(filters.cond1GainPct ?? filters.minGainPct) : null;

      const c2Days = hasVal(filters.cond2Days) ? Math.max(1, Math.round(Number(filters.cond2Days))) : null;
      const c2PrevDays = hasVal(filters.cond2PrevDays) ? Math.max(1, Math.round(Number(filters.cond2PrevDays))) : null;
      const c2Surge = hasVal(filters.cond2VolSurgePct ?? filters.minVolSurgePct) ? Number(filters.cond2VolSurgePct ?? filters.minVolSurgePct) : null;

      const c3Days = hasVal(filters.cond3Days) ? Math.max(1, Math.round(Number(filters.cond3Days))) : null;
      const c3Gain = hasVal(filters.cond3GainPct) ? Number(filters.cond3GainPct) : null;

      const calcGain = (s, days) => {
        const arr = s.recentPrices || [];
        if (arr.length > days) {
          const latest = arr[arr.length - 1];
          const base = arr[arr.length - 1 - days];
          if (base > 0) return round2(((latest - base) / base) * 100);
        }
        if (days >= 20) return toNum(s.change20dPct, 0);
        if (days >= 10) return toNum(s.change10dPct, 0);
        return toNum(s.change5dPct, 0);
      };

      const calcVolSurge = (s, recentN, prevN) => {
        const arr = s.recentVolumes || [];
        if (arr.length >= recentN + prevN) {
          const rSlice = arr.slice(-recentN);
          const pSlice = arr.slice(-(recentN + prevN), -recentN);
          const rAvg = rSlice.reduce((a, b) => a + b, 0) / recentN;
          const pAvg = pSlice.reduce((a, b) => a + b, 0) / prevN;
          if (pAvg > 0) return round2(((rAvg - pAvg) / pAvg) * 100);
        }
        return toNum(s.volRatioPct, 0);
      };

      const matched = [];
      for (const s of list) {
        if (minPrice !== null && s.price < minPrice) continue;
        if (minOpMargin !== null && s.latestOpMargin < minOpMargin) continue;
        if (minVol !== null && s.volumeLots < minVol) continue;

        const g1 = c1Days !== null ? calcGain(s, c1Days) : null;
        if (c1Days !== null && c1Gain !== null && g1 < c1Gain) continue;

        const v2 = (c2Days !== null && c2PrevDays !== null) ? calcVolSurge(s, c2Days, c2PrevDays) : toNum(s.volRatioPct, 0);
        if (c2Surge !== null && (c2Days !== null || filters.requireVolSurge !== false)) {
          if (v2 < c2Surge) continue;
        }

        const g3 = c3Days !== null ? calcGain(s, c3Days) : null;
        if (c3Days !== null && c3Gain !== null && g3 < c3Gain) continue;

        matched.push({
          ...s,
          strongCond1Gain: g1 ?? s.change5dPct,
          strongCond2VolSurge: v2,
          strongCond3Gain: g3
        });
      }

      matched.sort((a, b) => (b.strongCond1Gain ?? -Infinity) - (a.strongCond1Gain ?? -Infinity));
      list = matched;
    } else if (mode === 'financial') {
      const inRange = (val, minV, maxV) => {
        if (minV !== '' && minV !== undefined && minV !== null && val < toNum(minV)) return false;
        if (maxV !== '' && maxV !== undefined && maxV !== null && val > toNum(maxV)) return false;
        return true;
      };
      list = list.filter((s) => {
        if (!inRange(s.latestOpMargin, filters.minOpMargin, filters.maxOpMargin)) return false;
        if (!inRange(s.latestEps, filters.minEps, filters.maxEps)) return false;
        if (!inRange(s.latestRevYoY, filters.minRevYoY, filters.maxRevYoY)) return false;
        if (!inRange(s.latestCumYoY, filters.minCumYoY, filters.maxCumYoY)) return false;
        if (!inRange(s.doubleArrow, filters.minDoubleArrow, filters.maxDoubleArrow)) return false;
        if (!inRange(s.price, filters.minPrice, filters.maxPrice)) return false;
        if (s.pe !== null && !inRange(s.pe, filters.minPe, filters.maxPe)) return false;
        if (!inRange(s.change1mPct, filters.minChange1m, filters.maxChange1m)) return false;
        if (!inRange(s.volumeLots, filters.minVolume, filters.maxVolume)) return false;
        return true;
      });

      const sortBy = filters.sortBy || 'doubleArrow';
      list.sort((a, b) => (toNum(b[sortBy]) || 0) - (toNum(a[sortBy]) || 0));
    } else if (mode === 'trend') {
      const hasVal = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v));
      const moveDays = hasVal(filters.moveDays ?? filters.trendDays) ? Math.max(1, Math.round(Number(filters.moveDays ?? filters.trendDays))) : null;
      const moveDir = String(filters.moveDir || 'UP').toUpperCase(); // 'UP' | 'DOWN'
      const movePct = hasVal(filters.movePct ?? filters.minMovePct) ? Number(filters.movePct ?? filters.minMovePct) : null;

      const breakoutDays = hasVal(filters.breakoutDays) ? Math.max(1, Math.round(Number(filters.breakoutDays))) : null;
      const breakoutDir = String(filters.breakoutDir || 'HIGH').toUpperCase(); // 'HIGH' | 'LOW'
      const maFilter = String(filters.maFilter || 'ALL').toUpperCase(); // 'ALL' | 'BULL' | 'BEAR'

      const calcMove = (s, days) => {
        const arr = s.recentPrices || [];
        if (arr.length > days) {
          const latest = arr[arr.length - 1];
          const base = arr[arr.length - 1 - days];
          if (base > 0) return round2(((latest - base) / base) * 100);
        }
        if (days >= 20) return toNum(s.change20dPct, 0);
        if (days >= 10) return toNum(s.change10dPct, 0);
        return toNum(s.change5dPct, 0);
      };

      const matched = [];
      for (const s of list) {
        const mv = moveDays !== null ? calcMove(s, moveDays) : s.change20dPct;
        if (moveDays !== null && movePct !== null) {
          if (moveDir === 'UP' && mv < movePct) continue;
          if (moveDir === 'DOWN' && mv > -Math.abs(movePct)) continue;
        }
        if (breakoutDays !== null) {
          if (breakoutDir === 'HIGH' && s.priceNewHighDays < breakoutDays) continue;
          if (breakoutDir === 'LOW' && s.priceNewLowDays < breakoutDays) continue;
        }
        if (maFilter === 'BULL' && s.maAlignment !== 'BULL') continue;
        if (maFilter === 'BEAR' && s.maAlignment !== 'BEAR') continue;

        matched.push({ ...s, trendMovePct: mv });
      }

      matched.sort((a, b) => (b.latestOpMargin - a.latestOpMargin) || (b.trendMovePct - a.trendMovePct));
      list = matched;
    } else if (mode === 'newhigh') {
      const hasPos = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0;
      const minRevM = hasPos(filters.revHighMonths) ? Number(filters.revHighMonths) : 0;
      const minOpQ = hasPos(filters.opHighQuarters) ? Number(filters.opHighQuarters) : 0;
      const minEpsQ = hasPos(filters.epsHighQuarters) ? Number(filters.epsHighQuarters) : 0;
      const minPriceD = hasPos(filters.priceHighDays) ? Number(filters.priceHighDays) : 0;
      const minVolD = hasPos(filters.volHighDays) ? Number(filters.volHighDays) : 0;

      list = list.filter((s) => {
        if (minRevM > 0 && s.revNewHighMonths < minRevM) return false;
        if (minOpQ > 0 && s.opMarginNewHighQuarters < minOpQ) return false;
        if (minEpsQ > 0 && s.epsNewHighQuarters < minEpsQ) return false;
        if (minPriceD > 0 && s.priceNewHighDays < minPriceD) return false;
        if (minVolD > 0 && s.volNewHighDays < minVolD) return false;
        return true;
      });
      list.sort((a, b) => (b.latestOpMargin - a.latestOpMargin) || (b.priceNewHighDays - a.priceNewHighDays));
    }

    return list;
  },

  /**
   * 系統自動「最值得投資排行」風格設定與致命地雷定義
   */
  RANK_STYLES: {
    balanced: {
      key: 'balanced',
      label: '平衡精選',
      desc: '兼顧體質、拐點動能、估值安全邊際與現金流品質',
      minAvgScore: 2.8,
      weights: { quality: 0.35, momentum: 0.30, valuation: 0.25, safety: 0.10 }
    },
    growth: {
      key: 'growth',
      label: '轉機成長',
      desc: '側重剛翻紅拐點、季增動能與財務雙箭頭爆發力',
      minAvgScore: 2.8,
      weights: { quality: 0.25, momentum: 0.45, valuation: 0.20, safety: 0.10 }
    },
    value: {
      key: 'value',
      label: '穩健價值',
      desc: '嚴守 3.0 分體質底線，加重同業折價估值與現金流殖利率',
      minAvgScore: 3.0,
      weights: { quality: 0.35, momentum: 0.15, valuation: 0.30, safety: 0.20 }
    }
  },

  FATAL_LANDMINE_IDS: ['op_loss', 'net_loss', 'consec_loss', 'non_op_rely'],

  /**
   * Compute median of a pre-filtered numeric array (returns null if empty)
   */
  _calcMedian(nums) {
    if (!Array.isArray(nums) || nums.length === 0) return null;
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
      ? round2((sorted[mid - 1] + sorted[mid]) / 2)
      : round2(sorted[mid]);
  },

  /**
   * System Auto-Ranking Engine: 最值得投資標的綜合排行 (0 ~ 100 分四維透明模型)
   * Single-pass O(n log n) industry PE median precomputation + gatekeepers + 4D scoring + explainable tags & risks.
   */
  rankTopPicks(state, options = {}) {
    const styleKey = this.RANK_STYLES[options.style] ? options.style : 'balanced';
    const styleCfg = this.RANK_STYLES[styleKey];
    const scope = options.scope || 'SYNCED_FIN'; // SYNCED_FIN | ALL | ETF_0050 | HOLDINGS | WATCHLIST
    const industry = options.industry || 'ALL';
    const minAvgScore = options.minAvgScore !== undefined && options.minAvgScore !== ''
      ? toNum(options.minAvgScore, styleCfg.minAvgScore)
      : styleCfg.minAvgScore;
    const maxLandmines = options.maxLandmines !== undefined && options.maxLandmines !== ''
      ? toNum(options.maxLandmines, 1)
      : 1;
    const minMarketCap = options.minMarketCap !== undefined && options.minMarketCap !== ''
      ? toNum(options.minMarketCap, 50)
      : 50;
    const limit = options.limit !== undefined && options.limit !== null
      ? Math.max(1, toNum(options.limit, 20))
      : 500;

    const universe = this.getEnrichedUniverse(state);
    const syncedCount = universe.filter(
      (s) => (s.dataSource === 'finmind-live' || s.dataSource === 'finmind-batch') && (s.quarters?.length || 0) >= 4
    ).length;
    const hasSynced = syncedCount > 0;
    const fatalSet = new Set(this.FATAL_LANDMINE_IDS);

    // 1. Single-pass industry & market median PE precomputation (exclude negative or extreme outlier PE >= 120)
    // Normalize trailing '業' so seed ('半導體') and TWSE OpenAPI ('半導體業') share the same peer bucket
    const normInd = (ind) => String(ind || '其他').trim().replace(/業$/, '') || '其他';
    const indPeBuckets = new Map();
    const allValidPes = [];
    for (const s of universe) {
      const p = toNum(s.pe, 0);
      if (p > 0 && p < 120) {
        allValidPes.push(p);
        const ind = normInd(s.industry);
        let arr = indPeBuckets.get(ind);
        if (!arr) {
          arr = [];
          indPeBuckets.set(ind, arr);
        }
        arr.push(p);
      }
    }
    const marketMedianPe = this._calcMedian(allValidPes) || 18.0;
    const industryMedianPeMap = new Map();
    for (const [ind, arr] of indPeBuckets.entries()) {
      if (arr.length >= 3) {
        industryMedianPeMap.set(ind, { median: this._calcMedian(arr), sampleSize: arr.length });
      }
    }

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const lerpPiecewise = (x, pts) => {
      if (x <= pts[0][0]) return pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        if (x <= pts[i][0]) {
          const [x0, y0] = pts[i - 1];
          const [x1, y1] = pts[i];
          const t = (x - x0) / (x1 - x0);
          return y0 + t * (y1 - y0);
        }
      }
      return pts[pts.length - 1][1];
    };

    const w = styleCfg.weights;
    const ranked = [];

    for (const s of universe) {
      // Scope & industry filter
      if (scope === 'ETF_0050' && !s.is0050) continue;
      if (scope === 'HOLDINGS' && !s.isHolding) continue;
      if (scope === 'WATCHLIST' && !s.isWatchlist) continue;
      if (industry !== 'ALL' && s.industry !== industry) continue;

      // Gatekeeper 1: Complete financials
      const isSyncedStock = (s.dataSource === 'finmind-live' || s.dataSource === 'finmind-batch') && (s.quarters?.length || 0) >= 4;
      const isSeedEligible = !hasSynced && !s.dataSource && (s.quarters?.length || 0) >= 6;
      if (hasSynced) {
        if (!isSyncedStock) continue;
      } else {
        if (!isSeedEligible) continue;
      }

      // Compute or reuse six-indicator evaluation
      const sixEval = isSyncedStock
        ? s.sixEval
        : this.evaluateSixIndicatorsWithHistory(s, { allowSeedFallback: true });
      const cur = sixEval.current;
      const avgScore = cur.avgScore;
      if (avgScore === null || avgScore < minAvgScore) continue;

      // Gatekeeper 2: Zero tolerance on fatal 4 landmines + cap non-fatal landmines
      const lm = s.landmines;
      const hitItems = (lm?.items || []).filter((it) => it.hit);
      if (hitItems.some((it) => fatalSet.has(it.id))) continue;
      if (lm.hitCount > maxLandmines) continue;

      // Gatekeeper 3: Positive TTM EPS & valid PE
      if (!(s.ttmEps > 0)) continue;
      const pe = toNum(s.pe, 0);
      if (!(pe > 0)) continue;

      // Gatekeeper 4: Market cap floor (skip only when seed fallback lacks marketCap field)
      if (minMarketCap > 0) {
        if (hasSynced) {
          if (s.marketCap === null || s.marketCap === undefined || toNum(s.marketCap, 0) < minMarketCap) continue;
        } else if (s.marketCap !== null && s.marketCap !== undefined && toNum(s.marketCap, 0) < minMarketCap) {
          continue;
        }
      }

      // --- Dimension 1: Fundamental Quality (0 ~ 100) ---
      const qualityBase = clamp(((avgScore - 2.0) / 2.0) * 85, 0, 85);
      const landmineBonus = lm.hitCount === 0 ? 15 : 0;
      const qualityScore = round2(clamp(qualityBase + landmineBonus, 0, 100));

      // --- Dimension 2: Momentum & Inflection (0 ~ 100) ---
      const dQoQ = toNum(sixEval.deltaQoQ, 0);
      const dMoM = toNum(sixEval.deltaMoM, 0);
      const prevQAvg = sixEval.prevQuarter?.avgScore;
      const isInflection = prevQAvg !== null && prevQAvg < 3.0 && avgScore >= 3.0;

      const qoqPts = clamp(((dQoQ + 0.5) / 1.0) * 35, 0, 35);
      const momPts = clamp(((dMoM + 0.3) / 0.6) * 20, 0, 20);
      let inflectionPts = 0;
      if (isInflection) inflectionPts = 20;
      else if (avgScore >= 3.0 && dQoQ >= 0 && dMoM >= 0) inflectionPts = 12;
      else if (avgScore >= 2.8 && dQoQ > 0) inflectionPts = 10;
      const daPts = clamp((toNum(s.doubleArrow, 0) / 60) * 25, 0, 25);
      const momentumScore = round2(clamp(qoqPts + momPts + inflectionPts + daPts, 0, 100));

      // --- Dimension 3: Valuation Margin of Safety (PEG + Industry-Relative PE, 0 ~ 100) ---
      const revG = toNum(s.latestRevYoY, 0);
      const netG = toNum(s.latestNetIncomeYoY, 0);
      const blendedG = netG !== 0 ? (revG * 0.5 + netG * 0.5) : revG;
      const effGrowthPct = clamp(blendedG, 3, 75);
      const peg = round2(pe / effGrowthPct);
      const pegPts = lerpPiecewise(peg, [
        [0.4, 55],
        [0.8, 48],
        [1.2, 36],
        [1.8, 22],
        [2.5, 10],
        [3.5, 0]
      ]);

      const peerInfo = industryMedianPeMap.get(normInd(s.industry));
      const peerPe = peerInfo ? peerInfo.median : marketMedianPe;
      const peerPeSource = peerInfo ? 'industry' : 'market';
      const peRatio = round2(pe / peerPe);
      const relPePts = lerpPiecewise(peRatio, [
        [0.65, 45],
        [0.85, 38],
        [1.0, 30],
        [1.25, 18],
        [1.6, 7],
        [2.0, 0]
      ]);
      const valuationScore = round2(clamp(pegPts + relPePts, 0, 100));

      // --- Dimension 4: Cash Flow Quality & Downside Safety (0 ~ 100) ---
      const fcfRaw = toNum(cur.byKey?.fcf, 0);
      const invRaw = cur.byKey?.invTurnover;
      const divYield = toNum(s.yield, 0);
      let safetyScore;
      if (invRaw === null || invRaw === undefined) {
        const fcfPts = (fcfRaw / 4) * 65;
        const yieldPts = clamp((divYield / 6.0) * 35, 0, 35);
        safetyScore = round2(clamp(fcfPts + yieldPts, 0, 100));
      } else {
        const fcfPts = (fcfRaw / 4) * 45;
        const invPts = (toNum(invRaw, 0) / 4) * 30;
        const yieldPts = clamp((divYield / 6.0) * 25, 0, 25);
        safetyScore = round2(clamp(fcfPts + invPts + yieldPts, 0, 100));
      }

      // Composite Weighted Score (0 ~ 100)
      const totalScore = round2(
        qualityScore * w.quality +
        momentumScore * w.momentum +
        valuationScore * w.valuation +
        safetyScore * w.safety
      );

      // Positioning Tag
      let tag;
      if (isInflection || (dQoQ >= 0.30 && momentumScore >= 68)) {
        tag = { id: 'inflection', label: '🚀 轉機拐點', tone: 'emerald' };
      } else if (valuationScore >= 68 && (peRatio <= 1.0 || peg <= 1.0)) {
        tag = { id: 'value', label: '💰 低估價值', tone: 'blue' };
      } else {
        tag = { id: 'steady', label: '💎 穩健成長', tone: 'gold' };
      }

      // Concise Explainable Reason
      const qoqStr = `${dQoQ >= 0 ? '+' : ''}${dQoQ.toFixed(2)}`;
      const peerLbl = peerPeSource === 'industry' ? '同業中位' : '市場中位';
      const reason = `六大 ${avgScore.toFixed(2)}（前季 ${qoqStr}${isInflection ? ' 剛翻紅' : ''}），${lm.hitCount === 0 ? '0 地雷' : '1 非致命雷'}，PE ${pe.toFixed(1)}（${peerLbl} ${peerPe.toFixed(1)}，PEG ${peg.toFixed(2)}）`;

      // Concise Risk Alerts
      const risks = [];
      for (const h of hitItems) {
        if (h.id === 'fcf_neg') risks.push('自由現金流為負');
        else if (h.id === 'rev_decline') risks.push('營收動能衰退');
        else if (h.id === 'inv_slowdown') risks.push('存貨去化變慢');
        else risks.push(h.label);
      }
      if (peRatio > 1.35) {
        risks.push(`PE 高於${peerLbl} ${Math.round((peRatio - 1) * 100)}%`);
      }
      if (dMoM < 0) {
        risks.push(`近月評分微降 (${dMoM.toFixed(2)})`);
      }

      ranked.push({
        ...s,
        sixEval,
        isInflection,
        rankInfo: {
          rank: 0,
          totalScore,
          dimensions: {
            quality: qualityScore,
            momentum: momentumScore,
            valuation: valuationScore,
            safety: safetyScore
          },
          metrics: {
            pe,
            peerPe,
            peerPeSource,
            peRatio,
            peg,
            effGrowthPct: round2(effGrowthPct),
            yield: s.yield ?? null
          },
          tag,
          reason,
          risks
        }
      });
    }

    ranked.sort((a, b) =>
      b.rankInfo.totalScore - a.rankInfo.totalScore ||
      (b.sixEval.current.avgScore || 0) - (a.sixEval.current.avgScore || 0) ||
      (b.sixEval.deltaQoQ || 0) - (a.sixEval.deltaQoQ || 0) ||
      (toNum(b.marketCap, 0) - toNum(a.marketCap, 0))
    );

    ranked.forEach((item, idx) => {
      item.rankInfo.rank = idx + 1;
    });

    return {
      style: styleCfg.key,
      styleLabel: styleCfg.label,
      styleDesc: styleCfg.desc,
      weights: styleCfg.weights,
      thresholds: { minAvgScore, maxLandmines, minMarketCap, scope, industry },
      usingSeedFallback: !hasSynced,
      universeCount: universe.length,
      syncedCount,
      eligibleCount: ranked.length,
      marketMedianPe,
      items: ranked.slice(0, limit),
      allItems: ranked
    };
  },

  /**
   * 讀取本機 TWSE 減碼行動雷達最新大盤風險狀態（若無資料則回傳 neutral）
   */
  getTwseMacroRisk() {
    try {
      if (typeof localStorage === 'undefined') return { level: 'neutral', label: '尚無大盤資料', detail: '未偵測到 TWSE 雷達快取' };
      const raw = localStorage.getItem('nic_twse_radar_v1');
      if (!raw) return { level: 'neutral', label: '尚無大盤資料', detail: '可先開啟 TWSE 減碼行動雷達同步最新大盤狀態' };
      const parsed = JSON.parse(raw);
      const last = parsed?.lastSignal || parsed?.latestStatus || null;
      const riskLevel = String(last?.level || parsed?.riskLevel || '').toUpperCase();
      if (riskLevel === 'RED' || riskLevel === 'HIGH' || riskLevel === 'REDUCE') {
        return { level: 'risk', label: '大盤高風險', detail: last?.summary || 'TWSE 雷達亮紅燈，建議縮減買進比例並提高減碼警覺' };
      }
      if (riskLevel === 'AMBER' || riskLevel === 'WARN' || riskLevel === 'MEDIUM') {
        return { level: 'warn', label: '大盤警戒', detail: last?.summary || 'TWSE 雷達呈黃燈警戒，操作宜分批' };
      }
      return { level: 'ok', label: '大盤正常', detail: last?.summary || 'TWSE 雷達未觸發系統性減碼警戒' };
    } catch (_) {
      return { level: 'neutral', label: '尚無大盤資料', detail: '讀取 TWSE 雷達狀態略過' };
    }
  },

  /**
   * 個股 5 因子四段式買賣建議（基本面估值 × 動能 × 大盤濾網）
   * 回傳：{ action: 'BUY'|'HOLD'|'CAUTION'|'REDUCE', label, shortLabel, tone, summary, checks, macroRisk }
   */
  evaluateTradeAction(stock, options = {}) {
    const sixAvg = toNum(stock?.sixEval?.current?.avgScore, 0);
    const deltaQoQ = toNum(stock?.sixEval?.deltaQoQ, 0);
    const landmines = stock?.landmines || { hitCount: 0, items: [] };
    const fatalSet = this.FATAL_LANDMINE_KEYS instanceof Set
      ? this.FATAL_LANDMINE_KEYS
      : new Set(['netLoss', 'fcfNegative', 'opMarginDrop', 'revPlunge']);
    const fatalHits = (landmines.items || []).filter((it) => it.hit && fatalSet.has(it.key)).length;
    const hitCount = toNum(landmines.hitCount, 0);

    const pe = toNum(stock?.rankInfo?.metrics?.pe ?? stock?.pe, 0);
    const peerPe = toNum(stock?.rankInfo?.metrics?.peerPe ?? options.peerPe, 15);
    const peg = toNum(stock?.rankInfo?.metrics?.peg ?? stock?.peg, 0);
    const latestRevYoY = toNum(stock?.latestRevYoY, 0);
    const chg5d = toNum(stock?.change5dPct, 0);
    const chg1m = toNum(stock?.change1mPct, 0);
    const macroRisk = options.macroRisk || this.getTwseMacroRisk();

    // 1. 體質（六大指標 + 地雷）
    let qualityStatus = 'ok';
    let qualityDetail = `六大 ${sixAvg.toFixed(2)}（季 ${deltaQoQ >= 0 ? '+' : ''}${deltaQoQ.toFixed(2)}），${hitCount} 項地雷`;
    if (fatalHits > 0 || sixAvg < 2.2 || deltaQoQ <= -0.6) {
      qualityStatus = 'risk';
    } else if (hitCount >= 2 || sixAvg < 2.8 || deltaQoQ < 0) {
      qualityStatus = 'warn';
    }

    // 2. 估值（PE vs 同業 + PEG）
    let valStatus = 'ok';
    let valDetail = pe > 0
      ? `PE ${pe.toFixed(1)}（同業 ${peerPe.toFixed(1)}）${peg > 0 ? `，PEG ${peg.toFixed(2)}` : ''}`
      : '尚無有效 PE 資料';
    if (pe > 0 && ((peerPe > 0 && pe > peerPe * 1.45) || peg > 2.0)) {
      valStatus = 'risk';
    } else if (pe > 0 && ((peerPe > 0 && pe > peerPe * 1.15) || peg > 1.3)) {
      valStatus = 'warn';
    }

    // 3. 營收動能
    let revStatus = 'ok';
    let revDetail = `最新月營收 YoY ${latestRevYoY >= 0 ? '+' : ''}${latestRevYoY.toFixed(1)}%`;
    if (latestRevYoY <= -10) {
      revStatus = 'risk';
    } else if (latestRevYoY < 5) {
      revStatus = 'warn';
    }

    // 4. 短線動能
    let momStatus = 'ok';
    let momDetail = `近5日 ${chg5d >= 0 ? '+' : ''}${chg5d.toFixed(1)}% · 近1月 ${chg1m >= 0 ? '+' : ''}${chg1m.toFixed(1)}%`;
    if (chg1m <= -12 || (chg5d <= -6 && chg1m < 0)) {
      momStatus = 'risk';
    } else if (chg5d < -3 || chg1m < -5) {
      momStatus = 'warn';
    }

    // 5. 大盤濾網
    const macroStatus = macroRisk.level === 'risk' ? 'risk' : (macroRisk.level === 'warn' ? 'warn' : 'ok');

    const checks = [
      { key: 'quality', label: '體質', status: qualityStatus, detail: qualityDetail },
      { key: 'valuation', label: '估值', status: valStatus, detail: valDetail },
      { key: 'revenue', label: '營收', status: revStatus, detail: revDetail },
      { key: 'momentum', label: '動能', status: momStatus, detail: momDetail },
      { key: 'macro', label: '大盤', status: macroStatus, detail: macroRisk.detail }
    ];

    const stockRisks = [qualityStatus, valStatus, revStatus, momStatus].filter((s) => s === 'risk').length;
    const stockWarns = [qualityStatus, valStatus, revStatus, momStatus].filter((s) => s === 'warn').length;

    let action = 'HOLD';
    let label = '🔵 續抱觀察';
    let shortLabel = '續抱';
    let tone = 'blue';
    let summary = '體質與動能尚穩，維持既有部位並持續追蹤月營收';

    if (fatalHits > 0 || qualityStatus === 'risk' || (revStatus === 'risk' && momStatus === 'risk') || stockRisks >= 2) {
      action = 'REDUCE';
      label = '🔴 分批減碼';
      shortLabel = '減碼';
      tone = 'rose';
      summary = fatalHits > 0
        ? `觸發 ${fatalHits} 項致命財務地雷，建議優先控管風險分批減碼`
        : '基本面體質或營收與動能同步轉弱，建議分批降倉控管回撤';
    } else if (valStatus === 'risk' || momStatus === 'risk' || revStatus === 'risk' || stockWarns >= 3 || (macroStatus === 'risk' && stockWarns >= 2)) {
      action = 'CAUTION';
      label = '🟠 警戒不追';
      shortLabel = '警戒';
      tone = 'amber';
      summary = valStatus === 'risk'
        ? '估值顯著高於同業區間，暫停追高並留意拉回風險'
        : '短線動能或營收出現雜音，暫停加碼並緊盯下月數據';
    } else if (qualityStatus === 'ok' && valStatus === 'ok' && revStatus === 'ok' && momStatus !== 'risk') {
      action = 'BUY';
      label = '🟢 分批買進';
      shortLabel = '買進';
      tone = 'emerald';
      summary = macroStatus === 'risk'
        ? '個股體質優且估值合理，但大盤偏高風險，建議小額分批布局'
        : '體質優、估值合理且營收動能向上，適合分批布局';
    }

    return {
      action,
      label,
      shortLabel,
      tone,
      summary,
      checks,
      macroRisk
    };
  }
};

// Register Headless Actions for AI Agent & CLI Dual-Track Verification
agentBridge.registerModule('goodstock', {
  description: '好股價 (GoodStockPrice) 台股財務六大指標評分（含前月MoM/前季QoQ比較）、7大財務地雷、目標價區間、雙股PK與五大選股引擎',
  actions: {
    inspectStock: (state, params) => {
      const code = String(params?.code || '2330').replace(/\.TW$/i, '').trim();
      const list = GoodStockCore.getEnrichedUniverse(state);
      const stock = list.find((s) => s.code === code || s.name === code) || list[0];
      return {
        code: stock.code,
        name: stock.name,
        price: stock.price,
        pe: stock.pe,
        doubleArrow: stock.doubleArrow,
        sixEval: stock.sixEval,
        landmines: stock.landmines,
        tradeAction: GoodStockCore.evaluateTradeAction(stock),
        fairValueModel: GoodStockCore.estimateTwFairValue(stock),
        growth: GoodStockCore.computeGrowthAnalysis(stock),
        target1Y: GoodStockCore.estimateTargetPrices(stock, { horizon: 1 }),
        target3Y: GoodStockCore.estimateTargetPrices(stock, { horizon: 3 })
      };
    },
    estimateTwFairValue: (state, params) => {
      const codes = Array.isArray(params?.tickers)
        ? params.tickers
        : (params?.code ? [params.code] : []);
      if (!codes.length) return { error: 'Please provide code or tickers[]' };
      const universe = GoodStockCore.getEnrichedUniverse(state);
      const byCode = new Map(universe.map((u) => [String(u.code), u]));
      const overrides = {
        growthRatePct: params?.growthRatePct,
        discountRatePct: params?.discountRatePct,
        fadeYears: params?.fadeYears
      };
      const results = codes.map((c) => {
        const key = String(c).trim();
        const stock = byCode.get(key) || universe.find((u) => u.name === key);
        if (!stock) return { code: key, found: false };
        return {
          code: stock.code,
          name: stock.name,
          industry: stock.industry,
          found: true,
          price: stock.price,
          ...GoodStockCore.estimateTwFairValue(stock, overrides)
        };
      });
      return { count: results.length, results };
    },
    runFourStepSop: (state, params) => {
      const res = GoodStockCore.runFourStepSop(state, params || {});
      return {
        style: res.style,
        baseline: res.baseline,
        funnel: res.funnel,
        items: res.items.map((s) => ({
          code: s.code,
          name: s.name,
          industry: s.industry,
          price: s.price,
          pe: s.pe,
          pb: s.pb,
          sopScore: s.sopScore,
          sopDimensions: s.sopDimensions,
          valuationLevel: s.valuationLevel,
          valuationLabel: s.valuationLabel,
          fairValue: s.fairValueModel?.fairValue ?? null,
          marginOfSafetyPct: s.fairValueModel?.marginOfSafetyPct ?? null,
          stars: s.fairValueModel?.stars ?? null,
          modelType: s.fairValueModel?.modelType ?? null,
          cycleAlert: s.fairValueModel?.cycleAlert ?? null
        }))
      };
    },
    screenSixIndicators: (state, params) => {
      const results = GoodStockCore.screenStocks(state, 'six_indicators', params || {});
      return {
        count: results.length,
        items: results.map((s) => ({
          code: s.code,
          name: s.name,
          industry: s.industry,
          isHolding: s.isHolding,
          price: s.price,
          pe: s.pe,
          avgScore: s.sixEval.current.avgScore,
          grade: s.sixEval.current.grade,
          prevMonthAvg: s.sixEval.prevMonth.avgScore,
          deltaMoM: s.sixEval.deltaMoM,
          prevQuarterAvg: s.sixEval.prevQuarter.avgScore,
          deltaQoQ: s.sixEval.deltaQoQ,
          byKey: s.sixEval.current.byKey,
          landmineHits: s.landmines.hitCount,
          doubleArrow: s.doubleArrow
        }))
      };
    },
    compareDualStocks: (state, params) => {
      return GoodStockCore.compareDualStocks(state, params?.codeA || '5274', params?.codeB || '2059');
    },
    rankTopPicks: (state, params) => {
      const res = GoodStockCore.rankTopPicks(state, params || {});
      return {
        style: res.style,
        styleLabel: res.styleLabel,
        weights: res.weights,
        thresholds: res.thresholds,
        usingSeedFallback: res.usingSeedFallback,
        universeCount: res.universeCount,
        syncedCount: res.syncedCount,
        eligibleCount: res.eligibleCount,
        marketMedianPe: res.marketMedianPe,
        items: res.items.map((s) => ({
          rank: s.rankInfo.rank,
          code: s.code,
          name: s.name,
          industry: s.industry,
          marketCap: s.marketCap,
          price: s.price,
          pe: s.rankInfo.metrics.pe,
          peerPe: s.rankInfo.metrics.peerPe,
          peg: s.rankInfo.metrics.peg,
          yield: s.rankInfo.metrics.yield,
          totalScore: s.rankInfo.totalScore,
          dimensions: s.rankInfo.dimensions,
          avgScore: s.sixEval.current.avgScore,
          grade: s.sixEval.current.grade,
          deltaMoM: s.sixEval.deltaMoM,
          deltaQoQ: s.sixEval.deltaQoQ,
          isInflection: s.isInflection,
          doubleArrow: s.doubleArrow,
          landmineHits: s.landmines.hitCount,
          tag: s.rankInfo.tag.label,
          reason: s.rankInfo.reason,
          risks: s.rankInfo.risks
        }))
      };
    }
  },
  schemas: [
    {
      name: 'rankTopPicks',
      description: '系統自動四維綜合評分排行（體質/動能拐點/PEG與同業相對估值/現金流品質），自動排除致命地雷並產出白話入選理由與風險提醒',
      parameters: {
        type: 'object',
        properties: {
          style: { type: 'string', enum: ['balanced', 'growth', 'value'], description: '風格：balanced(平衡精選) / growth(轉機成長) / value(穩健價值)' },
          scope: { type: 'string', enum: ['SYNCED_FIN', 'ALL', 'ETF_0050', 'HOLDINGS', 'WATCHLIST'] },
          industry: { type: 'string' },
          minMarketCap: { type: 'number', description: '最低市值門檻(億)，預設 50，0 為不限' },
          minAvgScore: { type: 'number' },
          maxLandmines: { type: 'number' },
          limit: { type: 'number', description: '回傳筆數，預設 20' }
        }
      }
    },
    {
      name: 'inspectStock',
      description: '查詢單一股票的近8季財報、36個月營收、7大財務地雷、六大指標評分(含較前月MoM與較前季QoQ變化)、成長力分析與目標價區間',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string', description: '股票代號或名稱，例如 2330 或 台積電' } }
      }
    },
    {
      name: 'screenSixIndicators',
      description: '以財務六大指標評分及較前一個月(MoM)/較前一季(QoQ)評分變化篩選股票',
      parameters: {
        type: 'object',
        properties: {
          minAvgScore: { type: 'number' },
          momDeltaMode: { type: 'string', enum: ['ALL', 'UP', 'UP_015', 'NON_DEC', 'DOWN'] },
          qoqDeltaMode: { type: 'string', enum: ['ALL', 'UP', 'UP_030', 'UP_050', 'NON_DEC', 'DOWN'] },
          scope: { type: 'string', enum: ['ALL', 'HOLDINGS', 'WATCHLIST'] }
        }
      }
    },
    {
      name: 'estimateTwFairValue',
      description: '批量或單檔計算台股產業分流公允價（科技高資本支出/景氣循環常態化/金融營建PB殖利率/穩健DCF混合）與景氣循環位階提醒',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '單檔台股代號或名稱（如 2330 或 台積電）' },
          tickers: { type: 'array', items: { type: 'string' }, description: '批量台股代號清單（如 ["2330","2884","2603"]）' },
          growthRatePct: { type: 'number', description: '選填：覆寫前 5 年成長率 (%)' },
          discountRatePct: { type: 'number', description: '選填：覆寫折現率 WACC (%)' }
        }
      }
    },
    {
      name: 'runFourStepSop',
      description: '執行台股四步選股 SOP（整合零地雷、動能籌碼、台股公允價 1~5★ 與景氣循環位階風控）',
      parameters: {
        type: 'object',
        properties: {
          style: { type: 'string', enum: ['golden', 'inflection', 'defensive'] },
          requireMomentum: { type: 'boolean' },
          onlyUndervalued: { type: 'boolean', description: '只顯示 4★~5★ 低估標的' },
          minStars: { type: 'number', description: '最低星等 (1~5)' },
          limit: { type: 'number' }
        }
      }
    },
    {
      name: 'compareDualStocks',
      description: '雙股 PK 對比：比較兩檔股票的月收盤價與價差、八季財報、三年營收與六大指標得分',
      parameters: {
        type: 'object',
        properties: {
          codeA: { type: 'string' },
          codeB: { type: 'string' }
        }
      }
    }
  ]
});
