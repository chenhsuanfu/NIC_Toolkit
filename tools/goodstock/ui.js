import { GoodStockCore } from './core.js';
import { GoodStockData } from './data.js';
import { UsGoodStockCore, US_SOP_STYLES, HEALTH_META, MOAT_META, estimateMorningstarFairValue, buildUsAiValuationPrompt } from './us-core.js';
import { HORIZON_OPTIONS, parseAiStockValuationResponse } from './time-machine.js';
import { DUAL_ENGINE_META, evaluateDualEngine, summarizeDualEngineUniverse, buildDualEngineAiPrompt, buildDualEngineDiagnostics } from './dual-engine.js';
import { renderAiAdvisorPanel, bindAiAdvisorPanel } from '../../core/ai-advisor.js';
import { GasApiClient } from '../../core/api-client.js';

const escAttr = (s) => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const fmtPriceDate = (stock) => {
  const raw = stock?.asOfDate || stock?.lastPriceDate || stock?.priceUpdatedAt || '';
  const m = String(raw).match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
};

const isFiniteNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const fmtFixed = (v, d = 2, suffix = '') => (isFiniteNum(v) ? `${Number(v).toFixed(d)}${suffix}` : '—');
const fmtSignedPct = (v, d = 2) => {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(d)}%`;
};
const fmtArrowPct = (v, d = 2) => {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  return `${n >= 0 ? '▲ +' : '▼ '}${n.toFixed(d)}%`;
};
const pctToneClass = (v) => (!isFiniteNum(v) ? 'text-muted' : Number(v) >= 0 ? 'text-emerald' : 'text-rose');
const cmpNullableNum = (va, vb, mul) => {
  const ha = isFiniteNum(va);
  const hb = isFiniteNum(vb);
  if (!ha && !hb) return 0;
  if (!ha) return 1;
  if (!hb) return -1;
  return (Number(va) - Number(vb)) * mul;
};

const fmtNum = (n, d = 2) => {
  if (!isFiniteNum(n)) return '—';
  return Number(n).toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d });
};
const fmtInt = (n) => {
  if (!isFiniteNum(n)) return '—';
  return Math.round(Number(n)).toLocaleString('zh-TW');
};

export class GoodStockUI {
  constructor() {
    this.marketTab = 'TW'; // 'TW' | 'US'
    this.mainTab = 'screener'; // 'screener' | 'pk'
    this.screenerMode = 'sop_guide'; // 'sop_guide' | 'us_sop' | 'six_indicators' | 'strong' | 'financial' | 'trend' | 'newhigh'
    this.selectedCode = '2330';
    this.infoSection = 'all'; // 'all' | 'report' | 'health' | 'timemachine' | 'target1y' | 'target3y'
    this.healthTab = 'six'; // 'landmines' | 'six' | 'growth'
    this.tmHorizon = 'T60'; // 'T60' | 'T20' | 'T5'
    this.tmBlindMode = false;
    this.tmRevealedKeys = new Set();
    this.sopCalPanelOpen = { TW: false, US: false };
    this.sopCalDraftText = { TW: '', US: '' };
    this.sopCalTrial = { TW: null, US: null };
    this.sopCalError = { TW: '', US: '' };
    this.sopCalListTab = { TW: 'bullish', US: 'bullish' };
    this.stockAiJsonDraft = {};
    this.stockAiJsonError = {};
    this.usDetailTab = 'health'; // 'health' | 'timemachine'
    this.twRevCutoffByCode = {};
    this.twRevForecastYoYByCode = {};
    this.twRevManualByCode = {};
    this.pkCodeA = '5274';
    this.pkCodeB = '2059';
    this.customPeBands = null;
    this.isFetchingLive = false;
    this.isSyncingAllPrices = false;
    this.isSyncingAllFinancials = false;
    this.syncFinProgress = null; // { done, total, successCount, failCount, lastCode }
    this.showAdvancedFilters = false; // Collapsed by default for clean mobile & desktop layout
    this.showMaintenancePanel = false;
    this.activeSixPreset = null;
    this.activeFinPreset = 'DEFAULT';
    this.lastScreenerCodes = [];
    this.recentCodes = this._loadRecentCodes();

    // Universal table sort state across all screeners
    this.tableSort = {
      six_indicators: { col: 'marketCap', dir: 'desc' },
      strong: { col: 'gain', dir: 'desc' },
      financial: { col: 'doubleArrow', dir: 'desc' },
      trend: { col: 'change10dPct', dir: 'desc' },
      newhigh: { col: 'avgScore', dir: 'desc' }
    };

    // Pagination limit per screener to keep mobile DOM fast & responsive
    this.pageLimit = {
      us_sop: 50,
      six_indicators: 50,
      strong: 50,
      financial: 50,
      trend: 50,
      newhigh: 50
    };

    // Isolated US SOP state (completely separate from TW stock data)
    this.usSopStyle = 'compounder';
    this.usSopSector = 'ALL';
    this.usSopHealthFilter = 'ALL';
    this.usSopOnlyImproving = false;
    this.usSopOnlyUndervalued = false;
    this.usSopExcludeRed = true;
    this.usSopStrictTrend = true;
    this.usSopExpandFocus = false;
    this.usSopInspectCode = null;
    this.usSopSearchQuery = '';
    this.usDualEngineFilter = 'ALL'; // 'ALL' | 'ENGINE_A' | 'ENGINE_B' | 'WATCH_A' | 'WATCH_B'
    this.aiAdvisorState = { scope: 'goodstock', open: true, maskAmounts: true, draft: '', error: '', activeReport: null };
    this.usFvOverrides = this._loadUsFvOverrides();
    this.twFvOverrides = this._loadTwFvOverrides();
    this.aiValCache = {};
    this.aiValLoadingKey = null;
    this.isFetchingUsLive = false;
    this.usSopSort = { col: 'totalScore', dir: 'desc' };
    this._usUniverseTriggered = false;

    this.sixFilters = {
      scope: 'ALL',
      industry: 'ALL',
      minAvgScore: 0,
      maxLandmines: '',
      onlyInflection: false,
      momDeltaMode: 'ALL',
      qoqDeltaMode: 'ALL',
      improvedItem: 'ALL',
      minRevScore: 0,
      minOpScore: 0,
      minProfitScore: 0,
      minEpsScore: 0,
      minInvScore: 0,
      minFcfScore: 0,
      sortBy: 'avgScore'
    };

    this.sopStyle = 'golden'; // 'golden' | 'inflection' | 'defensive'
    this.sopRequireMomentum = false;
    this.sopOnlyUndervalued = false;
    this.twSopInspectCode = null;
    this.twDualEngineFilter = 'ALL'; // 'ALL' | 'ENGINE_A' | 'ENGINE_B' | 'WATCH_A' | 'WATCH_B'
    this.twModalTab = 'fairvalue'; // 'fairvalue' | 'six' | 'financials' | 'dual_engine'

    this.strongFilters = {
      scope: 'ALL',
      minPrice: 50,
      minOpMargin: 0,
      minVolumeLots: 100,
      cond1Days: 5,
      cond1GainPct: 20,
      cond2Days: 3,
      cond2PrevDays: 10,
      cond2VolSurgePct: 50,
      cond3Days: '',
      cond3GainPct: ''
    };

    this.finFilters = {
      scope: 'ALL',
      industry: 'ALL',
      minOpMargin: 10,
      maxOpMargin: '',
      minEps: 1,
      maxEps: '',
      minRevYoY: 20,
      maxRevYoY: '',
      minCumYoY: 20,
      maxCumYoY: '',
      minDoubleArrow: '',
      maxDoubleArrow: '',
      minPrice: '',
      maxPrice: '',
      minPe: '',
      maxPe: '',
      minChange1m: '',
      maxChange1m: '',
      minVolume: '',
      maxVolume: '',
      sortBy: 'doubleArrow'
    };

    this.trendFilters = {
      scope: 'ALL',
      moveDays: 20,
      moveDir: 'UP',
      movePct: 30,
      breakoutDays: 20,
      breakoutDir: 'HIGH',
      maFilter: 'ALL'
    };

    this.newHighFilters = {
      scope: 'ALL',
      revHighMonths: 3,
      opHighQuarters: 3,
      epsHighQuarters: 3,
      priceHighDays: 20,
      volHighDays: 5
    };
  }

  _loadRecentCodes() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('nic_goodstock_recent_v1') : null;
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(Boolean).slice(0, 6) : [];
    } catch (_) {
      return [];
    }
  }

  _pushRecentCode(code) {
    const clean = String(code || '').replace(/\.TW$/i, '').trim();
    if (!clean) return;
    this.recentCodes = [clean, ...this.recentCodes.filter((c) => c !== clean)].slice(0, 6);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('nic_goodstock_recent_v1', JSON.stringify(this.recentCodes));
      }
    } catch (_) {}
  }

  getViewSnapshot() {
    let label = '好股價';
    if (this.mainTab === 'screener') label = '選股結果';
    else if (this.mainTab === 'stock_info') label = `${this.selectedCode} 健診`;
    else if (this.mainTab === 'pk') label = '雙股 PK';
    return {
      label,
      state: {
        mainTab: this.mainTab,
        screenerMode: this.screenerMode,
        selectedCode: this.selectedCode,
        infoSection: this.infoSection,
        healthTab: this.healthTab,
        pkCodeA: this.pkCodeA,
        pkCodeB: this.pkCodeB,
        showAdvancedFilters: this.showAdvancedFilters
      }
    };
  }

  restoreViewSnapshot(snap) {
    if (!snap) return;
    if (snap.mainTab) this.mainTab = snap.mainTab;
    if (snap.screenerMode) this.screenerMode = snap.screenerMode;
    if (snap.selectedCode) this.selectedCode = snap.selectedCode;
    if (snap.infoSection) this.infoSection = snap.infoSection;
    if (snap.healthTab) this.healthTab = snap.healthTab;
    if (snap.pkCodeA) this.pkCodeA = snap.pkCodeA;
    if (snap.pkCodeB) this.pkCodeB = snap.pkCodeB;
    if (snap.showAdvancedFilters !== undefined) this.showAdvancedFilters = Boolean(snap.showAdvancedFilters);
  }

  handleEscape() {
    if (this.usSopInspectCode) {
      this.usSopInspectCode = null;
      return true;
    }
    if (this.twSopInspectCode) {
      this.twSopInspectCode = null;
      return true;
    }
    if (this.showMaintenancePanel) {
      this.showMaintenancePanel = false;
      return true;
    }
    if (this.showAdvancedFilters) {
      this.showAdvancedFilters = false;
      return true;
    }
    return false;
  }

  openStockInfo(rawCode, subView = 'all') {
    const raw = String(rawCode || '2330').trim();
    const isTw = /\.TW[O]?$/i.test(raw) || /^\d+[A-Za-z]?$/.test(raw);
    if (!isTw && /^[A-Za-z][A-Za-z0-9.\-]*$/.test(raw)) {
      const sym = raw.toUpperCase().replace(/\./g, '-');
      this.marketTab = 'US';
      this.mainTab = 'screener';
      this.screenerMode = 'us_sop';
      this.twSopInspectCode = null;
      this.usSopInspectCode = sym;
      this.usDetailTab = 'fairvalue';
      return;
    }
    const clean = raw.replace(/\.TW[O]?$/i, '').trim() || '2330';
    this.marketTab = 'TW';
    this.selectedCode = clean;
    this.usSopInspectCode = null;
    this.twSopInspectCode = clean;
    if (subView === 'health') this.twModalTab = 'six';
    else if (subView === 'timemachine') this.twModalTab = 'timemachine';
    else if (subView === 'report') this.twModalTab = 'financials';
    else if (subView === 'ai_cal') this.twModalTab = 'ai_cal';
    else this.twModalTab = 'fairvalue';
    this.customPeBands = null;
    this._pushRecentCode(this.selectedCode);
  }

  _toggleSort(mode, col, defaultDir = 'desc') {
    const cur = this.tableSort[mode] || { col, dir: defaultDir };
    if (cur.col === col) {
      cur.dir = cur.dir === 'desc' ? 'asc' : 'desc';
    } else {
      cur.col = col;
      cur.dir = defaultDir;
    }
    this.tableSort[mode] = cur;
  }

  _sortTh(mode, col, label, defaultDir = 'desc', align = 'right') {
    const cur = this.tableSort[mode] || {};
    const isAct = cur.col === col;
    const arrow = isAct ? (cur.dir === 'desc' ? '▼' : '▲') : '↕';
    const alignCss = align === 'right' ? 'text-align:right;' : '';
    return `<th class="sortable ${isAct ? 'sort-active' : ''}" data-gs-sort-mode="${mode}" data-gs-sort-col="${col}" data-gs-sort-def="${defaultDir}" style="${alignCss}">${label}<span class="sort-indicator">${arrow}</span></th>`;
  }

  _sortResults(mode, list, lookbackDays = 5) {
    const cfg = this.tableSort[mode] || { col: 'avgScore', dir: 'desc' };
    const mul = cfg.dir === 'asc' ? 1 : -1;
    const col = cfg.col;
    return [...list].sort((a, b) => {
      if (col === 'code') return String(a.code || '').localeCompare(String(b.code || '')) * mul;
      if (col === 'industry') return String(a.industry || '').localeCompare(String(b.industry || '')) * mul;
      if (col === 'totalScore') return cmpNullableNum(a.rankInfo?.totalScore, b.rankInfo?.totalScore, mul);
      if (col === 'dimQuality') return cmpNullableNum(a.rankInfo?.dimensions?.quality, b.rankInfo?.dimensions?.quality, mul);
      if (col === 'dimMomentum') return cmpNullableNum(a.rankInfo?.dimensions?.momentum, b.rankInfo?.dimensions?.momentum, mul);
      if (col === 'dimValuation') return cmpNullableNum(a.rankInfo?.dimensions?.valuation, b.rankInfo?.dimensions?.valuation, mul);
      if (col === 'dimSafety') return cmpNullableNum(a.rankInfo?.dimensions?.safety, b.rankInfo?.dimensions?.safety, mul);
      if (col === 'peg') return cmpNullableNum(a.rankInfo?.metrics?.peg, b.rankInfo?.metrics?.peg, mul);
      if (col === 'yield') return cmpNullableNum(a.rankInfo?.metrics?.yield ?? a.yield, b.rankInfo?.metrics?.yield ?? b.yield, mul);
      if (col === 'price') return cmpNullableNum(a.price, b.price, mul);
      if (col === 'marketCap') return cmpNullableNum(a.marketCap, b.marketCap, mul);
      if (col === 'pe') return cmpNullableNum(a.pe, b.pe, mul);
      if (col === 'avgScore') return cmpNullableNum(a.sixEval?.current?.avgScore, b.sixEval?.current?.avgScore, mul);
      if (col === 'deltaMoM') return cmpNullableNum(a.sixEval?.deltaMoM, b.sixEval?.deltaMoM, mul);
      if (col === 'deltaQoQ') return cmpNullableNum(a.sixEval?.deltaQoQ, b.sixEval?.deltaQoQ, mul);
      if (col === 's0') return cmpNullableNum(a.sixEval?.itemComparisons?.[0]?.score, b.sixEval?.itemComparisons?.[0]?.score, mul);
      if (col === 's1') return cmpNullableNum(a.sixEval?.itemComparisons?.[1]?.score, b.sixEval?.itemComparisons?.[1]?.score, mul);
      if (col === 's2') return cmpNullableNum(a.sixEval?.itemComparisons?.[2]?.score, b.sixEval?.itemComparisons?.[2]?.score, mul);
      if (col === 's3') return cmpNullableNum(a.sixEval?.itemComparisons?.[3]?.score, b.sixEval?.itemComparisons?.[3]?.score, mul);
      if (col === 's4') return cmpNullableNum(a.sixEval?.itemComparisons?.[4]?.score, b.sixEval?.itemComparisons?.[4]?.score, mul);
      if (col === 's5') return cmpNullableNum(a.sixEval?.itemComparisons?.[5]?.score, b.sixEval?.itemComparisons?.[5]?.score, mul);
      if (col === 'landmines') return cmpNullableNum(a.landmines?.hitCount, b.landmines?.hitCount, mul);
      if (col === 'doubleArrow') return cmpNullableNum(a.doubleArrow, b.doubleArrow, mul);
      if (col === 'gain') {
        const gA = lookbackDays >= 10 ? a.change10dPct : a.change5dPct;
        const gB = lookbackDays >= 10 ? b.change10dPct : b.change5dPct;
        return cmpNullableNum(gA, gB, mul);
      }
      if (col === 'change1mPct') return cmpNullableNum(a.change1mPct, b.change1mPct, mul);
      if (col === 'change5dPct') return cmpNullableNum(a.change5dPct, b.change5dPct, mul);
      if (col === 'change10dPct') return cmpNullableNum(a.change10dPct, b.change10dPct, mul);
      if (col === 'change20dPct') return cmpNullableNum(a.change20dPct, b.change20dPct, mul);
      if (col === 'volumeLots') return cmpNullableNum(a.volumeLots, b.volumeLots, mul);
      if (col === 'latestOpMargin') return cmpNullableNum(a.latestOpMargin, b.latestOpMargin, mul);
      if (col === 'latestEps') return cmpNullableNum(a.latestEps, b.latestEps, mul);
      if (col === 'latestNetMargin') return cmpNullableNum(a.latestNetMargin, b.latestNetMargin, mul);
      if (col === 'latestRevYoY') return cmpNullableNum(a.latestRevYoY, b.latestRevYoY, mul);
      if (col === 'latestCumYoY') return cmpNullableNum(a.latestCumYoY, b.latestCumYoY, mul);
      if (col === 'revNewHighMonths') return cmpNullableNum(a.revNewHighMonths, b.revNewHighMonths, mul);
      return 0;
    });
  }

  render(container, state, store, showToast) {
    if (!this._universeTriggered) {
      this._universeTriggered = true;
      GoodStockCore.loadUniverseIndex().then((idx) => {
        if (idx && idx.stocks?.length) {
          this.render(container, store.getState(), store, showToast);
        }
      });
    }
    if (this.screenerMode === 'us_sop' && !this._usUniverseTriggered) {
      this._usUniverseTriggered = true;
      UsGoodStockCore.loadUniverseIndex().then((idx) => {
        if (idx && idx.stocks?.length) {
          this.render(container, store.getState(), store, showToast);
        }
      });
    }
    const universe = GoodStockCore.getEnrichedUniverse(state);
    const industries = Array.from(new Set(universe.map((s) => s.industry))).filter(Boolean);

    const syncedLiveCount = universe.filter((s) => s.dataSource === 'finmind-live').length;
    const isBusySync = this.isSyncingAllFinancials || this.isSyncingAllPrices;
    const maintLabel = this.isSyncingAllFinancials && this.syncFinProgress
      ? `⏳ 財報 ${this.syncFinProgress.done}/${this.syncFinProgress.total}`
      : (this.isSyncingAllPrices ? '⏳ 同步股價...' : `資料更新 ${this.showMaintenancePanel ? '▴' : '▾'}`);

    const isAiAdvisor = this.marketTab === 'AI';
    const isUsMarket = !isAiAdvisor && (this.marketTab === 'US' || this.screenerMode === 'us_sop');
    const activeTwModalStock = (!isUsMarket && !isAiAdvisor && this.twSopInspectCode)
      ? (universe.find((s) => String(s.code) === String(this.twSopInspectCode)) || null)
      : null;

    container.innerHTML = `
      <!-- Top Market Split Bar (TW / US / AI Advisor) -->
      <div class="action-toolbar" style="margin-bottom:${!isUsMarket && !isAiAdvisor && this.showMaintenancePanel ? '8px' : '14px'};">
        <div class="action-toolbar-group">
          <button class="btn ${!isUsMarket && !isAiAdvisor ? 'btn-primary' : 'btn-ghost'}" data-gs-market="TW">
            🇹🇼 台股市場
          </button>
          <button class="btn ${isUsMarket ? 'btn-primary' : 'btn-ghost'}" data-gs-market="US">
            🇺🇸 美股市場
          </button>
          <button class="btn ${isAiAdvisor ? 'btn-primary' : 'btn-ghost'}" data-gs-market="AI">
            🤖 AI 健檢與優化
          </button>
        </div>

        <div class="action-toolbar-group">
          <input type="search" class="form-control font-mono" id="gs-quick-jump-input" placeholder="${isUsMarket ? '美股代號 (如 NVDA)' : '代號/名稱 (如 2330)'}" style="width:152px; padding:5px 9px;" />
          <button class="btn btn-ghost btn-sm" id="btn-gs-quick-jump">查詢</button>
          ${!isUsMarket && !isAiAdvisor ? `
            <button class="btn ${this.showMaintenancePanel || isBusySync ? 'btn-primary' : 'btn-ghost'} btn-sm" id="btn-gs-toggle-maint" aria-expanded="${this.showMaintenancePanel ? 'true' : 'false'}">
              ${maintLabel}
            </button>
          ` : ''}
        </div>
      </div>

      ${!isUsMarket && !isAiAdvisor ? `
        <div class="gs-maintenance-panel" id="gs-maintenance-panel" ${this.showMaintenancePanel ? '' : 'hidden'} style="margin-bottom:14px;">
          <span class="text-muted" style="font-size:12px; font-weight:600;">台股資料維護與即時同步：</span>
          <button class="btn ${this.isSyncingAllFinancials ? 'btn-primary' : 'btn-ghost'} btn-sm" id="btn-gs-sync-all-financials" ${this.isSyncingAllFinancials ? 'disabled' : ''}>
            ${this.isSyncingAllFinancials && this.syncFinProgress
              ? `同步財報 (${this.syncFinProgress.done}/${this.syncFinProgress.total})`
              : `同步真實財報 (${syncedLiveCount}/${universe.length})`}
          </button>
          <button class="btn btn-ghost btn-sm" id="btn-gs-sync-all-prices" ${this.isSyncingAllPrices ? 'disabled' : ''}>
            ${this.isSyncingAllPrices ? '同步中...' : `同步最新股價 (${universe.length}檔)`}
          </button>
          <a class="btn btn-ghost btn-sm" href="https://github.com/chenhsuanfu/NIC_Toolkit/actions/workflows/update-goodstock-universe.yml" target="_blank" rel="noopener" title="前往 GitHub Actions 立即觸發上市＋上櫃全市場抓取">
            ⚡ 觸發全市場更新
          </a>
          <button class="btn btn-ghost btn-sm" id="btn-gs-reload-universe" title="重新讀取最新 tw-universe-index.json">
            🔄 重載全市場索引
          </button>
        </div>
      ` : ''}

      <div id="goodstock-main-body">
        ${isAiAdvisor
          ? `${this._renderGoodStockDiagnosticsCard(state)}${renderAiAdvisorPanel(this.aiAdvisorState, 'goodstock')}`
          : isUsMarket
            ? this._renderUsSopScreener(state)
            : this._renderTwMarketMain(state, universe, industries)}
      </div>

      ${activeTwModalStock ? this._renderTwSopInspectModal(activeTwModalStock, this._twModalNavCodes || []) : ''}
    `;

    this._bindEvents(container, state, store, showToast);
  }

  _renderGoodStockDiagnosticsCard(state) {
    const twUni = GoodStockCore.getEnrichedUniverse(state);
    const usUni = UsGoodStockCore.getRawStocks();
    const twDiag = buildDualEngineDiagnostics(twUni, { market: 'TW' });
    const usDiag = buildDualEngineDiagnostics(usUni, { market: 'US' });

    const renderMktBlock = (title, diag) => {
      const c = diag.completeness;
      const mb = c.missingBreakdown;
      const fa = diag.funnelA;
      const fb = diag.funnelB;
      const bar = (label, cnt, tot, tone = 'var(--accent-blue)') => {
        const pct = tot > 0 ? Math.round((cnt / tot) * 1000) / 10 : 0;
        return `
          <div style="font-size:11.5px; margin-bottom:4px;">
            <div style="display:flex; justify-content:space-between;">
              <span>${label}</span>
              <span class="font-mono"><strong>${cnt}</strong> (${pct}%)</span>
            </div>
            <div style="height:6px; border-radius:3px; background:rgba(148,163,184,0.16); overflow:hidden;">
              <div style="height:100%; width:${Math.max(cnt > 0 ? 3 : 0, Math.min(100, pct))}%; background:${tone};"></div>
            </div>
          </div>
        `;
      };
      return `
        <div style="padding:10px 12px; border-radius:10px; border:1px solid ${c.isDegraded ? 'rgba(245,158,11,0.45)' : 'var(--border-color)'}; background:var(--bg-subtle);">
          <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px; margin-bottom:8px;">
            <strong style="font-size:13px;">${title}（共 ${c.total} 檔）</strong>
            <span class="pill ${c.isDegraded ? 'pill-amber' : 'pill-emerald'}" style="font-size:11px;">
              ${c.total === 0 ? '⚠️ 索引尚未載入' : c.isDegraded ? `⚠️ 不完整率 ${c.incompletePct}%（已降級保護）` : `🟢 完整率 ${(100 - c.incompletePct).toFixed(1)}%`}
            </span>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:5px; margin-bottom:10px; font-size:11px;">
            <span class="pill font-mono">缺 200MA: ${mb.ma200}</span>
            <span class="pill font-mono">缺 RSI(14): ${mb.rsi14}</span>
            <span class="pill font-mono">缺 5Y PE%: ${mb.pe5yPct}</span>
            <span class="pill font-mono">缺 FCF: ${mb.fcf}</span>
            <span class="pill font-mono">缺 52W: ${mb.high52w}</span>
            <span class="pill font-mono">缺量比: ${mb.volRatio20d}</span>
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:10px;">
            <div>
              <div style="font-size:11.5px; font-weight:700; margin-bottom:4px;">🛡️ 引擎 A（逆勢左側漏斗）</div>
              ${bar('1. 安全網通過', fa.passSafety, fa.total, 'var(--accent-blue)')}
              ${bar('2. 安全網＋低估錨定', fa.passSafetyAndVal, fa.total, 'var(--accent-blue)')}
              ${bar('3. 正式觸發 / 準左側', fa.triggeredA + fa.watchA, fa.total, 'var(--accent-emerald)')}
              <div class="text-muted" style="font-size:10.5px;">景氣循環低 PE 陷阱攔截：<strong>${fa.cyclicalTrapBlocked}</strong> 檔（攔截比 ${diag.trapOverlapPct}%）</div>
            </div>
            <div>
              <div style="font-size:11.5px; font-weight:700; margin-bottom:4px;">🚀 引擎 B（順勢右側漏斗）</div>
              ${bar('1. 多頭趨勢模板通過', fb.passTrend, fb.total, 'var(--accent-emerald)')}
              ${bar('2. 趨勢＋基本面催化', fb.passTrendAndCat, fb.total, 'var(--accent-emerald)')}
              ${bar('3. 正式觸發 / 準右側', fb.triggeredB + fb.watchB, fb.total, 'var(--accent-amber)')}
              <div class="text-muted" style="font-size:10.5px;">突破乖離過大（&gt;12%）攔截：<strong>${fb.overextendedBlocked}</strong> 檔</div>
            </div>
          </div>
        </div>
      `;
    };

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header" style="margin-bottom:10px;">
          <div class="card-title">🩺 好股價資料健康度與雙引擎篩選漏斗診斷</div>
          <span class="text-muted" style="font-size:11.5px;">一眼定位缺失欄位與各層過濾瓶頸</span>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:12px;">
          ${renderMktBlock('🇹🇼 台股母體', twDiag)}
          ${renderMktBlock('🇺🇸 美股母體', usDiag)}
        </div>
      </div>
    `;
  }

  _renderTwMarketMain(state, universe, industries) {
    const isPk = this.mainTab === 'pk';
    const mode = this.screenerMode === 'us_sop' ? 'sop_guide' : this.screenerMode;
    return `
      <div class="sub-tabs">
        <button class="sub-tab ${!isPk && mode === 'sop_guide' ? 'active' : ''}" data-gs-screen="sop_guide">
          🎯 四步選股 SOP
        </button>
        <button class="sub-tab ${!isPk && mode === 'six_indicators' ? 'active' : ''}" data-gs-screen="six_indicators">
          六大指標選股
        </button>
        <button class="sub-tab ${!isPk && mode === 'strong' ? 'active' : ''}" data-gs-screen="strong">
          近期強勢股
        </button>
        <button class="sub-tab ${!isPk && mode === 'financial' ? 'active' : ''}" data-gs-screen="financial">
          財務選股 (雙箭頭)
        </button>
        <button class="sub-tab ${!isPk && mode === 'trend' ? 'active' : ''}" data-gs-screen="trend">
          趨勢選股
        </button>
        <button class="sub-tab ${!isPk && mode === 'newhigh' ? 'active' : ''}" data-gs-screen="newhigh">
          創新高選股
        </button>
        <button class="sub-tab ${isPk ? 'active' : ''}" data-gs-main="pk">
          ⚔️ 雙股 PK (${this.pkCodeA} vs ${this.pkCodeB})
        </button>
      </div>

      ${isPk ? this._renderPkMain(state, universe) : `
        ${mode === 'sop_guide' ? this._renderSopGuideScreener(state) : ''}
        ${mode === 'six_indicators' ? this._renderSixIndicatorsScreener(state, industries, universe) : ''}
        ${mode === 'strong' ? this._renderStrongScreener(state) : ''}
        ${mode === 'financial' ? this._renderFinancialScreener(state, industries) : ''}
        ${mode === 'trend' ? this._renderTrendScreener(state) : ''}
        ${mode === 'newhigh' ? this._renderNewHighScreener(state) : ''}
      `}
    `;
  }

  _renderDeltaBadge(delta, prefix = '') {
    if (!isFiniteNum(delta)) {
      return `<span class="text-muted" style="font-size:11px;">—</span>`;
    }
    const d = Number(delta);
    if (d > 0) {
      return `<span class="pill pill-emerald">${prefix}▲ +${d.toFixed(2)}</span>`;
    }
    if (d < 0) {
      return `<span class="pill pill-rose">${prefix}▼ ${d.toFixed(2)}</span>`;
    }
    return `<span class="pill">${prefix}0.00</span>`;
  }

  _renderItemScoreCell(itemComp) {
    if (!itemComp || !isFiniteNum(itemComp.score)) {
      return `<span class="text-muted" style="font-size:11px;">—</span>`;
    }
    const s = Number(itemComp.score);
    const cls = s >= 3.5 ? 'text-emerald' : s < 2.0 ? 'text-rose' : '';
    const arrows = [];
    if (itemComp.deltaMoM > 0) arrows.push(`<span class="text-emerald" title="較前月 +${itemComp.deltaMoM}">月▲</span>`);
    else if (itemComp.deltaMoM < 0) arrows.push(`<span class="text-rose" title="較前月 ${itemComp.deltaMoM}">月▼</span>`);

    if (itemComp.deltaQoQ > 0) arrows.push(`<span class="text-emerald" title="較前季 +${itemComp.deltaQoQ}">季▲</span>`);
    else if (itemComp.deltaQoQ < 0) arrows.push(`<span class="text-rose" title="較前季 ${itemComp.deltaQoQ}">季▼</span>`);

    return `
      <div class="font-mono ${cls}" style="font-weight:700;">${s.toFixed(1)}</div>
      ${arrows.length ? `<div style="font-size:10px; line-height:1.1;">${arrows.join(' ')}</div>` : ''}
    `;
  }

  _renderLoadMoreBar(mode, shown, total) {
    if (shown >= total) return '';
    const step = 50;
    return `
      <div style="display:flex; justify-content:center; align-items:center; gap:10px; padding:12px 0 4px;">
        <span class="text-muted" style="font-size:12px;">已顯示 ${shown} / 共 ${total} 檔</span>
        <button class="btn btn-ghost btn-sm" data-gs-load-more="${mode}">顯示更多 (+${step} 檔)</button>
      </div>
    `;
  }

  _renderSixIndicatorsScreener(state, industries, universe = []) {
    const f = this.sixFilters;
    const rawResults = GoodStockCore.screenStocks(state, 'six_indicators', f);
    const results = this._sortResults('six_indicators', rawResults);
    this.lastScreenerCodes = results.map((s) => s.code);
    const limit = this.pageLimit.six_indicators || 50;
    const visible = results.slice(0, limit);
    const allCount = universe.length || GoodStockData.getAllStocks().length;
    const syncedCount = universe.filter((s) => s.dataSource === 'finmind-live' || s.dataSource === 'finmind-batch').length;
    const pBtn = (key, label) => `<button class="btn ${this.activeSixPreset === key ? 'btn-primary' : 'btn-ghost'} btn-sm" data-six-preset="${key}">${label}</button>`;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="action-toolbar" style="margin-bottom:0;">
          <div class="action-toolbar-group">
            ${pBtn('ETF_0050', '0050 成分股 (50檔)')}
            ${pBtn('INFLECTION', '🚀 剛翻紅拐點 (<3→≥3)')}
            ${pBtn('ALL_HIGH', '資優高分 (≥3.0分)')}
            ${pBtn('MOM_UP', '較前月轉強 (MoM ▲)')}
            ${pBtn('QOQ_UP', '較前季躍進 (QoQ ▲)')}
            ${pBtn('DUAL_UP', '雙重成長')}
            ${pBtn('MY_HOLDINGS', '我的庫存台股')}
            ${pBtn('WEAKENING', '評分轉弱 (▼)')}
            <button class="btn btn-ghost btn-sm" data-six-preset="RESET">↺ 重設</button>
          </div>
          <button class="btn ${this.showAdvancedFilters ? 'btn-primary' : 'btn-ghost'} btn-sm" id="btn-toggle-gs-filters">
            ${this.showAdvancedFilters ? '▲ 收起進階篩選' : '▾ 進階篩選條件'}
          </button>
        </div>

        ${this.showAdvancedFilters ? `
          <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--border-color);">
            <div class="form-grid" style="margin-bottom:10px;">
              <div class="form-group">
                <label class="form-label">篩選範圍</label>
                <select class="form-select" id="six-scope">
                  <option value="ALL" ${f.scope === 'ALL' ? 'selected' : ''}>全股票池 (${allCount} 檔)</option>
                  <option value="ETF_0050" ${f.scope === 'ETF_0050' ? 'selected' : ''}>0050 台灣50成分股 (50 檔)</option>
                  <option value="SYNCED_FIN" ${f.scope === 'SYNCED_FIN' ? 'selected' : ''}>已更新完整財報 (${syncedCount} 檔)</option>
                  <option value="HOLDINGS" ${f.scope === 'HOLDINGS' ? 'selected' : ''}>僅看我的庫存持股</option>
                  <option value="WATCHLIST" ${f.scope === 'WATCHLIST' ? 'selected' : ''}>僅看我的觀察清單</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">產業別</label>
                <select class="form-select" id="six-industry">
                  <option value="ALL">全部產業</option>
                  ${industries.map((ind) => `<option value="${ind}" ${f.industry === ind ? 'selected' : ''}>${ind}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">當期平均分區間 (0.0 ~ 4.0)</label>
                <div style="display:flex; align-items:center; gap:6px;">
                  <input class="form-control font-mono" id="six-min-avg" type="number" step="0.1" min="0" max="4" value="${f.minAvgScore ?? 0}" style="width:76px; padding:6px 8px;" />
                  <span class="text-muted">~</span>
                  <input class="form-control font-mono" id="six-max-avg" type="number" step="0.1" min="0" max="4" value="${f.maxAvgScore ?? 4}" style="width:76px; padding:6px 8px;" />
                </div>
              </div>
              <div class="form-group">
                <label class="form-label">財務地雷上限 (共7項)</label>
                <select class="form-select" id="six-max-landmines">
                  <option value="" ${f.maxLandmines === '' ? 'selected' : ''}>不限</option>
                  <option value="0" ${String(f.maxLandmines) === '0' ? 'selected' : ''}>0 項地雷</option>
                  <option value="1" ${String(f.maxLandmines) === '1' ? 'selected' : ''}>≤ 1 項地雷</option>
                  <option value="2" ${String(f.maxLandmines) === '2' ? 'selected' : ''}>≤ 2 項地雷</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">與前一個月比較 (ΔMoM)</label>
                <select class="form-select" id="six-mom-mode">
                  <option value="ALL" ${f.momDeltaMode === 'ALL' ? 'selected' : ''}>不限</option>
                  <option value="UP" ${f.momDeltaMode === 'UP' ? 'selected' : ''}>▲ 較前月上升 (&gt; 0)</option>
                  <option value="UP_015" ${f.momDeltaMode === 'UP_015' ? 'selected' : ''}>▲ 較前月明顯上升 (≥ +0.15)</option>
                  <option value="NON_DEC" ${f.momDeltaMode === 'NON_DEC' ? 'selected' : ''}>持平或上升 (≥ 0)</option>
                  <option value="DOWN" ${f.momDeltaMode === 'DOWN' ? 'selected' : ''}>▼ 較前月下降 (&lt; 0)</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">與前一季比較 (ΔQoQ)</label>
                <select class="form-select" id="six-qoq-mode">
                  <option value="ALL" ${f.qoqDeltaMode === 'ALL' ? 'selected' : ''}>不限</option>
                  <option value="UP" ${f.qoqDeltaMode === 'UP' ? 'selected' : ''}>▲ 較前季上升 (&gt; 0)</option>
                  <option value="UP_030" ${f.qoqDeltaMode === 'UP_030' ? 'selected' : ''}>▲ 較前季躍進 (≥ +0.30)</option>
                  <option value="UP_050" ${f.qoqDeltaMode === 'UP_050' ? 'selected' : ''}>▲ 較前季大躍進 (≥ +0.50)</option>
                  <option value="NON_DEC" ${f.qoqDeltaMode === 'NON_DEC' ? 'selected' : ''}>持平或上升 (≥ 0)</option>
                  <option value="DOWN" ${f.qoqDeltaMode === 'DOWN' ? 'selected' : ''}>▼ 較前季下降 (&lt; 0)</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">單項指標升等過濾</label>
                <select class="form-select" id="six-improved-item">
                  <option value="ALL" ${f.improvedItem === 'ALL' ? 'selected' : ''}>不限單項</option>
                  <option value="revGrowth_MoM" ${f.improvedItem === 'revGrowth_MoM' ? 'selected' : ''}>營收成長性 較前月升等 (MoM ▲)</option>
                  <option value="revGrowth_QoQ" ${f.improvedItem === 'revGrowth_QoQ' ? 'selected' : ''}>營收成長性 較前季升等 (QoQ ▲)</option>
                  <option value="opMargin_QoQ" ${f.improvedItem === 'opMargin_QoQ' ? 'selected' : ''}>營業利益率 較前季升等 (QoQ ▲)</option>
                  <option value="profitGrowth_QoQ" ${f.improvedItem === 'profitGrowth_QoQ' ? 'selected' : ''}>獲利成長性 較前季升等 (QoQ ▲)</option>
                  <option value="eps_QoQ" ${f.improvedItem === 'eps_QoQ' ? 'selected' : ''}>獲利能力(EPS) 較前季升等 (QoQ ▲)</option>
                  <option value="invTurnover_QoQ" ${f.improvedItem === 'invTurnover_QoQ' ? 'selected' : ''}>存貨周轉率 較前季升等 (QoQ ▲)</option>
                  <option value="fcf_QoQ" ${f.improvedItem === 'fcf_QoQ' ? 'selected' : ''}>自由現金流 較前季升等 (QoQ ▲)</option>
                </select>
              </div>
            </div>

            <div class="form-grid" style="grid-template-columns:repeat(auto-fit, minmax(135px, 1fr));">
              ${[
                ['six-min-rev', '① 營收成長最低分', f.minRevScore],
                ['six-min-op', '② 營益率最低分', f.minOpScore],
                ['six-min-profit', '③ 獲利成長最低分', f.minProfitScore],
                ['six-min-eps', '④ EPS最低分', f.minEpsScore],
                ['six-min-inv', '⑤ 存貨周轉最低分', f.minInvScore],
                ['six-min-fcf', '⑥ 自由現金最低分', f.minFcfScore]
              ].map(([id, label, val]) => `
                <div class="form-group">
                  <label class="form-label">${label}</label>
                  <select class="form-select" id="${id}">
                    <option value="0" ${Number(val) === 0 ? 'selected' : ''}>不限 (0+)</option>
                    <option value="2" ${Number(val) === 2 ? 'selected' : ''}>≥ 2.0 分</option>
                    <option value="3" ${Number(val) === 3 ? 'selected' : ''}>≥ 3.0 分</option>
                    <option value="4" ${Number(val) === 4 ? 'selected' : ''}>= 4.0 滿分</option>
                  </select>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Screener Results Table -->
      <div class="card">
        <div class="card-header" style="flex-wrap:wrap;">
          <div class="card-title">六大指標篩選結果（共 ${results.length} 檔）</div>
          <div class="text-muted" style="font-size:12px;">
            點擊任一欄位標題可切換排序；點擊股票代號進入「股票資訊」查看財報與目標價
          </div>
        </div>

        <div class="table-wrap desktop-table-only">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('six_indicators', 'code', '代號 / 名稱', 'asc', 'left')}
                ${this._sortTh('six_indicators', 'industry', '產業', 'asc', 'left')}
                ${this._sortTh('six_indicators', 'marketCap', '市值(億)', 'desc', 'right')}
                ${this._sortTh('six_indicators', 'price', '股價 (PE)', 'desc', 'right')}
                ${this._sortTh('six_indicators', 'avgScore', '當期總分', 'desc', 'right')}
                ${this._sortTh('six_indicators', 'deltaMoM', '較前月 (MoM)', 'desc', 'right')}
                ${this._sortTh('six_indicators', 'deltaQoQ', '較前季 (QoQ)', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's0', '①營收', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's1', '②營益率', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's2', '③淨利成長', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's3', '④EPS', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's4', '⑤存貨', 'desc', 'right')}
                ${this._sortTh('six_indicators', 's5', '⑥現金流', 'desc', 'right')}
                ${this._sortTh('six_indicators', 'landmines', '地雷', 'asc', 'right')}
                ${this._sortTh('six_indicators', 'doubleArrow', '雙箭頭', 'desc', 'right')}
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${visible.map((s) => {
                const ev = s.sixEval;
                const cur = ev.current;
                const comps = ev.itemComparisons;
                return `
                  <tr>
                    <td>
                      <div style="display:flex; align-items:center; gap:5px;">
                        <a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="font-weight:700; color:var(--accent-blue); text-decoration:none;">
                          ${s.code} ${s.name}
                        </a>
                        ${s.isHolding ? '<span class="pill" style="font-size:10px;">庫存</span>' : ''}
                        ${s.dataSource === 'finmind-live' ? '<span class="pill pill-emerald" style="font-size:9.5px;" title="已同步 FinMind 真實財報">實</span>' : ''}
                        ${s.dataSource === 'finmind-batch' ? `<span class="pill pill-emerald" style="font-size:9.5px;" title="已更新完整 8 季財報 (${s.finSyncedAt || ''})">財報</span>` : ''}
                      </div>
                    </td>
                    <td class="text-muted">${s.industry}</td>
                    <td class="font-mono" style="text-align:right;">${fmtNum(s.marketCap, 0)}</td>
                    <td class="font-mono" style="text-align:right;">
                      <div style="font-weight:700;">${fmtNum(s.price, 1)}</div>
                      <div class="text-muted" style="font-size:11px;">PE ${fmtFixed(s.pe, 1)}</div>
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      <div style="font-weight:700;" class="${cur.avgScore >= 3.2 ? 'text-emerald' : ''}">${fmtFixed(cur.avgScore, 2)}</div>
                      <span class="pill" style="font-size:10px;">${cur.grade}</span>
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      <div class="text-muted" style="font-size:11px;">前月 ${fmtFixed(ev.prevMonth?.avgScore, 2)}</div>
                      <div>${this._renderDeltaBadge(ev.deltaMoM)}</div>
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      <div class="text-muted" style="font-size:11px;">前季 ${fmtFixed(ev.prevQuarter?.avgScore, 2)}</div>
                      <div>${this._renderDeltaBadge(ev.deltaQoQ)}</div>
                    </td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[0])}</td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[1])}</td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[2])}</td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[3])}</td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[4])}</td>
                    <td style="text-align:right;">${this._renderItemScoreCell(comps[5])}</td>
                    <td style="text-align:right;">
                      <span class="pill ${s.landmines.hitCount === 0 ? 'pill-emerald' : s.landmines.hitCount >= 2 ? 'pill-rose' : ''}">
                        ${s.landmines.hitCount}/7
                      </span>
                    </td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">${fmtNum(s.doubleArrow, 1)}%</td>
                    <td>
                      <div style="display:flex; gap:4px;">
                        <button class="btn btn-ghost btn-sm" data-open-stock="${s.code}">健診</button>
                        <button class="btn btn-ghost btn-sm" data-pk-select="${s.code}">PK</button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
              ${visible.length === 0 ? `<tr><td colspan="16" class="text-muted" style="text-align:center; padding:20px;">無符合篩選條件的股票</td></tr>` : ''}
            </tbody>
          </table>
        </div>

        <div class="mobile-card-list">
          ${visible.length ? visible.map((s) => {
            const ev = s.sixEval;
            const cur = ev.current;
            return `
              <details class="m-stock-card">
                <summary>
                  <div class="m-stock-row1">
                    <div style="display:flex; align-items:center; gap:5px; min-width:0;">
                      <span class="font-mono" style="font-weight:700; font-size:14px; color:var(--accent-blue);">${s.code} ${s.name}</span>
                      ${s.isHolding ? '<span class="pill" style="font-size:9.5px;">庫存</span>' : ''}
                      ${s.dataSource === 'finmind-live' || s.dataSource === 'finmind-batch' ? `<span class="pill pill-emerald" style="font-size:9.5px;">財報</span>` : ''}
                    </div>
                    <span class="pill ${cur.avgScore >= 3.2 ? 'pill-emerald' : ''}">${fmtFixed(cur.avgScore, 2)} (${cur.grade})</span>
                  </div>
                  <div class="m-stock-row2">
                    <span class="font-mono" style="font-weight:600;">$${fmtNum(s.price, 1)} <span class="text-muted">市值 ${fmtNum(s.marketCap, 0)}億</span></span>
                    <span class="font-mono">雙箭頭 <b>${fmtNum(s.doubleArrow, 1)}%</b> · 地雷 ${s.landmines.hitCount}/7</span>
                  </div>
                </summary>
                <div class="m-stock-detail">
                  <div><span class="text-muted">產業：</span><span>${s.industry}</span></div>
                  <div><span class="text-muted">較前月：</span>${this._renderDeltaBadge(ev.deltaMoM)}</div>
                  <div><span class="text-muted">較前季：</span>${this._renderDeltaBadge(ev.deltaQoQ)}</div>
                  <div><span class="text-muted">來源：</span><span>${s.dataSource === 'finmind-live' ? 'FinMind 即時' : '內建財報'}</span></div>
                  <div style="grid-column: span 2; display:flex; gap:6px; margin-top:4px;">
                    <button type="button" class="btn btn-primary btn-sm" data-open-stock="${s.code}" style="flex:1;">詳細健診</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-pk-select="${s.code}" style="flex:1;">加入 PK</button>
                  </div>
                </div>
              </details>
            `;
          }).join('') : `<div class="text-muted" style="text-align:center; padding:18px;">無符合篩選條件的股票</div>`}
        </div>
        ${this._renderLoadMoreBar('six_indicators', visible.length, results.length)}
      </div>
    `;
  }

  _sortUsSopItems(list) {
    const { col, dir } = this.usSopSort || { col: 'totalScore', dir: 'desc' };
    const mul = dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (col === 'code') return String(a.code || '').localeCompare(String(b.code || '')) * mul;
      if (col === 'totalScore') return cmpNullableNum(a.sop?.totalScore, b.sop?.totalScore, mul);
      if (col === 'finAvgScore') return cmpNullableNum(a.sop?.avgScore, b.sop?.avgScore, mul);
      if (col === 'finDeltaYoY') return cmpNullableNum(a.sop?.deltaYoY, b.sop?.deltaYoY, mul);
      if (col === 'rsRating') return cmpNullableNum(a.rsRating, b.rsRating, mul);
      if (col === 'revenueGrowthPct') return cmpNullableNum(a.revenueGrowthPct, b.revenueGrowthPct, mul);
      if (col === 'earningsGrowthPct') return cmpNullableNum(a.earningsGrowthPct, b.earningsGrowthPct, mul);
      if (col === 'ruleOf40') return cmpNullableNum(a.ruleOf40, b.ruleOf40, mul);
      if (col === 'distMa50Pct') return cmpNullableNum(a.distMa50Pct, b.distMa50Pct, mul);
      if (col === 'forwardPe') return cmpNullableNum(a.forwardPe, b.forwardPe, mul);
      if (col === 'pegRatio') return cmpNullableNum(a.pegRatio, b.pegRatio, mul);
      if (col === 'fairValue') return cmpNullableNum(a.fairValueModel?.fairValue, b.fairValueModel?.fairValue, mul);
      if (col === 'marginOfSafetyPct') return cmpNullableNum(a.fairValueModel?.marginOfSafetyPct, b.fairValueModel?.marginOfSafetyPct, mul);
      if (col === 'stars') return cmpNullableNum(a.fairValueModel?.stars, b.fairValueModel?.stars, mul);
      if (col === 'price') return cmpNullableNum(a.price, b.price, mul);
      return 0;
    });
  }

  _usSortTh(col, label, defaultDir = 'desc', align = 'right') {
    const active = this.usSopSort?.col === col;
    const arrow = active ? (this.usSopSort.dir === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th data-us-sort-col="${col}" data-us-sort-def="${defaultDir}" style="text-align:${align}; cursor:pointer; user-select:none; white-space:nowrap;">${label}${arrow}</th>`;
  }

  /**
   * 5-axis SVG Radar Chart:
   * - Solid line: current fiscal year; Dashed line: previous fiscal year
   * - Missing dimension (null) is rendered as a gap (NOT zero!)
   */
  _renderUsRadarSvg(dims, prevDims) {
    const axes = [
      { key: 'profitability', label: '獲利力' },
      { key: 'growth', label: '成長力' },
      { key: 'dividend', label: '股息力' },
      { key: 'stability', label: '財務穩健' },
      { key: 'capitalAlloc', label: '資本配置' }
    ];
    const cx = 155;
    const cy = 122;
    const maxR = 72;
    const pt = (idx, val) => {
      const ang = -Math.PI / 2 + (idx * 2 * Math.PI) / 5;
      const r = (Math.max(0, Math.min(5, val)) / 5) * maxR;
      return [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
    };

    const rings = [1, 2, 3, 4, 5].map((lv) => {
      const pts = axes.map((_, i) => pt(i, lv).map((n) => n.toFixed(1)).join(',')).join(' ');
      return `<polygon points="${pts}" fill="none" stroke="rgba(148,163,184,0.22)" stroke-width="1" />`;
    }).join('');

    const spokes = axes.map((ax, i) => {
      const [x2, y2] = pt(i, 5);
      const labelScale = i === 0 ? 6.25 : (i === 2 || i === 3 ? 6.55 : 6.85);
      const [lx, ly] = pt(i, labelScale);
      const val = dims?.[ax.key];
      const valTxt = isFiniteNum(val) ? Number(val).toFixed(1) : '缺';
      return `
        <line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="rgba(148,163,184,0.25)" stroke-width="1" />
        <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="currentColor" style="font-size:11px; font-weight:600;">${ax.label} (${valTxt})</text>
      `;
    }).join('');

    const buildSeries = (dObj, stroke, fill, dashed) => {
      if (!dObj) return '';
      const vals = axes.map((a) => (isFiniteNum(dObj[a.key]) ? Number(dObj[a.key]) : null));
      const allPresent = vals.every((v) => v !== null);
      const dashAttr = dashed ? 'stroke-dasharray="4 3"' : '';
      let out = '';

      if (allPresent) {
        const pts = vals.map((v, i) => pt(i, v).map((n) => n.toFixed(1)).join(',')).join(' ');
        out += `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="2" ${dashAttr} />`;
      } else {
        // Draw segments only between adjacent non-null axes (gap for missing values)
        for (let i = 0; i < 5; i++) {
          const next = (i + 1) % 5;
          if (vals[i] !== null && vals[next] !== null) {
            const [x1, y1] = pt(i, vals[i]);
            const [x2, y2] = pt(next, vals[next]);
            out += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}" stroke-width="2" ${dashAttr} />`;
          }
        }
      }
      vals.forEach((v, i) => {
        if (v !== null) {
          const [x, y] = pt(i, v);
          out += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${dashed ? 2.5 : 3.5}" fill="${stroke}" />`;
        }
      });
      return out;
    };

    return `
      <svg viewBox="0 0 310 245" width="290" height="230" style="max-width:100%; overflow:visible;" aria-label="美股五維財報雷達圖">
        ${rings}
        ${spokes}
        ${buildSeries(prevDims, 'rgba(148,163,184,0.85)', 'rgba(148,163,184,0.08)', true)}
        ${buildSeries(dims, '#3b82f6', 'rgba(59,130,246,0.22)', false)}
      </svg>
    `;
  }

  _loadUsFvOverrides() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem('nic_us_fv_overrides_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  _saveUsFvOverrides() {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem('nic_us_fv_overrides_v1', JSON.stringify(this.usFvOverrides || {}));
    } catch (_) {}
  }

  _loadTwFvOverrides() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem('nic_tw_fv_overrides_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  _saveTwFvOverrides() {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem('nic_tw_fv_overrides_v1', JSON.stringify(this.twFvOverrides || {}));
    } catch (_) {}
  }

  _renderAiValuationSection(market, stock) {
    const key = `${market}:${stock.code}`;
    const isLoading = this.aiValLoadingKey === key;
    const aiRes = this.aiValCache[key] || null;
    return `
      <div style="margin-top:8px; padding:10px 12px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-elevated, rgba(59,130,246,0.04));">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px;">
          <div style="font-size:12px; font-weight:700;">🤖 AI 護城河與公允價深度診斷</div>
          <div style="display:flex; flex-wrap:wrap; gap:6px;">
            <button type="button" class="btn btn-ghost btn-sm" data-ai-copy-prompt="${key}">📋 複製 AI 估值 Prompt</button>
            <button type="button" class="btn btn-primary btn-sm" data-ai-run-val="${key}" ${isLoading ? 'disabled' : ''}>
              ${isLoading ? '⏳ AI 分析中...' : '🤖 AI 自動診斷'}
            </button>
          </div>
        </div>
        ${aiRes ? (aiRes.configured === false ? `
          <div class="text-muted" style="font-size:11.5px; margin-top:8px; line-height:1.5;">
            ℹ️ ${aiRes.error}
          </div>
        ` : `
          <div style="margin-top:8px; padding-top:8px; border-top:1px dashed var(--border-color); font-size:12px; display:flex; flex-direction:column; gap:6px;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
              <span class="pill pill-blue">AI 建議區間 ${aiRes.fairValueRange || '—'}</span>
              <span class="pill">護城河 ${aiRes.moat || '—'}</span>
              ${isFiniteNum(aiRes.suggestedGrowthPct) ? `<span class="pill">建議成長 ${aiRes.suggestedGrowthPct}%</span>` : ''}
              ${isFiniteNum(aiRes.suggestedWaccPct) ? `<span class="pill">建議 WACC ${aiRes.suggestedWaccPct}%</span>` : ''}
              ${market === 'US' && (isFiniteNum(aiRes.suggestedGrowthPct) || isFiniteNum(aiRes.suggestedWaccPct)) ? `
                <button type="button" class="btn btn-primary btn-sm" data-ai-apply-us="${stock.code}" style="padding:2px 8px; font-size:11px;">✨ 套入滑桿重算</button>
              ` : ''}
            </div>
            <div style="line-height:1.5;">${aiRes.summary || ''}</div>
            ${(aiRes.catalysts?.length || aiRes.risks?.length) ? `
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:8px; font-size:11.5px;">
                ${aiRes.catalysts?.length ? `<div><strong class="text-emerald">▲ 上行催化：</strong>${aiRes.catalysts.join('；')}</div>` : ''}
                ${aiRes.risks?.length ? `<div><strong class="text-rose">▼ 核心風險：</strong>${aiRes.risks.join('；')}</div>` : ''}
              </div>
            ` : ''}
          </div>
        `) : `<div class="text-muted" style="font-size:11px; margin-top:4px;">可免費一鍵複製 Prompt 貼至 Google AI Pro，或於 GAS 設定 GEMINI_API_KEY 啟用一鍵自動校準。</div>`}
      </div>
    `;
  }

  _renderUsFairValueBlock(stock) {
    const ov = this.usFvOverrides[stock.code] || {};
    const fv = estimateMorningstarFairValue(stock, ov);
    const a = fv.assumptions || {};
    const hasCustom = Object.keys(ov).length > 0;
    const starPillCls = fv.starMeta?.tone === 'emerald' ? 'pill-emerald'
      : fv.starMeta?.tone === 'rose' ? 'pill-rose'
        : fv.starMeta?.tone === 'amber' ? 'pill-amber'
          : fv.starMeta?.tone === 'blue' ? 'pill-blue' : '';
    const dims = stock.sop?.dimensions || {};

    const mosText = fv.applicable && isFiniteNum(fv.marginOfSafetyPct)
      ? (fv.marginOfSafetyPct >= 0
        ? `折價 ${fv.marginOfSafetyPct.toFixed(1)}%（安全邊際佳）`
        : `溢價 ${Math.abs(fv.marginOfSafetyPct).toFixed(1)}%（高於公允價）`)
      : '不適用 DCF';

    return `
      <div style="display:flex; flex-direction:column; gap:12px; padding-top:8px;">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:8px;">
          <div style="padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11px;">類晨星公允價 (Fair Value)</div>
            <div class="font-mono" style="font-size:20px; font-weight:800; color:var(--accent-blue); margin-top:2px;">
              ${fv.applicable ? `$${fmtFixed(fv.fairValue, 2)}` : '不適用 DCF'}
            </div>
            <div class="text-muted" style="font-size:11px;">現價 $${fmtFixed(stock.price, 2)}${fmtPriceDate(stock) ? ` (${fmtPriceDate(stock)})` : ''} ${fv.applicable ? `· P/FV ${fmtFixed(fv.priceToFairValue, 2)}x` : ''}</div>
          </div>
          <div style="padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11px;">安全邊際 / 評級</div>
            <div style="margin-top:4px;">
              ${fv.applicable
                ? `<span class="pill ${starPillCls}" style="font-size:12px; font-weight:700;">${fv.starMeta.label} ${fv.starMeta.short}</span>`
                : `<span class="pill">PE/PEG 替代估值</span>`}
            </div>
            <div class="text-muted" style="font-size:11px; margin-top:4px;">${mosText}</div>
          </div>
          <div style="padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11px;">護城河推估 (Economic Moat)</div>
            <div style="font-size:14px; font-weight:700; margin-top:4px;">${fv.moat?.label || '—'}</div>
            <div class="text-muted" style="font-size:11px;">衰退期 ${a.fadeYears ?? '—'} 年 · WACC ${fmtFixed(a.discountRatePct, 1, '%')}</div>
          </div>
          <div style="padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11px;">SOP 100分拆解</div>
            <div class="font-mono" style="font-size:16px; font-weight:800; margin-top:2px;">${fmtFixed(stock.sop?.totalScore, 1)} / 100</div>
            <div class="text-muted" style="font-size:10.5px;">體質 ${dims.fundamental ?? 0}/35 · 公允 ${dims.fairValue ?? 0}/25 · 趨勢 ${dims.trendRs ?? 0}/25 · 防呆 ${dims.valuationGuard ?? 0}/15</div>
          </div>
        </div>

        <div style="padding:9px 12px; border-radius:8px; background:var(--bg-subtle); font-size:12px; line-height:1.5;">
          <strong>模型說明（${fv.modelLabel || fv.method}）：</strong>${fv.reason}
          ${a.growthCapped ? '<span class="pill pill-amber" style="margin-left:6px; font-size:10.5px;">已套用 25% 成長率保守封頂</span>' : ''}
          ${a.normalizedFcfUsed ? '<span class="pill pill-blue" style="margin-left:6px; font-size:10.5px;">已平滑單年資本支出</span>' : ''}
          ${ov.aiRemark ? `<div style="margin-top:6px; padding:5px 8px; border-radius:6px; background:rgba(59,130,246,0.12); color:var(--accent-blue); font-size:11.5px;"><strong>📝 AI 公允價備註：</strong>${escAttr(ov.aiRemark)}</div>` : ''}
          ${fv.applicable && fv.pvBreakdown ? `<div class="text-muted" style="font-size:11px; margin-top:4px;">現值結構：第一階段(5年) ${fv.pvBreakdown.stage1Pct}% · 第二階段(衰退期) ${fv.pvBreakdown.stage2Pct}% · 第三階段(永續終值) ${fv.pvBreakdown.terminalPct}% · 每股 FCF $${fmtFixed(fv.fcfPerShare, 2)}</div>` : ''}
        </div>

        ${fv.applicable ? `
          <details style="padding:10px 12px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-elevated, rgba(255,255,255,0.02));">
            <summary style="cursor:pointer; font-size:12px; font-weight:700; display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <span>⚙️ 進階手動微調（推薦在「🤖 AI 估值校準」貼上 JSON 自動填參）</span>
              <span class="pill ${hasCustom ? 'pill-emerald' : ''}" style="font-size:11px;">${hasCustom ? '已套用自訂/AI 參數' : '目前為自動推估'}</span>
            </summary>
            <div style="margin-top:10px;">
              <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:10px;">
                <button type="button" class="btn btn-primary btn-sm" id="btn-us-fv-save" data-us-fv-code="${stock.code}">💾 儲存手動微調</button>
                ${hasCustom ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-us-fv-reset" data-us-fv-code="${stock.code}">↺ 恢復自動推估</button>` : ''}
              </div>
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(165px, 1fr)); gap:10px; font-size:12px;">
                <label style="display:flex; flex-direction:column; gap:4px;">
                  <span>護城河等級（決定衰退期）</span>
                  <select class="form-select" id="us-fv-moat" data-us-fv-code="${stock.code}">
                    ${Object.values(MOAT_META).map((m) => `<option value="${m.key}" ${a.moat === m.key ? 'selected' : ''}>${m.label} (${m.fadeYears}年)</option>`).join('')}
                  </select>
                </label>
                <label style="display:flex; flex-direction:column; gap:4px;">
                  <span>前 5 年 FCF 年成長率 (%)</span>
                  <input type="number" class="form-input font-mono" id="us-fv-growth" data-us-fv-code="${stock.code}" inputmode="decimal" min="-10" max="35" step="0.1" value="${a.growthRatePct ?? 10}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:4px;">
                  <span>折現率 WACC (%)</span>
                  <input type="number" class="form-input font-mono" id="us-fv-wacc" data-us-fv-code="${stock.code}" inputmode="decimal" min="5.5" max="16.0" step="0.1" value="${a.discountRatePct ?? 9.5}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:4px; grid-column:1 / -1;">
                  <span>📝 AI 公允價備註 (Remark，純參考不影響公式)</span>
                  <input type="text" class="form-input" id="us-fv-remark" data-us-fv-code="${stock.code}" placeholder="例如：AI估 $260-$300 · 本業$80+題材$310" value="${escAttr(ov.aiRemark || '')}" />
                </label>
              </div>
            </div>
          </details>
        ` : `
          <div style="padding:10px 12px; border-radius:8px; border:1px dashed var(--border-color); font-size:12px;">
            此標的因產業特性或缺少前瞻數據而不適用公允價模型；系統已自動改用 <strong>Fwd PE (${fmtFixed(stock.forwardPe, 1)}) / PEG (${fmtFixed(stock.pegRatio, 2)})</strong> 給予估值分（${dims.fairValue ?? 0}/25）。
          </div>
        `}
      </div>
    `;
  }

  _renderDualEngineFilterBar(market, summary, activeFilter) {
    const mkt = market === 'US' ? 'US' : 'TW';
    const mkBtn = (key, label, count) => `
      <button type="button" class="btn btn-sm ${activeFilter === key ? 'btn-primary' : 'btn-ghost'}" data-de-market="${mkt}" data-de-filter="${key}" style="font-size:12px;">
        ${label} <span class="font-mono" style="opacity:0.85;">(${count})</span>
      </button>`;
    return `
      <div class="card" style="margin-bottom:14px; padding:10px 14px; border-left:3px solid var(--accent-blue);">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <strong style="font-size:12.5px;">⚡ 雙引擎策略分流（與 SOP 平行共存）：</strong>
            ${mkBtn('ALL', '全部', summary.total)}
            ${mkBtn('ENGINE_A', '🛡️ 引擎 A 左側', summary.ENGINE_A)}
            ${mkBtn('ENGINE_B', '🚀 引擎 B 右側', summary.ENGINE_B)}
            ${mkBtn('WATCH_A', '🟡 準左側', summary.WATCH_A)}
            ${mkBtn('WATCH_B', '🟠 準右側', summary.WATCH_B)}
          </div>
          <span class="text-muted" style="font-size:11.5px;">嚴格區分左側價值錯殺（分批＋基本面停損）與右側動能突破（硬停損＋移動停利）</span>
        </div>
      </div>
    `;
  }

  _renderDualEngineDetailTab(stock, market) {
    const mkt = market === 'US' ? 'US' : 'TW';
    const de = evaluateDualEngine(stock, { market: mkt });
    const meta = de.meta;
    const tonePill = (t) => (t === 'emerald' ? 'pill-emerald' : t === 'blue' ? 'pill-blue' : t === 'amber' ? 'pill-amber' : t === 'rose' ? 'pill-rose' : '');
    const statusPill = (st, lbl) => {
      const cls = st === 'pass' ? 'pill-emerald' : st === 'near' ? 'pill-amber' : st === 'fail' ? 'pill-rose' : st === 'info' ? 'pill-blue' : '';
      return `<span class="pill ${cls}" style="font-size:11px; white-space:nowrap;">${lbl}</span>`;
    };
    const renderTable = (title, sub, engineObj) => `
      <div style="padding:10px 12px; border-radius:10px; border:1px solid var(--border-color); background:var(--bg-subtle); margin-bottom:10px;">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px; margin-bottom:8px;">
          <div>
            <strong style="font-size:13px;">${title}</strong>
            <span class="text-muted" style="font-size:11.5px; margin-left:6px;">${sub}</span>
          </div>
          <span class="pill ${engineObj.passed ? 'pill-emerald' : engineObj.watch ? 'pill-amber' : ''}" style="font-size:11px;">
            核心條件 ${engineObj.passCount}/${engineObj.totalCoreLayers}
          </span>
        </div>
        <div class="table-wrap">
          <table class="data-table" style="font-size:12px;">
            <thead>
              <tr>
                <th style="width:170px;">檢核層級</th>
                <th style="width:110px;">判定</th>
                <th>關鍵量化數據與執行基準</th>
              </tr>
            </thead>
            <tbody>
              ${engineObj.checks.map((c) => `
                <tr>
                  <td style="font-weight:600;">${c.layer}</td>
                  <td>${statusPill(c.status, c.label)}</td>
                  <td style="line-height:1.45;">${c.detail}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;

    return `
      <div style="display:flex; flex-direction:column; gap:10px;">
        <div style="padding:12px 14px; border-radius:10px; border:1px solid var(--border-color); background:var(--bg-subtle);">
          <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
              <span class="pill ${tonePill(meta.tone)}" style="font-size:13px; font-weight:700;">${meta.badge}</span>
              <span class="pill" style="font-size:11.5px;">部位屬性：<strong>${meta.positionRole}</strong></span>
              ${de.cyclicalTrapWarning ? `<span class="pill pill-rose" style="font-size:11.5px;">⚠️ 景氣循環低 PE 陷阱預警</span>` : ''}
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-copy-de-prompt="${escAttr(stock.code)}" data-copy-de-market="${mkt}">
              🤖 複製 AI 雙引擎複核 Prompt
            </button>
          </div>
          <div style="font-size:12.5px; line-height:1.55; margin-bottom:6px;">${meta.desc}</div>
          <div style="font-size:12px; padding:7px 10px; border-radius:8px; background:rgba(244,63,94,0.08); border:1px solid rgba(244,63,94,0.28); line-height:1.5;">
            <strong>🚫 紀律禁忌：</strong>${meta.taboo}
          </div>
        </div>

        ${renderTable('🛡️ 引擎 A：違反人性選股（逆勢／左側價值錯殺）', '防禦底倉／估值修復', de.engineA)}
        ${renderTable('🚀 引擎 B：順勢交易選股（右側／動能突破）', '動能進攻倉', de.engineB)}
      </div>
    `;
  }

  _renderUsHealthDetailCard(stock, navCodes = []) {
    if (!stock) return '';
    const fh = stock.finHealth || {};
    const hm = stock.sop.healthMeta || HEALTH_META.GRAY;
    const toneCls = hm.tone === 'emerald' ? 'pill-emerald' : hm.tone === 'rose' ? 'pill-rose' : hm.tone === 'amber' ? 'pill-amber' : '';
    const history = Array.isArray(fh.yearlyHistory) ? fh.yearlyHistory : [];

    const idx = navCodes.indexOf(stock.code);
    const hasNav = idx >= 0 && navCodes.length > 1;
    const prevCode = hasNav && idx > 0 ? navCodes[idx - 1] : null;
    const nextCode = hasNav && idx < navCodes.length - 1 ? navCodes[idx + 1] : null;
    const prov = UsGoodStockCore.getDataProvenance(stock);
    const provPill = prov?.tone === 'emerald' ? 'pill-emerald' : prov?.tone === 'rose' ? 'pill-rose' : 'pill-amber';
    const fetchedTimeStr = prov?.fetchedAt ? (() => {
      try {
        const d = new Date(prov.fetchedAt);
        return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      } catch (_) { return ''; }
    })() : '';

    return `
      <div id="us-health-modal-backdrop" style="position:fixed; inset:0; z-index:9999; background:rgba(2,6,23,0.78); display:flex; align-items:flex-start; justify-content:center; padding:calc(64px + env(safe-area-inset-top, 0px)) 12px calc(18px + env(safe-area-inset-bottom, 0px)) 12px;">
        <div class="card" id="us-health-modal-dialog" role="dialog" aria-modal="true" aria-label="${stock.code} 五維體質分析" style="width:100%; max-width:780px; max-height:calc(100dvh - 88px - env(safe-area-inset-top, 0px)); display:flex; flex-direction:column; overflow:hidden; margin:0; padding:0; background:var(--bg-card, #161f33); border:1px solid var(--accent-blue); box-shadow:0 20px 50px rgba(0,0,0,0.55);">
          <div class="card-header" style="flex-shrink:0; flex-wrap:wrap; gap:8px; margin:0; padding:12px 14px; background:var(--bg-card, #161f33); border-bottom:1px solid var(--border-color);">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="font-mono" style="font-size:18px; font-weight:800; color:var(--accent-blue);">${stock.code}</span>
              <span style="font-weight:700;">${stock.name}</span>
              <span class="pill ${toneCls}">${hm.label}</span>
              <span class="pill">五維均分 ${fmtFixed(stock.sop.avgScore, 2)} / 5.0</span>
              ${stock.fairValueModel?.applicable
                ? `<span class="pill ${stock.fairValueModel.starMeta?.tone === 'emerald' ? 'pill-emerald' : stock.fairValueModel.starMeta?.tone === 'rose' ? 'pill-rose' : stock.fairValueModel.starMeta?.tone === 'amber' ? 'pill-amber' : 'pill-blue'}">${stock.fairValueModel.stars}★ 公允 $${fmtFixed(stock.fairValueModel.fairValue, 0)}</span>`
                : `<span class="pill">PE 替代估值</span>`}
              ${this._renderDeltaBadge(stock.sop.deltaYoY, '年 ')}
            </div>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              ${hasNav ? `
                <button type="button" class="btn btn-ghost btn-sm" data-us-inspect-nav="${prevCode || ''}" ${prevCode ? '' : 'disabled'}>◀ 上一檔</button>
                <span class="font-mono text-muted" style="font-size:11.5px;">${idx + 1} / ${navCodes.length}</span>
                <button type="button" class="btn btn-ghost btn-sm" data-us-inspect-nav="${nextCode || ''}" ${nextCode ? '' : 'disabled'}>下一檔 ▶</button>
              ` : ''}
              <a href="https://finance.yahoo.com/quote/${encodeURIComponent(stock.code)}" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">Yahoo</a>
              <button type="button" class="btn btn-primary btn-sm" id="btn-us-close-inspect">✕ 關閉</button>
            </div>
          </div>

          <div style="flex:1; overflow-y:auto; padding:12px 14px 16px;">
          <div class="sub-tabs" style="margin:0 0 10px 0;">
            <button type="button" class="sub-tab ${this.usDetailTab === 'ai_cal' ? 'active' : ''}" data-us-detail-tab="ai_cal">🤖 AI 估值校準</button>
            <button type="button" class="sub-tab ${this.usDetailTab === 'dual_engine' ? 'active' : ''}" data-us-detail-tab="dual_engine">⚡ 雙引擎分流</button>
            <button type="button" class="sub-tab ${this.usDetailTab === 'health' ? 'active' : ''}" data-us-detail-tab="health">📊 五維體質</button>
            <button type="button" class="sub-tab ${this.usDetailTab === 'fairvalue' ? 'active' : ''}" data-us-detail-tab="fairvalue">💎 公允價模型</button>
            <button type="button" class="sub-tab ${this.usDetailTab === 'timemachine' ? 'active' : ''}" data-us-detail-tab="timemachine">⏳ 時光機驗證</button>
          </div>
          ${prov ? `
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; margin-bottom:10px; padding:7px 10px; border-radius:8px; background:var(--bg-subtle); font-size:11.5px;">
              <span class="pill ${provPill}" style="font-size:11px;">${prov.qualityLabel}</span>
              <span class="text-muted">來源：<strong>${prov.sourceLabel}</strong></span>
              <span class="text-muted">· 收盤基準日：<strong class="font-mono">${prov.asOfDate}</strong></span>
              ${fetchedTimeStr ? `<span class="text-muted">· 更新時間：<strong class="font-mono">${fetchedTimeStr}</strong></span>` : ''}
            </div>
          ` : ''}

          ${this.usDetailTab === 'ai_cal'
            ? this._renderStockAiCalibrationTab(stock, 'US')
            : this.usDetailTab === 'dual_engine'
              ? this._renderDualEngineDetailTab(stock, 'US')
              : this.usDetailTab === 'timemachine'
                ? this._renderTimeMachineBlock(stock, 'US', { embedded: true })
                : this.usDetailTab === 'fairvalue'
                  ? `${this._renderUsFairValueBlock(stock)}${this._renderCompactPriceTrendCard(stock, 'US')}`
                  : `
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(250px, 1fr)); gap:14px; align-items:center; padding-top:12px;">
            <div style="display:flex; flex-direction:column; align-items:center;">
              ${this._renderUsRadarSvg(fh.dims, fh.prevDims)}
              <div class="text-muted" style="font-size:11px; margin-top:2px;">
                藍實線：最新年度 (${fh.latestFy || '—'}) ｜ 灰虛線：前一年 ｜ 缺值畫成缺角不補 0
              </div>
            </div>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:12.5px;">
              <div style="padding:8px 10px; border-radius:8px; background:var(--bg-subtle);">
                <div style="font-weight:700; margin-bottom:3px;">體質變化與股數對照</div>
                <div>${fh.changeSummary || '—'}</div>
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:6px; font-size:11.5px;">
                <span class="pill">現價 $${fmtFixed(stock.price, 2)}${fmtPriceDate(stock) ? ` (${fmtPriceDate(stock)})` : ''}</span>
                <span class="pill">RS ${stock.rsRating ?? '—'}</span>
                <span class="pill">50MA 乖離 ${fmtSignedPct(stock.distMa50Pct, 1)}</span>
                <span class="pill">Fwd PE ${fmtFixed(stock.forwardPe, 1)}</span>
              </div>
              ${history.length ? `
                <div class="table-wrap">
                  <table class="data-table" style="font-size:11.5px;">
                    <thead>
                      <tr>
                        <th>年度</th>
                        <th>健康色</th>
                        <th style="text-align:right;">均分</th>
                        <th style="text-align:right;">獲利</th>
                        <th style="text-align:right;">成長</th>
                        <th style="text-align:right;">股息</th>
                        <th style="text-align:right;">穩健</th>
                        <th style="text-align:right;">資本</th>
                        <th style="text-align:right;">總營收YoY</th>
                        <th style="text-align:right;">股數YoY</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${history.map((yr) => {
                        const yh = HEALTH_META[yr.healthColor] || HEALTH_META.GRAY;
                        return `
                          <tr>
                            <td class="font-mono" style="font-weight:700;">FY${yr.fy}</td>
                            <td>${yh.label}</td>
                            <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(yr.avgScore, 2)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtFixed(yr.dims?.profitability, 1)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtFixed(yr.dims?.growth, 1)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtFixed(yr.dims?.dividend, 1)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtFixed(yr.dims?.stability, 1)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtFixed(yr.dims?.capitalAlloc, 1)}</td>
                            <td class="font-mono ${pctToneClass(yr.revYoYPct)}" style="text-align:right;">${fmtSignedPct(yr.revYoYPct, 1)}</td>
                            <td class="font-mono" style="text-align:right;">${fmtSignedPct(yr.sharesYoYPct, 1)}</td>
                          </tr>
                        `;
                      }).join('')}
                    </tbody>
                  </table>
                </div>
              ` : `<div class="text-muted" style="font-size:12px;">目前索引為舊版單季格式，請觸發「⚡ 觸發美股更新」以寫入近 4 年完整年報歷史。</div>`}
            </div>
          </div>
          `}
          </div>
        </div>
      </div>
    `;
  }

  _renderUsSopScreener() {
    const res = UsGoodStockCore.runUsSop({
      style: this.usSopStyle,
      sector: this.usSopSector,
      healthFilter: this.usSopHealthFilter,
      onlyImproving: this.usSopOnlyImproving,
      onlyUndervalued: this.usSopOnlyUndervalued,
      excludeRed: this.usSopExcludeRed,
      strictTrend: this.usSopStrictTrend,
      fairValueOverridesMap: this.usFvOverrides
    });
    const meta = res.meta;
    const regime = res.marketRegime;
    const sectors = UsGoodStockCore.getSectors();

    const headerBar = `
      <div class="card" style="margin-bottom:12px; padding:10px 14px;">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; font-size:12.5px;">
            <span class="pill pill-blue">🇺🇸 美股獨立資料池</span>
            <span class="text-muted">來源：${meta.universeSource}</span>
            <span class="text-muted">·</span>
            <span class="text-muted">基準日：<strong class="font-mono">${meta.asOfDate || '尚未載入'}</strong></span>
            <span class="text-muted">·</span>
            <span class="text-muted">RS 基準：<strong class="font-mono">${meta.benchmark || 'SPY'}</strong></span>
            ${meta.loaded ? `<span class="pill pill-emerald">共 ${meta.count} 檔</span>` : ''}
            ${meta.loaded && !meta.hasAnnualHealth ? `<span class="pill pill-amber">尚待更新 4 年年報歷史（請點右側觸發更新）</span>` : ''}
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <input type="search" class="form-control font-mono" id="us-sop-ticker-search" value="${this.usSopSearchQuery || ''}" placeholder="查任意美股 (如 AMAT, RKLB)" style="width:175px; padding:4px 9px; font-size:12.5px;" />
            <button type="button" class="btn btn-primary btn-sm" id="btn-us-ticker-search" ${this.isFetchingUsLive ? 'disabled' : ''}>
              ${this.isFetchingUsLive ? '⏳ 抓取中...' : '🔍 查體質'}
            </button>
            <a class="btn btn-ghost btn-sm" href="https://github.com/chenhsuanfu/NIC_Toolkit/actions/workflows/update-us-goodstock.yml" target="_blank" rel="noopener">
              ⚡ 觸發美股更新
            </a>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-us-reload-index">
              🔄 重載美股索引
            </button>
          </div>
        </div>
      </div>
    `;

    if (!res.loaded) {
      return `
        ${headerBar}
        <div class="card" style="text-align:center; padding:32px 20px;">
          <div style="font-size:18px; font-weight:700; margin-bottom:8px;">尚未載入美股獨立索引檔 (us-universe-index.json)</div>
          <div class="text-muted" style="font-size:13px; max-width:560px; margin:0 auto 16px; line-height:1.6;">
            為維持台美股資料隔離且不混入寫死假資料，請先點擊上方「⚡ 觸發美股更新」執行 GitHub Actions，或於本機終端機執行：
            <div style="margin-top:8px;"><code>python tools/goodstock/fetch_us_stocks.py --headless</code></div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-us-reload-index-empty">🔄 重新檢查美股索引</button>
        </div>
      `;
    }

    const toneToPill = (tone) => (
      tone === 'emerald' ? 'pill-emerald'
        : tone === 'rose' ? 'pill-rose'
          : tone === 'amber' ? 'pill-amber'
            : tone === 'blue' ? 'pill-blue'
              : ''
    );

    const regimeColor = regime?.status === 'BULL'
      ? 'var(--accent-emerald)'
      : regime?.status === 'BEAR'
        ? 'var(--accent-rose)'
        : 'var(--accent-amber)';

    const sortedAllItems = this._sortUsSopItems(res.items).map((s) => ({
      ...s,
      dualEngine: s.dualEngine || evaluateDualEngine(s, { market: 'US' })
    }));
    const usDeSummary = summarizeDualEngineUniverse(sortedAllItems, { market: 'US' });
    const sortedItems = this.usDualEngineFilter === 'ALL'
      ? sortedAllItems
      : sortedAllItems.filter((s) => s.dualEngine?.verdict === this.usDualEngineFilter);
    const limit = this.pageLimit.us_sop || 50;
    const visibleItems = sortedItems.slice(0, limit);

    const focusAll = res.focusItems || [];
    const focusVisible = this.usSopExpandFocus ? focusAll : focusAll.slice(0, 6);

    const inspectedStock = this.usSopInspectCode
      ? (focusAll.find((s) => s.code === this.usSopInspectCode) ||
        sortedItems.find((s) => s.code === this.usSopInspectCode) ||
        UsGoodStockCore.getEvaluatedStockByCode(this.usSopInspectCode, this.usSopStyle, this.usFvOverrides[this.usSopInspectCode]) ||
        null)
      : null;

    const styleBtn = (st) => `
      <button type="button" class="btn ${this.usSopStyle === st.key ? 'btn-primary' : 'btn-ghost'}" data-us-style="${st.key}" style="text-align:left; padding:8px 12px; display:flex; flex-direction:column; gap:2px;">
        <span style="font-weight:700; font-size:13px;">${st.label}</span>
        <span style="font-size:11px; opacity:0.8;">${st.desc}</span>
      </button>
    `;

    return `
      ${headerBar}

      ${this._renderAiSopCalibrationBlock('US')}

      <!-- Step 0: US Market Regime Dashboard -->
      <div class="grid-kpi" style="margin-bottom:14px;">
        <div class="card" style="border-left:3px solid ${regimeColor};">
          <div class="kpi-label"><span>Step 0 · 美股大環境確認</span></div>
          <div class="kpi-value" style="font-size:17px; color:${regimeColor};">${regime?.label || '—'}</div>
          <div class="kpi-sub">${regime?.advice || '尚無大盤指標資料'}</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>SPY (S&amp;P 500)</span></div>
          <div class="kpi-value font-mono">$${fmtFixed(regime?.spy?.price, 2)}</div>
          <div class="kpi-sub">
            50MA ${regime?.spy?.aboveMa50 ? '<span class="text-emerald">站上</span>' : '<span class="text-rose">跌破</span>'}
            · 200MA ${regime?.spy?.aboveMa200 ? '<span class="text-emerald">站上</span>' : '<span class="text-rose">跌破</span>'}
            (${fmtSignedPct(regime?.spy?.distMa50Pct, 1)})
          </div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>QQQ (Nasdaq 100)</span></div>
          <div class="kpi-value font-mono">$${fmtFixed(regime?.qqq?.price, 2)}</div>
          <div class="kpi-sub">
            50MA ${regime?.qqq?.aboveMa50 ? '<span class="text-emerald">站上</span>' : '<span class="text-rose">跌破</span>'}
            · 200MA ${regime?.qqq?.aboveMa200 ? '<span class="text-emerald">站上</span>' : '<span class="text-rose">跌破</span>'}
            (${fmtSignedPct(regime?.qqq?.distMa50Pct, 1)})
          </div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>VIX 恐慌 / US10Y 殖利率</span></div>
          <div class="kpi-value font-mono">${fmtFixed(regime?.vix?.price, 1)} <span style="font-size:13px; font-weight:500;">/ ${fmtFixed(regime?.us10y?.yieldPct, 2, '%')}</span></div>
          <div class="kpi-sub">VIX &lt;20 溫和 · 20-28 警戒 · &gt;28 高恐慌</div>
        </div>
      </div>

      <!-- Step 1-4 Funnel & Style Controls -->
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px;">
          <div style="display:flex; flex-wrap:wrap; gap:8px;">
            ${Object.values(US_SOP_STYLES).map(styleBtn).join('')}
          </div>
        </div>

        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:10px;">
          <select class="form-select" id="us-sop-sector" style="min-width:140px;">
            <option value="ALL">全部產業 (${res.funnel.total})</option>
            ${sectors.map((sec) => `<option value="${sec}" ${this.usSopSector === sec ? 'selected' : ''}>${sec}</option>`).join('')}
          </select>
          <select class="form-select" id="us-sop-health" style="min-width:120px;">
            <option value="ALL" ${this.usSopHealthFilter === 'ALL' ? 'selected' : ''}>全部健康色</option>
            <option value="GREEN" ${this.usSopHealthFilter === 'GREEN' ? 'selected' : ''}>🟢 只看青燈</option>
            <option value="YELLOW" ${this.usSopHealthFilter === 'YELLOW' ? 'selected' : ''}>🟡 只看黃燈</option>
          </select>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer; padding:5px 9px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
            <input type="checkbox" id="us-sop-only-improving" ${this.usSopOnlyImproving ? 'checked' : ''} />
            <span>只看體質轉強 (▲YoY)</span>
          </label>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer; padding:5px 9px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
            <input type="checkbox" id="us-sop-only-undervalued" ${this.usSopOnlyUndervalued ? 'checked' : ''} />
            <span>💎 只看低估 (4~5★)</span>
          </label>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer; padding:5px 9px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
            <input type="checkbox" id="us-sop-exclude-red" ${this.usSopExcludeRed ? 'checked' : ''} />
            <span>Step 1 排除 🔴 紅燈</span>
          </label>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer; padding:5px 9px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
            <input type="checkbox" id="us-sop-strict-trend" ${this.usSopStrictTrend ? 'checked' : ''} />
            <span>Step 3 嚴格趨勢+RS</span>
          </label>
        </div>

        <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:12px; padding:8px 10px; border-radius:8px; background:var(--bg-elevated, rgba(255,255,255,0.03));">
          <span><strong>五步漏斗：</strong></span>
          <span class="pill">母體 ${res.funnel.total}</span>
          <span class="text-muted">→</span>
          <span class="pill">Step 1 健康色排雷 ${res.funnel.step1Safe}</span>
          <span class="text-muted">→</span>
          <span class="pill">Step 2 五維體質 ${res.funnel.step2Fundamental}</span>
          <span class="text-muted">→</span>
          <span class="pill pill-blue">Step 3 趨勢+RS ${res.funnel.step3TrendRs}</span>
          <span class="text-muted">→</span>
          <span class="pill pill-emerald">🏆 今日可行動焦點 ${res.funnel.focusCount} 檔</span>
        </div>
      </div>

      ${inspectedStock ? this._renderUsHealthDetailCard(inspectedStock, sortedItems.map((s) => s.code)) : ''}

      <!-- Unlimited Actionable Focus Cards -->
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">🏆 今日優先行動焦點（共 ${focusAll.length} 檔，無上限）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">
              自動剔除 🔴 紅燈地雷、「1★ 嚴重高估 (&gt;+35%)」、「50MA 乖離過熱 (&gt;+15%)」與「7 天內即將財報」標的；點「體質」可展開五維雷達與類晨星公允價試算。
            </div>
          </div>
          ${focusAll.length > 6 ? `
            <button type="button" class="btn btn-ghost btn-sm" id="btn-us-toggle-focus">
              ${this.usSopExpandFocus ? '收合為前 6 檔' : `展開全部符合焦點 (共 ${focusAll.length} 檔)`}
            </button>
          ` : ''}
        </div>

        ${regime?.status === 'BEAR' ? `
          <div style="margin-bottom:10px; padding:8px 12px; border-radius:8px; border:1px solid var(--accent-rose); background:rgba(244,63,94,0.08); font-size:12.5px;">
            🔴 <strong>大盤逆風提醒：</strong>目前 Step 0 判定為逆風保守，以下焦點標的建議列入觀察清單，暫緩追高並嚴控部位。
          </div>
        ` : ''}

        ${focusVisible.length === 0 ? `
          <div class="text-muted" style="text-align:center; padding:18px; font-size:13px;">
            目前風格與篩選條件下暫無同時通過排雷、趨勢與乖離防呆的焦點標的，可切換風格或檢視下方完整候選表。
          </div>
        ` : `
          <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(265px, 1fr)); gap:10px;">
            ${focusVisible.map((s) => `
              <div style="padding:12px; border-radius:10px; border:1px solid ${this.usSopInspectCode === s.code ? 'var(--accent-blue)' : 'var(--border-color)'}; background:var(--bg-subtle); display:flex; flex-direction:column; gap:6px;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:6px;">
                  <div>
                    <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                      <button type="button" data-us-inspect="${s.code}" class="font-mono" style="background:none; border:none; padding:0; cursor:pointer; font-weight:800; font-size:15px; color:var(--accent-blue);">
                        ${s.code}
                      </button>
                      <span class="pill ${toneToPill(s.sop.healthMeta.tone)}" style="font-size:10px;">${s.sop.healthMeta.label}</span>
                      <span class="pill ${toneToPill(s.sop.actionTag.tone)}" style="font-size:10px;">${s.sop.actionTag.label}</span>
                    </div>
                    <div class="text-muted" style="font-size:11.5px; margin-top:2px;">${s.name} · ${s.sector}</div>
                  </div>
                  <div class="font-mono" style="text-align:right;">
                    <div style="font-size:16px; font-weight:800;" class="${s.sop.totalScore >= 75 ? 'text-emerald' : ''}">${fmtFixed(s.sop.totalScore, 1)}</div>
                    <div class="text-muted" style="font-size:10px;">體質 ${fmtFixed(s.sop.avgScore, 1)}/5</div>
                  </div>
                </div>
                <div style="font-size:12px; line-height:1.45;">${s.sop.summaryReason}</div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-top:auto; padding-top:4px; border-top:1px dashed var(--border-color); font-size:11.5px; gap:4px;">
                  <span class="font-mono"><strong>$${fmtFixed(s.price, 2)}</strong> · RS ${s.rsRating ?? '—'}</span>
                  <div style="display:flex; gap:4px;">
                    <button type="button" class="btn btn-ghost btn-sm" data-us-inspect="${s.code}" style="padding:2px 7px; font-size:11px;">📊 體質</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-us-watch="${s.code}" data-us-price="${s.price || 0}" style="padding:2px 7px; font-size:11px;">＋觀察</button>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        `}
      </div>

      <!-- Dual-Engine Filter Bar (Parallel with US SOP) -->
      ${this._renderDualEngineFilterBar('US', usDeSummary, this.usDualEngineFilter)}

      <!-- Full Candidate Table -->
      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div class="card-title">Step 4 · 美股 SOP 完整候選清單（共 ${sortedItems.length} 檔合格）</div>
          <div class="text-muted" style="font-size:12px;">
            點擊代號或「體質」展開五維雷達圖（實線今年 vs. 虛線去年）與近 4 年變化表
          </div>
        </div>

        <div class="table-wrap desktop-table-only">
          <table class="data-table">
            <thead>
              <tr>
                ${this._usSortTh('code', '代號 / 公司', 'asc', 'left')}
                <th>健康色 / 行動</th>
                ${this._usSortTh('finAvgScore', '五維體質 (年變化)', 'desc', 'right')}
                ${this._usSortTh('totalScore', '綜合分', 'desc', 'right')}
                ${this._usSortTh('marginOfSafetyPct', '類晨星公允價 (安全邊際)', 'desc', 'right')}
                ${this._usSortTh('price', '股價', 'desc', 'right')}
                ${this._usSortTh('rsRating', 'RS', 'desc', 'right')}
                ${this._usSortTh('distMa50Pct', '50MA 乖離', 'asc', 'right')}
                ${this._usSortTh('revenueGrowthPct', '營收 YoY', 'desc', 'right')}
                ${this._usSortTh('ruleOf40', 'Rule 40', 'desc', 'right')}
                ${this._usSortTh('forwardPe', 'Fwd PE / PEG', 'asc', 'right')}
                <th>下次財報</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${visibleItems.map((s) => `
                <tr>
                  <td>
                    <button type="button" data-us-inspect="${s.code}" class="font-mono" style="background:none; border:none; padding:0; cursor:pointer; font-weight:700; color:var(--accent-blue); text-align:left;">
                      ${s.code}
                    </button>
                    <div class="text-muted" style="font-size:11px;">${s.name} · ${s.sector}</div>
                  </td>
                  <td>
                    <div style="display:flex; flex-direction:column; gap:3px; align-items:flex-start;">
                      <span class="pill ${toneToPill(s.sop.healthMeta.tone)}" style="font-size:10.5px;" title="${s.sop.healthMeta.desc}">${s.sop.healthMeta.label}</span>
                      <span class="pill ${toneToPill(s.sop.actionTag.tone)}" style="font-size:10.5px; white-space:nowrap;" title="${s.sop.actionTag.summary}">${s.sop.actionTag.label}</span>
                    </div>
                  </td>
                  <td class="font-mono" style="text-align:right;">
                    <div style="font-weight:700;">${fmtFixed(s.sop.avgScore, 2)} <span class="text-muted" style="font-size:10px;">/5</span></div>
                    <div style="margin-top:2px;">${this._renderDeltaBadge(s.sop.deltaYoY, '年 ')}</div>
                  </td>
                  <td class="font-mono" style="text-align:right; font-weight:800;">
                    <span class="${s.sop.totalScore >= 75 ? 'text-emerald' : ''}">${fmtFixed(s.sop.totalScore, 1)}</span>
                  </td>
                  <td class="font-mono" style="text-align:right; white-space:nowrap;">
                    ${s.fairValueModel?.applicable ? `
                      <div style="font-weight:700;">$${fmtFixed(s.fairValueModel.fairValue, 1)} <span class="pill ${toneToPill(s.fairValueModel.starMeta?.tone)}" style="font-size:9.5px; padding:1px 5px;">${s.fairValueModel.stars}★</span>${this.usFvOverrides[s.code] ? ' <span class="pill pill-blue" style="font-size:9px; padding:1px 4px;">自訂</span>' : ''}</div>
                      <div class="${s.fairValueModel.marginOfSafetyPct >= 5 ? 'text-emerald' : s.fairValueModel.marginOfSafetyPct < -15 ? 'text-rose' : 'text-muted'}" style="font-size:10.5px;">
                        ${s.fairValueModel.marginOfSafetyPct >= 0 ? `折價 ${s.fairValueModel.marginOfSafetyPct.toFixed(0)}%` : `溢價 ${Math.abs(s.fairValueModel.marginOfSafetyPct).toFixed(0)}%`}
                      </div>
                    ` : '<span class="text-muted" style="font-size:11px;">不適用 DCF</span>'}
                  </td>
                  <td class="font-mono" style="text-align:right; white-space:nowrap;">
                    <div>$${fmtFixed(s.price, 2)}</div>
                    ${fmtPriceDate(s) ? `<div class="text-muted" style="font-size:10px;">${fmtPriceDate(s)}</div>` : ''}
                  </td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">
                    <span class="${(s.rsRating || 0) >= 80 ? 'text-emerald' : ''}">${s.rsRating ?? '—'}</span>
                  </td>
                  <td class="font-mono" style="text-align:right;">
                    <span class="${s.sop.isOverextended ? 'text-rose' : s.sop.isHealthyZone ? 'text-emerald' : ''}" style="font-weight:700;">
                      ${fmtSignedPct(s.distMa50Pct, 1)}
                    </span>
                  </td>
                  <td class="font-mono ${pctToneClass(s.revenueGrowthPct)}" style="text-align:right;">${fmtSignedPct(s.revenueGrowthPct, 1)}</td>
                  <td class="font-mono ${(s.ruleOf40 || 0) >= 40 ? 'text-emerald' : ''}" style="text-align:right; font-weight:700;">${fmtFixed(s.ruleOf40, 1, '%')}</td>
                  <td class="font-mono" style="text-align:right;">
                    <div>${fmtFixed(s.forwardPe, 1)}</div>
                    <div class="text-muted" style="font-size:10.5px;">PEG ${fmtFixed(s.pegRatio, 2)}</div>
                  </td>
                  <td class="font-mono" style="font-size:11.5px; white-space:nowrap;">
                    ${s.nextEarningsDate
                      ? (s.sop.isEarningsSoon
                        ? `<span class="pill pill-amber">${s.nextEarningsDate}</span>`
                        : s.nextEarningsDate)
                      : '<span class="text-muted">—</span>'}
                  </td>
                  <td>
                    <div style="display:flex; gap:4px;">
                      <button type="button" class="btn btn-ghost btn-sm" data-us-inspect="${s.code}">體質</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-us-watch="${s.code}" data-us-price="${s.price || 0}">＋觀察</button>
                    </div>
                  </td>
                </tr>
              `).join('')}
              ${visibleItems.length === 0 ? `<tr><td colspan="13" class="text-muted" style="text-align:center; padding:22px;">目前條件下無符合資格的美股，建議放寬產業或關閉嚴格篩選</td></tr>` : ''}
            </tbody>
          </table>
        </div>

        <div class="mobile-card-list">
          ${visibleItems.length ? visibleItems.map((s) => `
            <details class="m-stock-card">
              <summary>
                <div class="m-stock-row1">
                  <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                    <span class="font-mono" style="font-weight:700; font-size:14px; color:var(--accent-blue);">${s.code}</span>
                    <span class="pill ${toneToPill(s.sop.healthMeta.tone)}" style="font-size:9.5px;">${s.sop.healthMeta.label}</span>
                    <span class="pill ${toneToPill(s.sop.actionTag.tone)}" style="font-size:9.5px;">${s.sop.actionTag.label}</span>
                  </div>
                  <span class="pill ${s.sop.totalScore >= 75 ? 'pill-emerald' : ''}" style="font-weight:800;">${fmtFixed(s.sop.totalScore, 1)} 分</span>
                </div>
                <div class="m-stock-row2">
                  <span class="font-mono">體質 <b>${fmtFixed(s.sop.avgScore, 1)}</b>/5 · RS <b>${s.rsRating ?? '—'}</b> · 50MA ${fmtSignedPct(s.distMa50Pct, 1)}</span>
                  <span class="font-mono">$${fmtFixed(s.price, 2)}${fmtPriceDate(s) ? ` <span class="text-muted" style="font-size:10px;">(${fmtPriceDate(s).slice(5)})</span>` : ''}</span>
                </div>
              </summary>
              <div class="m-stock-detail">
                <div style="grid-column:span 2; font-size:12px;">${s.name}（${s.sector}）— ${s.sop.summaryReason}</div>
                <div><span class="text-muted">年度變化：</span>${this._renderDeltaBadge(s.sop.deltaYoY, '年 ')}</div>
                <div><span class="text-muted">類晨星公允價：</span><b class="font-mono">${s.fairValueModel?.applicable ? `$${fmtFixed(s.fairValueModel.fairValue, 1)} (${s.fairValueModel.stars}★)` : '不適用 DCF'}</b></div>
                <div><span class="text-muted">Rule of 40：</span><b class="font-mono">${fmtFixed(s.ruleOf40, 1, '%')}</b></div>
                <div><span class="text-muted">Fwd PE / PEG：</span><b class="font-mono">${fmtFixed(s.forwardPe, 1)} / ${fmtFixed(s.pegRatio, 2)}</b></div>
                <div><span class="text-muted">下次財報：</span><b class="font-mono">${s.nextEarningsDate || '—'}</b></div>
                <div style="grid-column:span 2; display:flex; gap:6px; margin-top:4px;">
                  <button type="button" class="btn btn-primary btn-sm" data-us-inspect="${s.code}" style="flex:1;">📊 五維雷達體質</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-us-watch="${s.code}" data-us-price="${s.price || 0}" style="flex:1;">＋加入觀察</button>
                </div>
              </div>
            </details>
          `).join('') : `<div class="text-muted" style="text-align:center; padding:18px;">目前條件下無符合資格的美股</div>`}
        </div>
        ${this._renderLoadMoreBar('us_sop', visibleItems.length, sortedItems.length)}
      </div>
    `;
  }

  _getTargetPeBandsForStock(stock) {
    if (this.customPeBands) return { peBands: this.customPeBands, fromFvPe: false };
    const savedPe = Number(this.twFvOverrides?.[stock?.code]?.fairPe);
    if (Number.isFinite(savedPe) && savedPe > 0) {
      const b1 = Math.max(1, Math.round(savedPe * 0.85 * 10) / 10);
      const b2 = Math.round(savedPe * 10) / 10;
      const b3 = Math.max(Math.round((b2 + 1) * 10) / 10, Math.round(savedPe * 1.2 * 10) / 10);
      return { peBands: [b1, b2, b3], fromFvPe: true, savedPe };
    }
    return { peBands: stock?.peBands, fromFvPe: false };
  }

  _renderTwSopInspectModal(stock, navCodes = []) {
    if (!stock) return '';
    const idx = navCodes.indexOf(stock.code);
    const hasNav = idx >= 0 && navCodes.length > 1;
    const prevCode = hasNav && idx > 0 ? navCodes[idx - 1] : null;
    const nextCode = hasNav && idx < navCodes.length - 1 ? navCodes[idx + 1] : null;
    const avgSix = stock.sixEval?.current?.avgScore;
    const q8 = (stock.quarters || []).slice(-8);
    const q8Desc = [...q8].reverse();
    const m36 = (stock.monthlyRevenues || []).slice(-36);
    const m12Desc = [...m36].slice(-12).reverse();
    const { peBands, fromFvPe, savedPe } = this._getTargetPeBandsForStock(stock);
    const target1Y = GoodStockCore.estimateTargetPrices(stock, { horizon: 1, peBands });
    const landmines = stock.landmines || GoodStockCore.checkSevenLandmines(stock);
    const sixEval = stock.sixEval || GoodStockCore.evaluateSixIndicatorsWithHistory(stock);
    const growth = GoodStockCore.computeGrowthAnalysis(stock);

    return `
      <div id="tw-sop-modal-backdrop" style="position:fixed; inset:0; z-index:9999; background:rgba(2,6,23,0.78); display:flex; align-items:flex-start; justify-content:center; padding:calc(64px + env(safe-area-inset-top, 0px)) 12px calc(18px + env(safe-area-inset-bottom, 0px)) 12px;">
        <div class="card" id="tw-sop-modal-dialog" role="dialog" aria-modal="true" aria-label="${stock.code} 台股完整資訊" style="width:100%; max-width:980px; max-height:calc(100dvh - 88px - env(safe-area-inset-top, 0px)); display:flex; flex-direction:column; overflow:hidden; margin:0; padding:0; background:var(--bg-card, #161f33); border:1px solid var(--accent-blue); box-shadow:0 20px 50px rgba(0,0,0,0.55);">
          <div class="card-header" style="flex-shrink:0; flex-wrap:wrap; gap:8px; margin:0; padding:12px 14px; background:var(--bg-card, #161f33); border-bottom:1px solid var(--border-color);">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="font-mono" style="font-size:18px; font-weight:800; color:var(--accent-blue);">${stock.code}</span>
              <span style="font-weight:700;">${stock.name}</span>
              <span class="pill">${stock.industry || '—'}</span>
              <span class="pill">六大 ${fmtFixed(avgSix, 2)}★</span>
              <span class="pill font-mono">$${fmtNum(stock.price, 1)}${fmtPriceDate(stock) ? ` (${fmtPriceDate(stock)})` : ''}</span>
            </div>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              ${hasNav ? `
                <button type="button" class="btn btn-ghost btn-sm" data-tw-sop-nav="${prevCode || ''}" ${prevCode ? '' : 'disabled'}>◀ 上一檔</button>
                <span class="font-mono text-muted" style="font-size:11.5px;">${idx + 1} / ${navCodes.length}</span>
                <button type="button" class="btn btn-ghost btn-sm" data-tw-sop-nav="${nextCode || ''}" ${nextCode ? '' : 'disabled'}>下一檔 ▶</button>
              ` : ''}
              <button type="button" class="btn btn-primary btn-sm" id="btn-tw-sop-close-inspect">✕ 關閉</button>
            </div>
          </div>
          <div style="flex:1; overflow-y:auto; padding:12px 14px 16px;">
            <div class="sub-tabs" style="margin:0 0 10px 0;">
              <button type="button" class="sub-tab ${this.twModalTab === 'ai_cal' ? 'active' : ''}" data-tw-modal-tab="ai_cal">🤖 AI 估值校準</button>
              <button type="button" class="sub-tab ${this.twModalTab === 'dual_engine' ? 'active' : ''}" data-tw-modal-tab="dual_engine">⚡ 雙引擎分流</button>
              <button type="button" class="sub-tab ${this.twModalTab === 'fairvalue' ? 'active' : ''}" data-tw-modal-tab="fairvalue">💎 公允價與目標價</button>
              <button type="button" class="sub-tab ${this.twModalTab === 'six' ? 'active' : ''}" data-tw-modal-tab="six">📊 完整財務健診</button>
              <button type="button" class="sub-tab ${this.twModalTab === 'timemachine' ? 'active' : ''}" data-tw-modal-tab="timemachine">⏳ 時光機驗證</button>
              <button type="button" class="sub-tab ${this.twModalTab === 'financials' ? 'active' : ''}" data-tw-modal-tab="financials">📈 財報與月營收</button>
            </div>

            <div style="display:flex; flex-wrap:wrap; gap:6px; font-size:11.5px; margin-bottom:8px;">
              <span class="pill">SOP 評分 ${stock.sopScore ?? '—'} 分</span>
              <span class="pill">PE ${fmtFixed(stock.pe, 1)}</span>
              <span class="pill">PB ${fmtFixed(stock.pb, 2)}</span>
              <span class="pill">殖利率 ${fmtFixed(stock.yield, 2, '%')}</span>
              <span class="pill">市值 ${fmtFixed(stock.marketCap, 1)} 億</span>
            </div>

            ${this.twModalTab === 'fairvalue' ? `
              ${this._renderTwFairValueBanner(stock)}
              ${target1Y?.lines?.length ? `
                <div style="margin-top:12px; padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
                  <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px;">
                    <strong style="font-size:12px;">🎯 1 年期目標價區間（TTM EPS $${fmtFixed(target1Y.ttmEps, 2)}）</strong>
                    ${fromFvPe ? `<span class="pill pill-blue" style="font-size:10.5px;">✨ 已套用自訂合理 PE (${savedPe}x)</span>` : ''}
                  </div>
                  <div class="table-wrap">
                    <table class="data-table" style="font-size:11.5px;">
                      <thead>
                        <tr>
                          <th>本益比 (PE)</th>
                          <th style="text-align:right;">悲觀價</th>
                          <th style="text-align:right;">中性價</th>
                          <th style="text-align:right;">樂觀價</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${(() => {
                          const byPe = new Map();
                          for (const ln of target1Y.lines) {
                            const peKey = ln.pe;
                            if (!byPe.has(peKey)) byPe.set(peKey, { pe: peKey, pessimistic: null, neutral: null, optimistic: null });
                            const row = byPe.get(peKey);
                            if (ln.scenario === '悲觀') row.pessimistic = ln.targetPrice;
                            else if (ln.scenario === '中性') row.neutral = ln.targetPrice;
                            else if (ln.scenario === '樂觀') row.optimistic = ln.targetPrice;
                          }
                          return Array.from(byPe.values()).map((row) => `
                            <tr>
                              <td class="font-mono" style="font-weight:700;">${row.pe}x</td>
                              <td class="font-mono" style="text-align:right;">$${fmtNum(row.pessimistic, 1)}</td>
                              <td class="font-mono" style="text-align:right; font-weight:700; color:var(--accent-blue);">$${fmtNum(row.neutral, 1)}</td>
                              <td class="font-mono text-emerald" style="text-align:right;">$${fmtNum(row.optimistic, 1)}</td>
                            </tr>
                          `).join('');
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>
              ` : ''}
              ${this._renderCompactPriceTrendCard(stock, 'TW')}
            ` : this.twModalTab === 'ai_cal' ? `
              ${this._renderStockAiCalibrationTab(stock, 'TW')}
            ` : this.twModalTab === 'dual_engine' ? `
              ${this._renderDualEngineDetailTab(stock, 'TW')}
            ` : this.twModalTab === 'six' ? `
              ${this._renderTradeActionBar(stock)}
              <div style="margin-top:10px;">
                ${this._renderHealthCheckBlock(stock, landmines, sixEval, growth)}
              </div>
            ` : this.twModalTab === 'timemachine' ? `
              ${this._renderTimeMachineBlock(stock, 'TW', { embedded: true })}
            ` : `
              ${this._renderFinancialReportBlock(stock, q8, q8Desc, m36, m12Desc)}
            `}
          </div>
        </div>
      </div>
    `;
  }

  _renderCompactPriceTrendCard(stock, market = 'TW') {
    const isUs = market === 'US';
    const rawDaily = Array.isArray(stock?.recentPrices)
      ? stock.recentPrices.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0)
      : [];
    const rawMonthly = Array.isArray(stock?.priceHistory)
      ? stock.priceHistory.map((p) => Number(p?.close)).filter((v) => Number.isFinite(v) && v > 0)
      : [];
    const series = rawDaily.length >= 2 ? rawDaily : rawMonthly;
    if (series.length < 2) {
      return `
        <div style="margin-top:12px; padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color); font-size:12px;" class="text-muted">
          📈 股價走勢與引擎 A 金字塔安全邊際圖：${isUs ? '尚無近 60 日走勢資料，請觸發「⚡ 觸發美股更新」以自動載入。' : '尚無足夠歷史價位資料'}
        </div>
      `;
    }

    const fvEval = isUs
      ? (stock?.fairValueModel || estimateMorningstarFairValue(stock, this.usFvOverrides?.[stock.code] || {}))
      : GoodStockCore.estimateTwFairValue(stock, this.twFvOverrides?.[stock.code] || {});
    const fairVal = fvEval?.applicable && isFiniteNum(fvEval.fairValue) ? Number(fvEval.fairValue) : null;
    const latestPrice = series[series.length - 1];
    const firstPrice = series[0];
    const chgPct = firstPrice > 0 ? ((latestPrice - firstPrice) / firstPrice) * 100 : 0;

    // Engine A Pyramid 30/30/40 Margin of Safety Zones anchored to Fair Value (-15% -> -8% -> -15%)
    const a1 = fairVal !== null ? Math.round(fairVal * 0.85 * 10) / 10 : null;
    const a2 = a1 !== null ? Math.round(a1 * 0.92 * 10) / 10 : null;
    const a3 = a1 !== null ? Math.round(a1 * 0.85 * 10) / 10 : null;

    const allVals = fairVal !== null ? [...series, fairVal, a3] : series;
    const minV = Math.min(...allVals) * 0.96;
    const maxV = Math.max(...allVals) * 1.04;
    const spanV = Math.max(1e-6, maxV - minV);

    const W = 560, H = 195, padL = 48, padR = 14, padT = 16, padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const xAt = (i) => padL + (i / (series.length - 1)) * plotW;
    const yAt = (v) => padT + plotH - ((v - minV) / spanV) * plotH;

    const pts = series.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');
    const areaPts = `${padL},${padT + plotH} ${pts} ${(padL + plotW).toFixed(1)},${padT + plotH}`;
    const fvY = fairVal !== null ? yAt(fairVal) : null;
    const a1Y = a1 !== null ? yAt(a1) : null;
    const a2Y = a2 !== null ? yAt(a2) : null;
    const a3Y = a3 !== null ? yAt(a3) : null;
    const lineColor = chgPct >= 0 ? 'var(--accent-emerald, #10b981)' : 'var(--accent-rose, #f43f5e)';

    const zoneBadge = a1 !== null
      ? (latestPrice <= a3 ? '<span class="pill pill-emerald" style="font-size:10.5px;">🟢 已進入 A3 重壓區 (40%)</span>'
        : latestPrice <= a2 ? '<span class="pill pill-emerald" style="font-size:10.5px;">🟢 已進入 A2 加碼區 (30%)</span>'
          : latestPrice <= a1 ? '<span class="pill pill-emerald" style="font-size:10.5px;">🟢 已進入 A1 安全邊際首買區 (30%)</span>'
            : `<span class="pill" style="font-size:10.5px;">距 A1 安全邊際還差 ${(((latestPrice - a1) / latestPrice) * 100).toFixed(1)}%</span>`)
      : '';

    return `
      <div style="margin-top:12px; padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px;">
          <strong style="font-size:12px;">📈 近期股價走勢 × 引擎 A 金字塔安全邊際（近 ${series.length} ${rawDaily.length >= 2 ? '個交易日' : '個月'}）</strong>
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; font-size:11px;">
            <span class="pill ${chgPct >= 0 ? 'pill-emerald' : 'pill-rose'} font-mono">區間 ${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(1)}%</span>
            ${fairVal !== null ? `<span class="pill pill-blue font-mono">公允價 $${fmtNum(fairVal, 1)}</span>` : ''}
            ${zoneBadge}
          </div>
        </div>
        <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:210px; display:block;">
          ${[0, 0.5, 1].map((t) => {
            const val = minV + spanV * t;
            const y = yAt(val);
            return `
              <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border-color)" stroke-dasharray="3,3" />
              <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10">${Math.round(val)}</text>
            `;
          }).join('')}
          ${a1Y !== null && a3Y !== null ? `
            <rect x="${padL}" y="${a1Y.toFixed(1)}" width="${plotW}" height="${Math.max(2, a3Y - a1Y).toFixed(1)}" fill="rgba(16,185,129,0.11)" />
            <line x1="${padL}" y1="${a1Y.toFixed(1)}" x2="${W - padR}" y2="${a1Y.toFixed(1)}" stroke="#10b981" stroke-width="1.2" stroke-dasharray="4,3" />
            <text x="${padL + 4}" y="${(a1Y - 3).toFixed(1)}" fill="#10b981" font-size="9.5" font-weight="700">A1(30%) $${fmtNum(a1, 1)}</text>
            <line x1="${padL}" y1="${a2Y.toFixed(1)}" x2="${W - padR}" y2="${a2Y.toFixed(1)}" stroke="#059669" stroke-width="1" stroke-dasharray="3,3" />
            <text x="${padL + 4}" y="${(a2Y - 2.5).toFixed(1)}" fill="#059669" font-size="9">A2(30%) $${fmtNum(a2, 1)}</text>
            <line x1="${padL}" y1="${a3Y.toFixed(1)}" x2="${W - padR}" y2="${a3Y.toFixed(1)}" stroke="#047857" stroke-width="1" stroke-dasharray="2,3" />
            <text x="${padL + 4}" y="${(a3Y + 10).toFixed(1)}" fill="#047857" font-size="9">A3(40%) $${fmtNum(a3, 1)}</text>
          ` : ''}
          ${fvY !== null ? `
            <line x1="${padL}" y1="${fvY.toFixed(1)}" x2="${W - padR}" y2="${fvY.toFixed(1)}" stroke="var(--accent-blue, #3b82f6)" stroke-width="1.5" stroke-dasharray="5,4" />
            <text x="${W - padR - 2}" y="${(fvY - 4).toFixed(1)}" text-anchor="end" fill="var(--accent-blue, #3b82f6)" font-size="10" font-weight="700">合理公允價 $${fmtNum(fairVal, 1)}</text>
          ` : ''}
          <polygon points="${areaPts}" fill="${chgPct >= 0 ? 'rgba(16,185,129,0.08)' : 'rgba(244,63,94,0.08)'}" />
          <polyline fill="none" stroke="${lineColor}" stroke-width="2.2" points="${pts}" />
          <circle cx="${xAt(series.length - 1).toFixed(1)}" cy="${yAt(latestPrice).toFixed(1)}" r="3.5" fill="${lineColor}" />
        </svg>
      </div>
    `;
  }

  _renderSopGuideScreener(state) {
    const sop = GoodStockCore.runFourStepSop(state, {
      style: this.sopStyle,
      requireMomentum: this.sopRequireMomentum,
      onlyUndervalued: this.sopOnlyUndervalued,
      fairValueOverridesMap: this.twFvOverrides,
      limit: 20
    });
    const sopAllItems = sop.items.map((s) => ({
      ...s,
      dualEngine: s.dualEngine || evaluateDualEngine(s, { market: 'TW' })
    }));
    const twDeSummary = summarizeDualEngineUniverse(sopAllItems, { market: 'TW' });
    const filteredSopItems = this.twDualEngineFilter === 'ALL'
      ? sopAllItems
      : sopAllItems.filter((s) => s.dualEngine?.verdict === this.twDualEngineFilter);
    this.lastScreenerCodes = filteredSopItems.map((s) => s.code);
    const inspectedTw = this.twSopInspectCode
      ? (sopAllItems.find((s) => s.code === this.twSopInspectCode) || null)
      : null;

    // Read Step 1 market temperature from TWSE Radar localStorage cache safely
    let radarScore = null;
    let radarLabel = '尚未同步減碼雷達（點下方「雷達」即可更新）';
    let radarAdvice = '預設採分批佈局節奏';
    let radarColor = 'var(--accent-blue)';
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('nic_twse_radar_v1') : null;
      const parsed = raw ? JSON.parse(raw) : null;
      const sum = parsed?.latestSummary;
      if (sum && isFiniteNum(sum.score)) {
        radarScore = Math.round(Number(sum.score));
        if (radarScore >= 70) {
          radarLabel = `🔴 高警戒 (${radarScore} 分)`;
          radarAdvice = '建議縮手／只看「穩健防禦」或等拉回，不追高';
          radarColor = 'var(--accent-rose)';
        } else if (radarScore >= 45) {
          radarLabel = `🟠 中度警戒 (${radarScore} 分)`;
          radarAdvice = '建議嚴選「估值偏低」標的，分批進場並控管水位';
          radarColor = 'var(--accent-amber)';
        } else {
          radarLabel = `🟢 環境安全 (${radarScore} 分)`;
          radarAdvice = '大盤風險低，可積極執行黃金交集與轉機拐點選股';
          radarColor = 'var(--accent-emerald)';
        }
      }
    } catch (_) {}

    const styleBtn = (key, title, desc) => `
      <button type="button" class="btn ${this.sopStyle === key ? 'btn-primary' : 'btn-ghost'}" data-sop-style="${key}" style="text-align:left; padding:8px 12px; display:flex; flex-direction:column; gap:2px;">
        <span style="font-weight:700; font-size:13px;">${title}</span>
        <span style="font-size:11px; opacity:0.8;">${desc}</span>
      </button>`;

    return `
      <!-- 4-Step Funnel Overview -->
      <div class="grid-kpi" style="margin-bottom:14px;">
        <div class="card" style="border-left:3px solid ${radarColor};">
          <div class="kpi-label"><span>Step 1 · 大盤水位</span></div>
          <div class="kpi-value" style="font-size:16px; color:${radarColor};">${radarLabel}</div>
          <div class="kpi-sub">${radarAdvice}</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>Step 2 · 零地雷基本面池</span></div>
          <div class="kpi-value font-mono">${sop.funnel.step2Fundamental} <span style="font-size:13px; font-weight:400;">/ ${sop.funnel.total} 家</span></div>
          <div class="kpi-sub">已剔除地雷股並符合成長門檻</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>Step 3 · 動能＋籌碼轉強</span></div>
          <div class="kpi-value font-mono text-emerald">${sop.funnel.step3Momentum} 家</div>
          <div class="kpi-sub">均線多頭／量能放大／法人買超</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>Step 4 · 合理估值可出手</span></div>
          <div class="kpi-value font-mono" style="color:var(--accent-blue);">${sop.funnel.step4Actionable} 家</div>
          <div class="kpi-sub">基準季 ${sop.baseline.baseQuarter} ｜ 基準月 ${sop.baseline.baseMonth}</div>
        </div>
      </div>

      <!-- Step 2 & Step 3 Interactive Controls -->
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px;">
          <div style="display:flex; flex-wrap:wrap; gap:8px;">
            ${styleBtn('golden', '🏆 黃金交集（推薦）', '六大≥3.0 ＋ 營收/獲利創高')}
            ${styleBtn('inflection', '🔥 轉機拐點', '評分剛翻紅 / 季增轉強')}
            ${styleBtn('defensive', '🛡️ 穩健防禦', '六大≥3.2 ＋ 合理本益比')}
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
            <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer; padding:6px 10px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
              <input type="checkbox" id="sop-req-momentum" ${this.sopRequireMomentum ? 'checked' : ''} />
              <span><strong>Step 3 嚴格模式：</strong>技術面或法人籌碼轉強</span>
            </label>
            <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer; padding:6px 10px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px;">
              <input type="checkbox" id="sop-only-undervalued" ${this.sopOnlyUndervalued ? 'checked' : ''} />
              <span>💎 只看低估 (4~5★)</span>
            </label>
          </div>
        </div>
      </div>

      <!-- Full-Market TW AI SOP Calibration & Preview -->
      ${this._renderAiSopCalibrationBlock('TW')}

      <!-- Dual-Engine Filter Bar (Parallel with TW SOP) -->
      ${this._renderDualEngineFilterBar('TW', twDeSummary, this.twDualEngineFilter)}

      <!-- Step 4 Actionable Candidate List -->
      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">Step 4 · 精選候選清單（依綜合勝率評分排序，顯示 ${filteredSopItems.length} 檔）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">
              點選代號可看完整體質、雙引擎四層檢核表與估值；買進時可在「股票庫存」加上 <code>#四步SOP</code> 標籤追蹤策略勝率。
            </div>
          </div>
          <span class="pill" style="background:rgba(59,130,246,0.18); color:var(--accent-blue); font-weight:700;">共 ${filteredSopItems.length} 檔</span>
        </div>

        ${filteredSopItems.length === 0 ? `
          <div class="text-muted" style="padding:28px; text-align:center;">
            目前條件較嚴格，沒有符合的標的。建議切換雙引擎篩選為「全部」、取消勾選「Step 3 嚴格模式」或切換其他選股風格。
          </div>
        ` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:48px;">排名</th>
                  <th>代號 / 名稱</th>
                  <th style="text-align:right;">SOP 評分</th>
                  <th style="text-align:right;">台股公允價 (安全邊際)</th>
                  <th style="text-align:right;">現價 / PE</th>
                  <th>入選理由（基本面 × 動能 × 籌碼）</th>
                  <th>Step 4 估值建議</th>
                  <th style="text-align:right;">快速行動</th>
                </tr>
              </thead>
              <tbody>
                ${filteredSopItems.map((s, idx) => `
                  <tr>
                    <td class="font-mono" style="font-weight:700; color:var(--text-muted);">#${idx + 1}</td>
                    <td>
                      <button type="button" data-tw-sop-inspect="${s.code}" class="font-mono" style="background:none; border:none; padding:0; cursor:pointer; color:var(--accent-blue); font-weight:700; text-align:left;">${s.code} ${s.name}</button>
                      <div class="text-muted" style="font-size:11px; display:flex; align-items:center; gap:4px; flex-wrap:wrap; margin-top:2px;">
                        <span>${s.industry}</span>
                        ${s.dualEngine && s.dualEngine.verdict !== 'WAIT' ? `<span class="pill ${s.dualEngine.meta.tone === 'emerald' ? 'pill-emerald' : s.dualEngine.meta.tone === 'blue' ? 'pill-blue' : 'pill-amber'}" style="font-size:10px; padding:1px 5px;">${s.dualEngine.meta.short}</span>` : ''}
                      </div>
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      <span class="pill" style="background:rgba(16,185,129,0.18); color:var(--accent-emerald); font-weight:700;">${s.sopScore} 分</span>
                    </td>
                    <td class="font-mono" style="text-align:right; white-space:nowrap;">
                      ${s.fairValueModel?.applicable ? `
                        <div style="font-weight:700;">$${fmtNum(s.fairValueModel.fairValue, 1)} <span class="pill ${s.fairValueModel.starMeta?.tone === 'emerald' ? 'pill-emerald' : s.fairValueModel.starMeta?.tone === 'rose' ? 'pill-rose' : s.fairValueModel.starMeta?.tone === 'amber' ? 'pill-amber' : 'pill-blue'}" style="font-size:9.5px; padding:1px 5px;">${s.fairValueModel.stars}★</span>${this.twFvOverrides[s.code] ? ' <span class="pill pill-blue" style="font-size:9px; padding:1px 4px;">自訂</span>' : ''}</div>
                        <div class="${s.fairValueModel.marginOfSafetyPct >= 5 ? 'text-emerald' : s.fairValueModel.marginOfSafetyPct < -15 ? 'text-rose' : 'text-muted'}" style="font-size:10.5px;">
                          ${s.fairValueModel.marginOfSafetyPct >= 0 ? `折價 ${s.fairValueModel.marginOfSafetyPct.toFixed(0)}%` : `溢價 ${Math.abs(s.fairValueModel.marginOfSafetyPct).toFixed(0)}%`} · ${s.fairValueModel.modelType}
                        </div>
                      ` : `<span class="text-muted" style="font-size:11px;">${s.fairValueModel?.modelType || '不適用'}</span>`}
                    </td>
                    <td class="font-mono" style="text-align:right; white-space:nowrap;">
                      <div style="font-weight:700;">$${fmtNum(s.price, 1)}</div>
                      <div class="text-muted" style="font-size:10.5px;">PE ${fmtFixed(s.pe, 1)}${fmtPriceDate(s) ? ` · ${fmtPriceDate(s).slice(5)}` : ''}</div>
                    </td>
                    <td>
                      <div style="display:flex; flex-wrap:wrap; gap:4px;">
                        ${s.badges.map((b) => {
                          const bg = b.tone === 'emerald' ? 'rgba(16,185,129,0.15)' : b.tone === 'amber' ? 'rgba(245,158,11,0.16)' : 'rgba(59,130,246,0.16)';
                          const clr = b.tone === 'emerald' ? 'var(--accent-emerald)' : b.tone === 'amber' ? 'var(--accent-amber)' : 'var(--accent-blue)';
                          return `<span class="pill" style="background:${bg}; color:${clr}; font-size:11px;">${b.text}</span>`;
                        }).join('')}
                      </div>
                    </td>
                    <td style="font-size:12px; font-weight:600; white-space:nowrap;">${s.valuationLabel}</td>
                    <td style="text-align:right; white-space:nowrap;">
                      <button type="button" class="btn btn-ghost btn-sm" data-open-stock="${s.code}">看詳情</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-sop-watch="${s.code}" data-sop-price="${s.price}">＋觀察</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  _renderStrongScreener(state) {
    const f = this.strongFilters;
    const c1Days = Number(f.cond1Days) > 0 ? Number(f.cond1Days) : 5;
    const rawResults = GoodStockCore.screenStocks(state, 'strong', f);
    const results = this._sortResults('strong', rawResults, c1Days);
    const baseline = GoodStockCore.getUniverseBaselinePeriods(state);
    this.lastScreenerCodes = results.map((s) => s.code);
    const visible = results.slice(0, this.pageLimit.strong || 50);

    const condParts = [];
    if (f.cond1Days !== '' && f.cond1GainPct !== '') condParts.push(`過去 ${f.cond1Days} 日漲幅 ≥ ${f.cond1GainPct}%`);
    if (f.cond2Days !== '' && f.cond2PrevDays !== '' && f.cond2VolSurgePct !== '') condParts.push(`近 ${f.cond2Days} 日均量 ≥ 前 ${f.cond2PrevDays} 日均量 +${f.cond2VolSurgePct}%`);
    if (f.cond3Days !== '' && f.cond3GainPct !== '') condParts.push(`過去 ${f.cond3Days} 日漲幅 ≥ ${f.cond3GainPct}%`);
    const thParts = [];
    if (f.minPrice !== '') thParts.push(`股價 ≥ ${f.minPrice}`);
    if (f.minOpMargin !== '') thParts.push(`營業利益率 ≥ ${f.minOpMargin}%`);
    if (f.minVolumeLots !== '') thParts.push(`成交量 ≥ ${f.minVolumeLots} 張`);
    const summaryText = [condParts.join(' 且 '), thParts.join('、')].filter(Boolean).join('，且 ') || '未設定篩選條件（顯示全市場）';

    const topChart = results.slice(0, 20);
    const maxGain = Math.max(1, ...topChart.map((s) => Math.abs(Number(s.strongCond1Gain ?? s.change5dPct ?? 0))));

    const inlineInput = (id, val, w = 72) => `<input type="number" class="form-input font-mono" id="${id}" value="${val ?? ''}" step="any" style="width:${w}px; display:inline-block; padding:4px 8px; text-align:center;" />`;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill">門檻</span>
            <span>股價 ≥</span> ${inlineInput('strong-min-price', f.minPrice, 72)}
            <span>且 最近一季營業利益率 ≥</span> ${inlineInput('strong-min-op', f.minOpMargin, 64)} <span>%</span>
            <span>成交量 ≥</span> ${inlineInput('strong-min-vol', f.minVolumeLots, 76)} <span>張</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件一</span>
            <span>過去</span> ${inlineInput('strong-c1-days', f.cond1Days, 64)} <span>個交易日，漲幅超過</span> ${inlineInput('strong-c1-gain', f.cond1GainPct, 68)} <span>%</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件二</span>
            <span>過去</span> ${inlineInput('strong-c2-days', f.cond2Days, 64)} <span>個交易日，成交量漲幅超過前</span> ${inlineInput('strong-c2-prev', f.cond2PrevDays, 64)} <span>個交易日均量</span> ${inlineInput('strong-c2-surge', f.cond2VolSurgePct, 68)} <span>%</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件三</span>
            <span>過去</span> ${inlineInput('strong-c3-days', f.cond3Days, 64)} <span>個交易日，漲幅超過</span> ${inlineInput('strong-c3-gain', f.cond3GainPct, 68)} <span>%</span>
            <span class="text-muted" style="font-size:12px;">（留空表示不套用）</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:4px;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-strong-apply">🔍 重新掃描</button>
            <button type="button" class="btn btn-ghost btn-sm" data-strong-preset="DEFAULT">預設條件</button>
            <button type="button" class="btn btn-ghost btn-sm" data-strong-preset="ADVANCED">進階預設</button>
            <button type="button" class="btn btn-ghost btn-sm" data-strong-preset="CLEAR">清除條件</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">近期強勢股篩選結果（季度 ${baseline.baseQuarter} ｜ 營收 ${baseline.baseMonth}）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">${summaryText} ｜ 基準季 ${baseline.baseQuarter}（${baseline.quarterCount} 家）、基準月 ${baseline.baseMonth}（${baseline.monthCount} 家）</div>
          </div>
          <span class="pill" style="background:rgba(59,130,246,0.18); color:var(--accent-blue); font-weight:700;">${results.length} 家</span>
        </div>

        ${topChart.length > 0 ? `
          <div id="strong-rank-chart" style="margin-bottom:16px; padding:12px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:10px;">
            <div style="font-size:12.5px; font-weight:700; text-align:center; margin-bottom:10px;">${c1Days}日漲幅排名（共 ${results.length} 家${results.length > 20 ? '，顯示前 20 名' : ''}）</div>
            <div style="display:flex; flex-direction:column; gap:6px;">
              ${topChart.map((s) => {
                const g = Number(s.strongCond1Gain ?? s.change5dPct ?? 0);
                const wPct = Math.max(4, Math.min(100, (Math.abs(g) / maxGain) * 100));
                const barColor = g >= 0 ? 'rgba(244,63,94,0.72)' : 'rgba(16,185,129,0.72)';
                return `
                  <div style="display:grid; grid-template-columns:110px 1fr 68px; align-items:center; gap:8px; font-size:12px;">
                    <a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="color:var(--text-primary); text-decoration:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${s.code} ${s.name}</a>
                    <div style="height:14px; background:rgba(148,163,184,0.12); border-radius:4px; overflow:hidden;">
                      <div style="height:100%; width:${wPct.toFixed(1)}%; background:${barColor}; border-radius:4px;"></div>
                    </div>
                    <span class="font-mono ${pctToneClass(g)}" style="text-align:right; font-weight:700;">${fmtSignedPct(g, 2)}</span>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        ` : ''}

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('strong', 'code', '代號 / 名稱', 'asc', 'left')}
                ${this._sortTh('strong', 'industry', '產業', 'asc', 'left')}
                ${this._sortTh('strong', 'gain', `${c1Days}日漲幅`, 'desc', 'right')}
                ${this._sortTh('strong', 'price', '股價', 'desc', 'right')}
                ${this._sortTh('strong', 'pe', '本益比', 'asc', 'right')}
                ${this._sortTh('strong', 'change1mPct', '月漲幅', 'desc', 'right')}
                ${this._sortTh('strong', 'volumeLots', '成交量(張)', 'desc', 'right')}
                ${this._sortTh('strong', 'latestOpMargin', '營益率', 'desc', 'right')}
                ${this._sortTh('strong', 'latestEps', 'EPS', 'desc', 'right')}
                ${this._sortTh('strong', 'latestRevYoY', '營收年增', 'desc', 'right')}
                ${this._sortTh('strong', 'doubleArrow', '雙箭頭', 'desc', 'right')}
                ${this._sortTh('strong', 'avgScore', '六大總分', 'desc', 'right')}
              </tr>
            </thead>
            <tbody>
              ${visible.map((s) => {
                const gain = s.strongCond1Gain ?? s.change5dPct;
                return `
                  <tr>
                    <td><a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="color:var(--accent-blue); font-weight:700; text-decoration:none;">${s.code} ${s.name}</a></td>
                    <td class="text-muted">${s.industry}</td>
                    <td class="font-mono ${pctToneClass(gain)}" style="text-align:right; font-weight:700;">${fmtArrowPct(gain, 2)}</td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">${fmtNum(s.price, 1)}</td>
                    <td class="font-mono" style="text-align:right;">${fmtFixed(s.pe, 1)}</td>
                    <td class="font-mono ${pctToneClass(s.change1mPct)}" style="text-align:right;">${fmtSignedPct(s.change1mPct, 2)}</td>
                    <td class="font-mono" style="text-align:right;">${fmtInt(s.volumeLots)}</td>
                    <td class="font-mono" style="text-align:right;">${fmtFixed(s.latestOpMargin, 2, '%')}</td>
                    <td class="font-mono" style="text-align:right;">${fmtFixed(s.latestEps, 2)}</td>
                    <td class="font-mono ${pctToneClass(s.latestRevYoY)}" style="text-align:right;">${fmtSignedPct(s.latestRevYoY, 2)}</td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.doubleArrow, 1, '%')}</td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.sixEval?.current?.avgScore, 2)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderFinancialScreener(state) {
    const f = this.finFilters;
    const rawResults = GoodStockCore.screenStocks(state, 'financial', f);
    const results = this._sortResults('financial', rawResults);
    this.lastScreenerCodes = results.map((s) => s.code);
    const fpBtn = (key, label) => `<button class="btn ${this.activeFinPreset === key ? 'btn-primary' : 'btn-ghost'} btn-sm" data-fin-preset="${key}">${label}</button>`;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="action-toolbar" style="margin-bottom:10px;">
          <div class="action-toolbar-group">
            ${fpBtn('DEFAULT', '預設 (營益≥10、EPS≥1、年增≥20)')}
            ${fpBtn('DOUBLE_ARROW', '財務雙箭頭 ≥ 65%')}
            ${fpBtn('HIGH_PRICE', '千金股排行 (股價≥1000)')}
            <button class="btn btn-ghost btn-sm" data-fin-preset="CLEAR">清除條件</button>
          </div>
        </div>

        <div class="form-grid">
          <div class="form-group">
            <label class="form-label">營業利益率 (%) Min ~ Max</label>
            <div style="display:flex; gap:6px;">
              <input type="number" class="form-input font-mono" id="fin-min-op" placeholder="最小" value="${f.minOpMargin}" />
              <input type="number" class="form-input font-mono" id="fin-max-op" placeholder="最大" value="${f.maxOpMargin}" />
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">最新季 EPS (元) Min ~ Max</label>
            <div style="display:flex; gap:6px;">
              <input type="number" class="form-input font-mono" id="fin-min-eps" placeholder="最小" value="${f.minEps}" />
              <input type="number" class="form-input font-mono" id="fin-max-eps" placeholder="最大" value="${f.maxEps}" />
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">營收年增率 (%) Min ~ Max</label>
            <div style="display:flex; gap:6px;">
              <input type="number" class="form-input font-mono" id="fin-min-revyoy" placeholder="最小" value="${f.minRevYoY}" />
              <input type="number" class="form-input font-mono" id="fin-max-revyoy" placeholder="最大" value="${f.maxRevYoY}" />
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">財務雙箭頭 (營收年增+營益率%)</label>
            <div style="display:flex; gap:6px;">
              <input type="number" class="form-input font-mono" id="fin-min-arrow" placeholder="最小" value="${f.minDoubleArrow}" />
              <input type="number" class="form-input font-mono" id="fin-max-arrow" placeholder="最大" value="${f.maxDoubleArrow}" />
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">財務選股結果（共 ${results.length} 檔）</div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('financial', 'code', '代號 / 名稱', 'asc', 'left')}
                ${this._sortTh('financial', 'industry', '產業', 'asc', 'left')}
                ${this._sortTh('financial', 'price', '股價', 'desc', 'right')}
                ${this._sortTh('financial', 'pe', '本益比', 'asc', 'right')}
                ${this._sortTh('financial', 'change1mPct', '月漲幅', 'desc', 'right')}
                ${this._sortTh('financial', 'latestOpMargin', '營益率', 'desc', 'right')}
                ${this._sortTh('financial', 'latestEps', 'EPS', 'desc', 'right')}
                ${this._sortTh('financial', 'latestNetMargin', '淨利率', 'desc', 'right')}
                ${this._sortTh('financial', 'latestRevYoY', '營收年增', 'desc', 'right')}
                ${this._sortTh('financial', 'latestCumYoY', '累計年增', 'desc', 'right')}
                ${this._sortTh('financial', 'doubleArrow', '雙箭頭', 'desc', 'right')}
                ${this._sortTh('financial', 'avgScore', '六大總分', 'desc', 'right')}
              </tr>
            </thead>
            <tbody>
              ${results.map((s) => `
                <tr>
                  <td><a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="color:var(--accent-blue); font-weight:700; text-decoration:none;">${s.code} ${s.name}</a></td>
                  <td class="text-muted">${s.industry}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtNum(s.price, 1)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtFixed(s.pe, 1)}</td>
                  <td class="font-mono ${pctToneClass(s.change1mPct)}" style="text-align:right;">${fmtSignedPct(s.change1mPct, 2)}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.latestOpMargin, 2, '%')}</td>
                  <td class="font-mono" style="text-align:right;">${fmtFixed(s.latestEps, 2)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtFixed(s.latestNetMargin, 2, '%')}</td>
                  <td class="font-mono ${pctToneClass(s.latestRevYoY)}" style="text-align:right;">${fmtSignedPct(s.latestRevYoY, 2)}</td>
                  <td class="font-mono ${pctToneClass(s.latestCumYoY)}" style="text-align:right;">${fmtSignedPct(s.latestCumYoY, 2)}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.doubleArrow, 2, '%')}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.sixEval?.current?.avgScore, 2)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderTrendScreener(state) {
    const f = this.trendFilters;
    const rawResults = GoodStockCore.screenStocks(state, 'trend', f);
    const results = this._sortResults('trend', rawResults);
    const baseline = GoodStockCore.getUniverseBaselinePeriods(state);
    this.lastScreenerCodes = results.map((s) => s.code);

    const condParts = [];
    if (f.moveDays !== '' && f.movePct !== '') {
      condParts.push(`股價在 ${f.moveDays} 日內 ${f.moveDir === 'DOWN' ? '下跌' : '上漲'} 幅度超過 ${f.movePct}%`);
    }
    if (f.breakoutDays !== '') {
      condParts.push(`股價創 ${f.breakoutDays} 個交易日 ${f.breakoutDir === 'LOW' ? '新低' : '新高'}`);
    }
    if (f.maFilter === 'BULL') condParts.push('均線多頭排列 (10日≥20日≥60日)');
    if (f.maFilter === 'BEAR') condParts.push('均線空頭排列 (10日≤20日≤60日)');
    const summaryText = condParts.join(' 且 ') || '未設定篩選條件（顯示全市場）';

    const inlineInput = (id, val, w = 72) => `<input type="number" class="form-input font-mono" id="${id}" value="${val ?? ''}" step="any" style="width:${w}px; display:inline-block; padding:4px 8px; text-align:center;" />`;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件一</span>
            <span>股價在</span> ${inlineInput('trend-days', f.moveDays, 68)} <span>日內</span>
            <select class="form-select" id="trend-move-dir" style="width:auto; display:inline-block; padding:4px 10px;">
              <option value="UP" ${f.moveDir !== 'DOWN' ? 'selected' : ''}>上漲</option>
              <option value="DOWN" ${f.moveDir === 'DOWN' ? 'selected' : ''}>下跌</option>
            </select>
            <span>幅度超過</span> ${inlineInput('trend-move', f.movePct, 68)} <span>%</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件二</span>
            <span>股價 創</span> ${inlineInput('trend-breakout-days', f.breakoutDays, 68)} <span>個交易日</span>
            <select class="form-select" id="trend-breakout-dir" style="width:auto; display:inline-block; padding:4px 10px;">
              <option value="HIGH" ${f.breakoutDir !== 'LOW' ? 'selected' : ''}>新高</option>
              <option value="LOW" ${f.breakoutDir === 'LOW' ? 'selected' : ''}>新低</option>
            </select>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件三</span>
            <span>均線</span>
            <select class="form-select" id="trend-ma-filter" style="width:auto; display:inline-block; padding:4px 10px;">
              <option value="ALL" ${f.maFilter === 'ALL' ? 'selected' : ''}>不限制</option>
              <option value="BULL" ${f.maFilter === 'BULL' ? 'selected' : ''}>多頭 (10日≥月線20≥季線60)</option>
              <option value="BEAR" ${f.maFilter === 'BEAR' ? 'selected' : ''}>空頭 (10日≤月線20≤季線60)</option>
            </select>
            <span class="text-muted" style="font-size:12px;">多頭 = 10日≥月線(20)≥季線(60)；空頭反之</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:4px;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-trend-apply">🔍 開始篩選</button>
            <button type="button" class="btn btn-ghost btn-sm" data-trend-preset="DEFAULT">預設條件</button>
            <button type="button" class="btn btn-ghost btn-sm" data-trend-preset="CLEAR">清除條件</button>
            <span class="text-muted" style="font-size:12px;">多個條件皆填時須同時符合，欄位留空表示不套用該條件。</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">趨勢選股篩選結果（季度 ${baseline.baseQuarter} ｜ 營收 ${baseline.baseMonth}）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">使用條件：${summaryText} ｜ 基準季 ${baseline.baseQuarter}（${baseline.quarterCount} 家）、基準月 ${baseline.baseMonth}（${baseline.monthCount} 家）</div>
          </div>
          <span class="pill" style="background:rgba(59,130,246,0.18); color:var(--accent-blue); font-weight:700;">${results.length} 家</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('trend', 'code', '代號 / 名稱', 'asc', 'left')}
                ${this._sortTh('trend', 'industry', '產業', 'asc', 'left')}
                ${this._sortTh('trend', 'price', '股價', 'desc', 'right')}
                ${this._sortTh('trend', 'pe', '本益比', 'asc', 'right')}
                ${this._sortTh('trend', 'change20dPct', '月漲幅', 'desc', 'right')}
                ${this._sortTh('trend', 'volumeLots', '成交量', 'desc', 'right')}
                ${this._sortTh('trend', 'latestOpMargin', '營益率', 'desc', 'right')}
                ${this._sortTh('trend', 'latestEps', 'EPS', 'desc', 'right')}
                ${this._sortTh('trend', 'latestRevYoY', '營收年增', 'desc', 'right')}
                ${this._sortTh('trend', 'doubleArrow', '雙箭頭', 'desc', 'right')}
              </tr>
            </thead>
            <tbody>
              ${results.slice(0, 100).map((s) => `
                <tr>
                  <td><a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="color:var(--accent-blue); font-weight:700; text-decoration:none;">${s.code} ${s.name}</a></td>
                  <td class="text-muted">${s.industry}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtNum(s.price, 2)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtFixed(s.pe, 1)}</td>
                  <td class="font-mono ${pctToneClass(s.trendMovePct ?? s.change20dPct)}" style="text-align:right; font-weight:700;">${fmtSignedPct(s.trendMovePct ?? s.change20dPct, 2)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtInt(s.volumeLots)}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.latestOpMargin, 2, '%')}</td>
                  <td class="font-mono" style="text-align:right;">${fmtFixed(s.latestEps, 2)}</td>
                  <td class="font-mono ${pctToneClass(s.latestRevYoY)}" style="text-align:right;">${fmtSignedPct(s.latestRevYoY, 2)}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.doubleArrow, 2, '%')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderNewHighScreener(state) {
    const f = this.newHighFilters;
    const rawResults = GoodStockCore.screenStocks(state, 'newhigh', f);
    const results = this._sortResults('newhigh', rawResults);
    const baseline = GoodStockCore.getUniverseBaselinePeriods(state);
    this.lastScreenerCodes = results.map((s) => s.code);

    const condParts = [];
    if (Number(f.revHighMonths) > 0) condParts.push(`營收創 ${f.revHighMonths} 個月新高`);
    if (Number(f.opHighQuarters) > 0) condParts.push(`營業利益率創 ${f.opHighQuarters} 季新高`);
    if (Number(f.epsHighQuarters) > 0) condParts.push(`EPS 創 ${f.epsHighQuarters} 季新高`);
    if (Number(f.priceHighDays) > 0) condParts.push(`股價創 ${f.priceHighDays} 個交易日新高`);
    if (Number(f.volHighDays) > 0) condParts.push(`成交量創 ${f.volHighDays} 個交易日新高`);
    const summaryText = condParts.join(' 且 ') || '未設定篩選條件（顯示全市場）';

    const inlineInput = (id, val, w = 68) => `<input type="number" class="form-input font-mono" id="${id}" value="${val ?? ''}" min="0" step="1" style="width:${w}px; display:inline-block; padding:4px 8px; text-align:center;" />`;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; flex-direction:column; gap:10px; font-size:13px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件一</span>
            <span>營收創</span> ${inlineInput('nh-rev', f.revHighMonths)} <span>個月新高</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件二</span>
            <span>營業利益率創</span> ${inlineInput('nh-op', f.opHighQuarters)} <span>季新高</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件三</span>
            <span>EPS 創</span> ${inlineInput('nh-eps', f.epsHighQuarters)} <span>季新高</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件四</span>
            <span>股價創</span> ${inlineInput('nh-price', f.priceHighDays)} <span>個交易日新高</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px;">
            <span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue);">條件五</span>
            <span>成交量創</span> ${inlineInput('nh-vol', f.volHighDays)} <span>個交易日新高</span>
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:4px;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-nh-apply">🔍 開始篩選</button>
            <button type="button" class="btn btn-ghost btn-sm" data-nh-preset="DEFAULT">預設條件</button>
            <button type="button" class="btn btn-ghost btn-sm" data-nh-preset="CLEAR">清除條件</button>
            <span class="text-muted" style="font-size:12px;">多個條件皆填時須同時符合，欄位留空表示不套用該條件。</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">創新高選股篩選結果（季度 ${baseline.baseQuarter} ｜ 營收 ${baseline.baseMonth}）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">使用條件：${summaryText} ｜ 基準季 ${baseline.baseQuarter}（${baseline.quarterCount} 家）、基準月 ${baseline.baseMonth}（${baseline.monthCount} 家）</div>
          </div>
          <span class="pill" style="background:rgba(59,130,246,0.18); color:var(--accent-blue); font-weight:700;">${results.length} 家</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('newhigh', 'code', '代號 / 名稱', 'asc', 'left')}
                ${this._sortTh('newhigh', 'industry', '產業', 'asc', 'left')}
                ${this._sortTh('newhigh', 'price', '股價', 'desc', 'right')}
                ${this._sortTh('newhigh', 'revNewHighMonths', '營收創高(月)', 'desc', 'right')}
                <th style="text-align:right;">營益率創高(季)</th>
                <th style="text-align:right;">EPS創高(季)</th>
                <th style="text-align:right;">股價創高(日)</th>
                <th style="text-align:right;">成交量創高(日)</th>
                ${this._sortTh('newhigh', 'latestOpMargin', '營益率', 'desc', 'right')}
                ${this._sortTh('newhigh', 'doubleArrow', '雙箭頭', 'desc', 'right')}
              </tr>
            </thead>
            <tbody>
              ${results.slice(0, 100).map((s) => `
                <tr>
                  <td><a href="javascript:void(0)" data-open-stock="${s.code}" class="font-mono" style="color:var(--accent-blue); font-weight:700; text-decoration:none;">${s.code} ${s.name}</a></td>
                  <td class="text-muted">${s.industry}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtNum(s.price, 2)}</td>
                  <td style="text-align:right;"><span class="pill pill-emerald">${s.revNewHighMonths} 個月</span></td>
                  <td style="text-align:right;"><span class="pill">${s.opMarginNewHighQuarters} 季</span></td>
                  <td style="text-align:right;"><span class="pill">${s.epsNewHighQuarters} 季</span></td>
                  <td style="text-align:right;"><span class="pill">${s.priceNewHighDays} 日</span></td>
                  <td style="text-align:right;"><span class="pill">${s.volNewHighDays} 日</span></td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.latestOpMargin, 2, '%')}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(s.doubleArrow, 2, '%')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderTwFairValueBanner(stock) {
    const ov = this.twFvOverrides[stock.code] || {};
    const hasCustom = Object.keys(ov).length > 0;
    const fv = GoodStockCore.estimateTwFairValue(stock, ov);
    if (!fv) return '';
    const a = fv.assumptions || {};
    const starPillCls = fv.starMeta?.tone === 'emerald' ? 'pill-emerald'
      : fv.starMeta?.tone === 'rose' ? 'pill-rose'
        : fv.starMeta?.tone === 'amber' ? 'pill-amber'
          : fv.starMeta?.tone === 'blue' ? 'pill-blue' : '';
    const mosTxt = fv.applicable && isFiniteNum(fv.marginOfSafetyPct)
      ? (fv.marginOfSafetyPct >= 0
        ? `折價 ${fv.marginOfSafetyPct.toFixed(1)}%（安全邊際佳）`
        : `溢價 ${Math.abs(fv.marginOfSafetyPct).toFixed(1)}%（高於公允價）`)
      : fv.reason;

    const cycleBanner = fv.cycleAlert ? `
      <div style="margin-top:8px; padding:7px 10px; border-radius:7px; border:1px solid ${fv.cycleAlert.tone === 'rose' ? 'var(--accent-rose)' : fv.cycleAlert.tone === 'emerald' ? 'var(--accent-emerald)' : 'var(--accent-amber)'}; background:${fv.cycleAlert.tone === 'rose' ? 'rgba(244,63,94,0.08)' : fv.cycleAlert.tone === 'emerald' ? 'rgba(16,185,129,0.08)' : 'rgba(245,158,11,0.08)'}; font-size:12px;">
        <strong>${fv.cycleAlert.label}</strong>：${fv.cycleAlert.advice}
      </div>
    ` : '';

    return `
      <div id="tw-fair-value-card" style="margin-top:10px; padding:10px 12px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
            <span style="font-size:12px; font-weight:700;">💎 台股產業分流公允價</span>
            <span class="pill" style="font-size:11px;">${fv.modelType}</span>
            ${hasCustom ? `<span class="pill pill-blue" style="font-size:10.5px;">自訂參數</span>` : ''}
            ${fv.applicable ? `
              <span class="font-mono" style="font-size:16px; font-weight:800; color:var(--accent-blue);">$${fmtNum(fv.fairValue, 1)}</span>
              <span class="pill ${starPillCls}" style="font-size:11px; font-weight:700;">${fv.starMeta.label} ${fv.starMeta.short}</span>
            ` : `<span class="text-muted" style="font-size:12px;">不適用</span>`}
          </div>
          <div class="text-muted" style="font-size:11.5px;">現價 $${fmtNum(stock.price, 1)}${fmtPriceDate(stock) ? ` (${fmtPriceDate(stock)})` : ''} · ${mosTxt}</div>
        </div>
        <div class="text-muted" style="font-size:11.5px; margin-top:4px;">${fv.reason}</div>
        ${ov.aiRemark ? `<div style="margin-top:6px; padding:5px 8px; border-radius:6px; background:rgba(59,130,246,0.12); color:var(--accent-blue); font-size:11.5px;"><strong>📝 AI 公允價備註：</strong>${escAttr(ov.aiRemark)}</div>` : ''}
        ${cycleBanner}
        ${fv.applicable ? `
          <details style="margin-top:8px; padding:10px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-elevated, rgba(255,255,255,0.02));">
            <summary style="cursor:pointer; font-size:12px; font-weight:700; display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <span>⚙️ 進階手動微調（推薦在「🤖 AI 估值校準」貼上 JSON 自動填參）</span>
              <span class="pill ${hasCustom ? 'pill-emerald' : ''}" style="font-size:11px;">${hasCustom ? '已套用自訂/AI 參數' : '目前為自動推估'}</span>
            </summary>
            <div style="margin-top:8px;">
              <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px;">
                <button type="button" class="btn btn-primary btn-sm" id="btn-tw-fv-save" data-tw-fv-code="${stock.code}">💾 儲存手動微調</button>
                ${hasCustom ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-tw-fv-reset" data-tw-fv-code="${stock.code}">↺ 恢復自動推估</button>` : ''}
              </div>
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(135px, 1fr)); gap:8px; font-size:11.5px;">
                <label style="display:flex; flex-direction:column; gap:3px;">
                  <span>合理 PE (倍)</span>
                  <input type="number" class="form-input font-mono" id="tw-fv-pe" data-tw-fv-code="${stock.code}" inputmode="decimal" min="1" max="80" step="0.5" placeholder="選填" value="${a.fairPe ?? ''}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:3px;">
                  <span>合理 PB (倍)</span>
                  <input type="number" class="form-input font-mono" id="tw-fv-pb" data-tw-fv-code="${stock.code}" inputmode="decimal" min="0.2" max="15" step="0.05" placeholder="選填" value="${a.fairPb ?? ''}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:3px;">
                  <span>前 5 年成長率 (%)</span>
                  <input type="number" class="form-input font-mono" id="tw-fv-growth" data-tw-fv-code="${stock.code}" inputmode="decimal" min="-10" max="25" step="0.5" placeholder="選填" value="${a.growthRatePct ?? ''}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:3px;">
                  <span>折現率 WACC (%)</span>
                  <input type="number" class="form-input font-mono" id="tw-fv-wacc" data-tw-fv-code="${stock.code}" inputmode="decimal" min="6.0" max="15.0" step="0.1" placeholder="選填" value="${a.discountRatePct ?? ''}" />
                </label>
                <label style="display:flex; flex-direction:column; gap:3px; grid-column:1 / -1;">
                  <span>📝 AI 公允價備註 (Remark，純參考不影響公式)</span>
                  <input type="text" class="form-input" id="tw-fv-remark" data-tw-fv-code="${stock.code}" placeholder="例如：AI估 $190-$225（中位數 $208）" value="${escAttr(ov.aiRemark || '')}" />
                </label>
              </div>
            </div>
          </details>
        ` : ''}
      </div>
    `;
  }

  _renderStockInfoMain(state, universe) {
    const stock = universe.find((s) => s.code === this.selectedCode || s.name === this.selectedCode) || universe[0];
    const q8 = (stock.quarters || []).slice(-8);
    const q8Desc = [...q8].reverse();
    const m36 = (stock.monthlyRevenues || []).slice(-36);
    const m12Desc = [...m36.slice(-12)].reverse();

    const landmines = stock.landmines;
    const sixEval = stock.sixEval;
    const disc = GoodStockCore.getDisclosureReminder(stock);
    const growth = GoodStockCore.computeGrowthAnalysis(stock);
    const horizon = this.infoSection === 'target3y' ? 3 : 1;
    const { peBands: resolvedPeBands } = this._getTargetPeBandsForStock(stock);
    const targetData = GoodStockCore.estimateTargetPrices(stock, {
      horizon,
      peBands: resolvedPeBands
    });

    const universeMap = new Map(universe.map((u) => [u.code, u]));
    const listIdx = this.lastScreenerCodes.indexOf(stock.code);
    const hasListNav = listIdx >= 0 && this.lastScreenerCodes.length > 1;
    const prevCode = hasListNav && listIdx > 0 ? this.lastScreenerCodes[listIdx - 1] : null;
    const nextCode = hasListNav && listIdx < this.lastScreenerCodes.length - 1 ? this.lastScreenerCodes[listIdx + 1] : null;
    const recentItems = this.recentCodes
      .map((c) => universeMap.get(c))
      .filter(Boolean)
      .slice(0, 6);

    return `
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <input type="search" class="form-input font-mono" id="gs-stock-search-input" value="${stock.code}" placeholder="代號或名稱 (如 2330)" style="width:142px;" />
            <button class="btn btn-primary btn-sm" id="btn-gs-search-stock">查詢個股</button>
            <button class="btn btn-ghost btn-sm" id="btn-gs-fetch-live" ${this.isFetchingLive ? 'disabled' : ''}>
              ${this.isFetchingLive ? '連線中...' : '即時抓取 FinMind'}
            </button>
          </div>

          <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            ${hasListNav ? `
              <div style="display:inline-flex; align-items:center; gap:4px; padding:3px 6px; border-radius:8px; background:var(--bg-subtle); border:1px solid var(--border-color);">
                <button type="button" class="btn btn-ghost btn-sm" data-gs-step-stock="${prevCode || ''}" ${prevCode ? '' : 'disabled'} style="padding:3px 8px;" title="${prevCode ? `上一檔：${prevCode} ${universeMap.get(prevCode)?.name || ''}` : '已是第一檔'}">
                  ◀ 上一檔
                </button>
                <span class="font-mono text-muted" style="font-size:11.5px; padding:0 4px;">${listIdx + 1} / ${this.lastScreenerCodes.length}</span>
                <button type="button" class="btn btn-ghost btn-sm" data-gs-step-stock="${nextCode || ''}" ${nextCode ? '' : 'disabled'} style="padding:3px 8px;" title="${nextCode ? `下一檔：${nextCode} ${universeMap.get(nextCode)?.name || ''}` : '已是最後一檔'}">
                  下一檔 ▶
                </button>
              </div>
            ` : ''}
            ${recentItems.length ? `
              <div style="display:flex; gap:4px; flex-wrap:wrap; align-items:center;">
                <span class="text-muted" style="font-size:11px;">最近：</span>
                ${recentItems.map((s) => `
                  <button class="btn ${s.code === stock.code ? 'btn-primary' : 'btn-ghost'} btn-sm" data-gs-step-stock="${s.code}" style="padding:3px 7px; font-size:11.5px;">
                    ${s.code} ${s.name}
                  </button>
                `).join('')}
              </div>
            ` : ''}
          </div>
        </div>

        <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:10px; padding:8px 10px; border-radius:8px; background:var(--bg-elevated, rgba(255,255,255,0.03)); font-size:12px;">
          <span class="pill ${stock.priceUpdatedAt ? 'pill-emerald' : ''}">
            🕒 股價更新：${this._formatStockTimestamp(stock.priceUpdatedAt)}
          </span>
          <span class="pill ${disc.revNeedsUpdate ? 'pill-rose' : ''}">
            📅 營收：已收錄 ${disc.latestRevYm} ${disc.revNeedsUpdate ? '· 🔔 新營收可更新' : `· 下次公布 ${disc.nextRevDeadline} (剩 ${disc.revDaysLeft} 天)`}
          </span>
          <span class="pill ${disc.qNeedsUpdate ? 'pill-rose' : ''}">
            📊 季報：已收錄 ${disc.latestQ} ${disc.qNeedsUpdate ? `· 🔔 ${disc.expectedQ} 待更新` : `· 下季 ${disc.nextQ} ${disc.nextQDeadline} 前 (剩 ${disc.qDaysLeft} 天)`}
          </span>
        </div>

        ${this._renderTradeActionBar(stock)}
        ${this._renderTwFairValueBanner(stock)}

        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-top:12px; padding-top:12px; border-top:1px solid var(--border-color);">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span style="font-size:18px; font-weight:800;">${stock.code} ${stock.name}</span>
            <span class="pill">${stock.market} · ${stock.industry}</span>
            <span class="pill ${stock.dataSource === 'finmind-live' ? 'pill-emerald' : ''}">
              ${stock.dataSource === 'finmind-live' ? '✓ FinMind 真實財報' : '預設快取 (點右側即時抓取)'}
            </span>
            <span class="text-muted" style="font-size:12px;">財報:${stock.latestQuarter} ｜ 營收:${stock.latestMonth}</span>
            <span class="pill ${landmines.hitCount === 0 ? 'pill-emerald' : 'pill-rose'}">
              地雷 ${landmines.hitCount}/${landmines.totalCount}
            </span>
            <span class="pill ${isFiniteNum(sixEval.current.avgScore) ? 'pill-emerald' : ''}">
              六大指標 ${fmtFixed(sixEval.current.avgScore, 2)} 分 (${sixEval.current.grade})
            </span>
          </div>
          <div style="display:flex; gap:16px; align-items:baseline; flex-wrap:wrap;">
            <div>
              <span class="text-muted" style="font-size:12px;">收盤價</span>
              <span class="font-mono" style="font-size:18px; font-weight:800; margin-left:4px;">${fmtNum(stock.price, 1)} 元</span>
            </div>
            <div>
              <span class="text-muted" style="font-size:12px;">近四季EPS</span>
              <span class="font-mono" style="font-weight:700; margin-left:4px;">${fmtFixed(stock.ttmEps, 2)} 元 (PE ${stock.pe ?? '-'})</span>
            </div>
            <div>
              <span class="text-muted" style="font-size:12px;">雙箭頭</span>
              <span class="font-mono" style="font-weight:700; margin-left:4px;">${fmtFixed(stock.doubleArrow, 1, '%')}</span>
            </div>
          </div>
        </div>

        <div class="sub-tabs" style="margin-top:10px; margin-bottom:0;">
          <button class="sub-tab ${this.infoSection === 'all' ? 'active' : ''}" data-gs-info-sec="all">全部總覽</button>
          <button class="sub-tab ${this.infoSection === 'timemachine' ? 'active' : ''}" data-gs-info-sec="timemachine">⏳ 時光機驗證</button>
          <button class="sub-tab ${this.infoSection === 'report' ? 'active' : ''}" data-gs-info-sec="report">財報查詢 (8季+36月)</button>
          <button class="sub-tab ${this.infoSection === 'health' ? 'active' : ''}" data-gs-info-sec="health">財務健診 (地雷/六大指標/成長力)</button>
          <button class="sub-tab ${this.infoSection === 'target1y' ? 'active' : ''}" data-gs-info-sec="target1y">推估今年目標價</button>
          <button class="sub-tab ${this.infoSection === 'target3y' ? 'active' : ''}" data-gs-info-sec="target3y">推估三年目標價</button>
        </div>
      </div>

      ${(this.infoSection === 'all' || this.infoSection === 'timemachine') ? this._renderTimeMachineBlock(stock, 'TW') : ''}
      ${(this.infoSection === 'all' || this.infoSection === 'health') ? this._renderHealthCheckBlock(stock, landmines, sixEval, growth) : ''}
      ${(this.infoSection === 'all' || this.infoSection === 'report') ? this._renderFinancialReportBlock(stock, q8, q8Desc, m36, m12Desc) : ''}
      ${(this.infoSection === 'all' || this.infoSection === 'target1y' || this.infoSection === 'target3y') ? this._renderTargetPriceBlock(stock, targetData) : ''}
    `;
  }

  _renderHealthCheckBlock(stock, landmines, sixEval, growth) {
    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div class="card-title">財務健診 — ${stock.code} ${stock.name}</div>
          <div class="sub-tabs" style="margin-bottom:0; border-bottom:none;">
            <button class="sub-tab ${this.healthTab === 'landmines' ? 'active' : ''}" data-gs-health-tab="landmines">財務地雷 (${landmines.hitCount}/7)</button>
            <button class="sub-tab ${this.healthTab === 'six' ? 'active' : ''}" data-gs-health-tab="six">六大指標 (${fmtFixed(sixEval.current.avgScore, 2)}分)</button>
            <button class="sub-tab ${this.healthTab === 'growth' ? 'active' : ''}" data-gs-health-tab="growth">成長力分析 (QoQ/YoY)</button>
          </div>
        </div>

        ${this.healthTab === 'landmines' ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>財務地雷指標</th>
                  <th>狀態</th>
                  <th>說明</th>
                </tr>
              </thead>
              <tbody>
                ${landmines.items.map((item) => `
                  <tr>
                    <td style="font-weight:700;">${item.label}</td>
                    <td>
                      ${item.hit
                        ? '<span class="pill pill-rose">▼ 命中</span>'
                        : '<span class="pill pill-emerald">✓ 正常</span>'}
                    </td>
                    <td>${item.detail}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          ${this._renderSixHistoryCharts(sixEval.monthlySeries || [])}
        ` : ''}

        ${this.healthTab === 'six' ? `
          <div class="grid-kpi" style="margin-bottom:14px;">
            <div class="card">
              <div class="kpi-label">
                <span>當期六大指標總均分 (${sixEval.current.refQuarter})</span>
                <span class="pill ${isFiniteNum(sixEval.current.avgScore) ? 'pill-emerald' : ''}">${sixEval.current.grade}</span>
              </div>
              <div class="kpi-value">${fmtFixed(sixEval.current.avgScore, 2)} <span style="font-size:13px; font-weight:500;">/ 4.00</span></div>
              <div class="kpi-sub">總分 ${sixEval.current.totalScore} / ${sixEval.current.maxTotalScore}</div>
            </div>

            <div class="card">
              <div class="kpi-label">
                <span>與前一個月比較 (${sixEval.prevMonth.refMonth})</span>
                ${this._renderDeltaBadge(sixEval.deltaMoM, 'MoM ')}
              </div>
              <div class="kpi-value" style="font-size:17px;">前月 ${fmtFixed(sixEval.prevMonth.avgScore, 2)} → 當期 ${fmtFixed(sixEval.current.avgScore, 2)}</div>
              <div class="kpi-sub">反映最新月營收對營收成長性之拉動</div>
            </div>

            <div class="card">
              <div class="kpi-label">
                <span>與前一季比較 (${sixEval.prevQuarter.refQuarter})</span>
                ${this._renderDeltaBadge(sixEval.deltaQoQ, 'QoQ ')}
              </div>
              <div class="kpi-value" style="font-size:17px;">前季 ${fmtFixed(sixEval.prevQuarter.avgScore, 2)} → 當期 ${fmtFixed(sixEval.current.avgScore, 2)}</div>
              <div class="kpi-sub">反映最新一季財報整體體質升降</div>
            </div>
          </div>

          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>六大指標項目</th>
                  <th style="text-align:right;">當期得分</th>
                  <th style="text-align:right;">前月得分 (月變化)</th>
                  <th style="text-align:right;">前季得分 (季變化)</th>
                  <th>評分標準與當期數值依據</th>
                </tr>
              </thead>
              <tbody>
                ${sixEval.itemComparisons.map((it) => `
                  <tr>
                    <td style="font-weight:700;">${it.label}</td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">
                      ${!isFiniteNum(it.score) ? '<span class="pill">不評分</span>' : `${Number(it.score).toFixed(1)} 分`}
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      ${!isFiniteNum(it.prevMonthScore) ? '-' : `${Number(it.prevMonthScore).toFixed(1)} ${this._renderDeltaBadge(it.deltaMoM)}`}
                    </td>
                    <td class="font-mono" style="text-align:right;">
                      ${!isFiniteNum(it.prevQuarterScore) ? '-' : `${Number(it.prevQuarterScore).toFixed(1)} ${this._renderDeltaBadge(it.deltaQoQ)}`}
                    </td>
                    <td class="text-muted">${it.reason}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          ${this._renderSixHistoryCharts(sixEval.monthlySeries || [])}
        ` : ''}

        ${this.healthTab === 'growth' ? `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>項目</th>
                  <th style="text-align:right;">最近一季 (${growth.latestQ})</th>
                  <th style="text-align:right;">QoQ (對上一季 ${growth.prevQ})</th>
                  <th style="text-align:right;">YoY (對去年同季 ${growth.prevYearQ})</th>
                </tr>
              </thead>
              <tbody>
                ${growth.rows.map((r) => `
                  <tr>
                    <td style="font-weight:700;">${r.label}</td>
                    <td class="font-mono" style="text-align:right; font-weight:700;">${r.latestVal}</td>
                    <td class="font-mono ${r.qoq >= 0 ? 'text-emerald' : 'text-rose'}" style="text-align:right; font-weight:700;">
                      ${r.qoq >= 0 ? '▲ +' : '▼ '}${r.qoq.toFixed(2)}${r.unit}
                    </td>
                    <td class="font-mono ${r.yoy >= 0 ? 'text-emerald' : 'text-rose'}" style="text-align:right; font-weight:700;">
                      ${r.yoy >= 0 ? '▲ +' : '▼ '}${r.yoy.toFixed(2)}${r.unit}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          ${this._renderSixHistoryCharts(sixEval.monthlySeries || [])}
        ` : ''}
      </div>
    `;
  }

  _renderFinancialReportBlock(stock, q8, q8Desc, m36, m12Desc) {
    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <div class="card-title">最近八季財報 — ${stock.code} ${stock.name}</div>
          <div class="text-muted" style="font-size:12px;">單位：百萬新台幣 / % / 元</div>
        </div>

        <div class="table-wrap" style="margin-bottom:14px;">
          <table class="data-table">
            <thead>
              <tr>
                <th>項目 \\ 季度</th>
                ${q8Desc.map((q) => `<th style="text-align:right;">${q.q}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td style="font-weight:700;">營收年增率</td>
                ${q8Desc.map((q) => `<td class="font-mono ${pctToneClass(q.revYoY)}" style="text-align:right;">${fmtSignedPct(q.revYoY, 2)}</td>`).join('')}
              </tr>
              <tr>
                <td style="font-weight:700;">營業利益率</td>
                ${q8Desc.map((q) => `<td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(q.opMargin, 2, '%')}</td>`).join('')}
              </tr>
              <tr>
                <td style="font-weight:700;">淨利率(歸母)</td>
                ${q8Desc.map((q) => `<td class="font-mono" style="text-align:right;">${fmtFixed(q.netMargin, 2, '%')}</td>`).join('')}
              </tr>
              <tr>
                <td style="font-weight:700;">EPS (元)</td>
                ${q8Desc.map((q) => `<td class="font-mono" style="text-align:right; font-weight:700;">${fmtFixed(q.eps, 2)}</td>`).join('')}
              </tr>
              <tr>
                <td style="font-weight:700;">存貨周轉率</td>
                ${q8Desc.map((q) => `<td class="font-mono" style="text-align:right;">${isFiniteNum(q.invTurnover) ? Number(q.invTurnover).toFixed(2) : '-'}</td>`).join('')}
              </tr>
              <tr>
                <td style="font-weight:700;">自由現金流量(百萬)</td>
                ${q8Desc.map((q) => `<td class="font-mono" style="text-align:right;">${fmtInt(q.fcfM)}</td>`).join('')}
              </tr>
            </tbody>
          </table>
        </div>

        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px;">
          <div style="text-align:center; font-weight:700; margin-bottom:8px; font-size:13px;">八季財報趨勢（柱＝EPS(元) 右軸；藍線＝營業利益率(%)、綠線＝淨利率(%) 左軸）</div>
          ${this._renderSvg8QuarterChart(q8)}
        </div>
      </div>

      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <div class="card-title">最近一年營收 & 三年營收趨勢 — ${stock.code} ${stock.name}</div>
        </div>

        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px; margin-bottom:14px;">
          <div style="text-align:center; font-weight:700; margin-bottom:8px; font-size:13px;">三年（36個月）營收趨勢（藍柱＝當月營收(百萬) 左軸；綠線＝年增率(%) 右軸）</div>
          ${this._renderSvg36MonthRevChart(m36)}
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>月份</th>
                <th style="text-align:right;">當月營收(百萬)</th>
                <th style="text-align:right;">月增率 (MoM)</th>
                <th style="text-align:right;">年增率 (YoY)</th>
                <th style="text-align:right;">累計營收年增率</th>
              </tr>
            </thead>
            <tbody>
              ${m12Desc.map((m) => {
                const mom = Number(m.mom);
                const yoy = Number(m.yoy);
                const cum = Number(m.cumYoY);
                return `
                <tr>
                  <td class="font-mono" style="font-weight:700;">${m.ym || m.month || '-'}</td>
                  <td class="font-mono" style="text-align:right; font-weight:700;">${fmtInt(m.revM)}</td>
                  <td class="font-mono ${isFinite(mom) ? (mom >= 0 ? 'text-emerald' : 'text-rose') : 'text-muted'}" style="text-align:right;">${isFinite(mom) ? `${mom >= 0 ? '+' : ''}${mom.toFixed(2)}%` : '-'}</td>
                  <td class="font-mono ${isFinite(yoy) ? (yoy >= 0 ? 'text-emerald' : 'text-rose') : 'text-muted'}" style="text-align:right; font-weight:700;">${isFinite(yoy) ? `${yoy >= 0 ? '+' : ''}${yoy.toFixed(2)}%` : '-'}</td>
                  <td class="font-mono ${isFinite(cum) ? (cum >= 0 ? 'text-emerald' : 'text-rose') : 'text-muted'}" style="text-align:right;">${isFinite(cum) ? `${cum >= 0 ? '+' : ''}${cum.toFixed(2)}%` : '-'}</td>
                </tr>
              `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderTargetPriceBlock(stock, targetData) {
    const peBands = targetData.peBands;
    const sc = targetData.scenarios;
    const peSourceTag = targetData.peSource === 'custom'
      ? '（使用者自訂 PE）'
      : (targetData.currentPe
          ? `（依目前 PE ${targetData.currentPe}x 動態推估）`
          : '（預設 PE 區間）');

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">股價走勢 vs 目標價（${targetData.horizon === 3 ? '推估三年目標價' : '推估今年目標價'} · 9 條情境目標線） <span style="font-size:12px; font-weight:normal; color:var(--text-muted);">${peSourceTag}</span></div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">
              近四季 EPS ${targetData.ttmEps} 元 ｜ 預估${targetData.horizon}年後 EPS：樂觀 ${sc.optimistic.eps} 元 · 中性 ${sc.neutral.eps} 元 · 悲觀 ${sc.pessimistic.eps} 元
            </div>
          </div>

          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <span class="text-muted" style="font-size:12px;">自訂 PE：</span>
            <input type="number" step="0.1" class="form-input font-mono" id="gs-pe-1" value="${peBands[0]}" style="width:64px; padding:4px 8px;" />
            <input type="number" step="0.1" class="form-input font-mono" id="gs-pe-2" value="${peBands[1]}" style="width:64px; padding:4px 8px;" />
            <input type="number" step="0.1" class="form-input font-mono" id="gs-pe-3" value="${peBands[2]}" style="width:64px; padding:4px 8px;" />
            <button class="btn btn-primary btn-sm" id="btn-gs-apply-pe">套用 PE</button>
            ${this.customPeBands ? '<button class="btn btn-secondary btn-sm" id="btn-gs-reset-pe" style="padding:4px 8px; font-size:11px;">重設為動態</button>' : ''}
          </div>
        </div>

        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px; margin-bottom:12px;">
          ${this._renderSvgTargetPriceChart(stock, targetData)}
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(185px, 1fr)); gap:8px;">
          ${targetData.lines.map((ln) => {
            const diffPct = (((ln.targetPrice - stock.price) / stock.price) * 100).toFixed(1);
            return `
              <div style="background:var(--bg-subtle); border-left:3px solid ${ln.color}; border-radius:6px; padding:8px 10px; display:flex; justify-content:space-between; align-items:center;">
                <div>
                  <div class="text-muted" style="font-size:11.5px;">PE=${ln.pe} ${ln.scenario}</div>
                  <div class="font-mono" style="font-size:15px; font-weight:700;">${fmtInt(ln.targetPrice)} 元</div>
                </div>
                <span class="pill ${Number(diffPct) >= 0 ? 'pill-emerald' : 'pill-rose'}">
                  ${Number(diffPct) >= 0 ? '▲ +' : '▼ '}${diffPct}%
                </span>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  _renderTradeActionBar(stock) {
    const ta = GoodStockCore.evaluateTradeAction(stock);
    const pillCls = ta.tone === 'emerald' ? 'pill-emerald' : ta.tone === 'rose' ? 'pill-rose' : ta.tone === 'amber' ? 'pill-amber' : 'pill-blue';
    const borderCol = ta.tone === 'emerald'
      ? 'rgba(16,185,129,0.35)'
      : ta.tone === 'rose'
        ? 'rgba(244,63,94,0.4)'
        : ta.tone === 'amber'
          ? 'rgba(245,158,11,0.35)'
          : 'rgba(56,189,248,0.3)';
    const dotColor = (st) => (st === 'ok' ? '#10b981' : st === 'risk' ? '#f43f5e' : '#f59e0b');
    const dotIcon = (st) => (st === 'ok' ? '●' : st === 'risk' ? '▲' : '◆');
    return `
      <details style="margin-top:10px; border:1px solid ${borderCol}; border-radius:10px; background:var(--bg-subtle); padding:8px 12px;">
        <summary style="list-style:none; cursor:pointer; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="pill ${pillCls}" style="font-size:12px; font-weight:800; padding:4px 10px;">${ta.label}</span>
            <span style="font-size:12.5px; font-weight:600; color:var(--text-primary);">${ta.summary}</span>
          </div>
          <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
            ${ta.checks.map((c) => `
              <span class="pill" style="font-size:10.5px; padding:2px 7px; border-color:${dotColor(c.status)}55;" title="${c.detail}">
                <span style="color:${dotColor(c.status)}; margin-right:3px;">${dotIcon(c.status)}</span>${c.label}
              </span>
            `).join('')}
            <span class="text-muted" style="font-size:11px; margin-left:4px;">明細 ▾</span>
          </div>
        </summary>
        <div style="margin-top:10px; padding-top:10px; border-top:1px solid var(--border-color); display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; font-size:12px;">
          ${ta.checks.map((c) => `
            <div style="padding:6px 8px; border-radius:6px; background:var(--bg-card); border-left:3px solid ${dotColor(c.status)};">
              <div style="font-weight:700; margin-bottom:2px;">${c.label}</div>
              <div class="text-muted" style="font-size:11.5px;">${c.detail}</div>
            </div>
          `).join('')}
        </div>
        <div class="text-muted" style="font-size:11px; margin-top:8px;">
          ※ 量化規則輔助檢核（非投資建議或獲利保證）；進出場請搭配個人部位控管與風險承受度。
        </div>
      </details>
    `;
  }

  _formatStockTimestamp(ts) {
    if (!ts) return '內建快照';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts).slice(0, 16);
    return d.toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  _formatStockFreshnessMini(stock) {
    const tsText = this._formatStockTimestamp(stock?.priceUpdatedAt);
    const q = stock?.latestQuarter || (Array.isArray(stock?.quarters) && stock.quarters.length ? stock.quarters[stock.quarters.length - 1].q : '-');
    const ym = stock?.latestRevYm || (Array.isArray(stock?.monthlyRevenues) && stock.monthlyRevenues.length ? stock.monthlyRevenues[stock.monthlyRevenues.length - 1].ym : '-');
    const title = `股價更新：${tsText}｜最新財報：${q}｜最新營收：${ym}`;
    const color = stock?.priceUpdatedAt ? 'var(--accent-emerald, #10b981)' : 'var(--text-muted)';
    return `<div style="font-size:10px; color:${color}; line-height:1.25; margin-top:2px; cursor:help;" title="${title}">🕒 ${tsText}</div>`;
  }

  _formatStockFreshnessFull(stock) {
    const tsText = this._formatStockTimestamp(stock?.priceUpdatedAt);
    const q = stock?.latestQuarter || (Array.isArray(stock?.quarters) && stock.quarters.length ? stock.quarters[stock.quarters.length - 1].q : '-');
    const ym = stock?.latestRevYm || (Array.isArray(stock?.monthlyRevenues) && stock.monthlyRevenues.length ? stock.monthlyRevenues[stock.monthlyRevenues.length - 1].ym : '-');
    return `🕒 股價更新：${tsText} · 財報：${q} · 營收：${ym}`;
  }

  _renderPkMain(state, universe) {
    const pk = GoodStockCore.compareDualStocks(state, this.pkCodeA, this.pkCodeB);
    const { stockA, stockB, priceSeries, quarterSeries, revenueSeries } = pk;

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header" style="flex-wrap:wrap; gap:10px;">
          <div class="card-title">雙股 PK 對比 — ① ${stockA.code} ${stockA.name} vs ② ${stockB.code} ${stockB.name}</div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn btn-ghost btn-sm" data-pk-pair="5274,2059">信驊 vs 川湖</button>
            <button class="btn btn-ghost btn-sm" data-pk-pair="3037,8046">欣興 vs 南電</button>
            <button class="btn btn-ghost btn-sm" data-pk-pair="2330,2454">台積電 vs 聯發科</button>
            <button class="btn btn-ghost btn-sm" data-pk-pair="3017,3324">奇鋐 vs 雙鴻</button>
            <button class="btn btn-ghost btn-sm" data-pk-pair="2382,6669">廣達 vs 緯穎</button>
          </div>
        </div>

        <div class="form-grid">
          <div class="form-group">
            <label class="form-label">股票 ① (藍線 / 藍柱)</label>
            <select class="form-select" id="pk-select-a">
              ${universe.map((s) => `<option value="${s.code}" ${s.code === stockA.code ? 'selected' : ''}>${s.code} ${s.name} (${s.industry} · $${s.price})</option>`).join('')}
            </select>
            <div class="text-muted font-mono" style="font-size:11px; margin-top:4px;">${this._formatStockFreshnessFull(stockA)}</div>
          </div>
          <div class="form-group">
            <label class="form-label">股票 ② (橘線 / 橘柱)</label>
            <select class="form-select" id="pk-select-b">
              ${universe.map((s) => `<option value="${s.code}" ${s.code === stockB.code ? 'selected' : ''}>${s.code} ${s.name} (${s.industry} · $${s.price})</option>`).join('')}
            </select>
            <div class="text-muted font-mono" style="font-size:11px; margin-top:4px;">${this._formatStockFreshnessFull(stockB)}</div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <div class="card-title">${stockA.code} ${stockA.name} vs ${stockB.code} ${stockB.name} — 股價與價差對比</div>
        </div>
        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px;">
          ${this._renderSvgPkPriceChart(stockA, stockB, priceSeries)}
        </div>
      </div>

      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <div class="card-title">八季財報趨勢對比（柱＝EPS(元) 右軸；線＝營業利益率(%) 左軸）</div>
        </div>
        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px;">
          ${this._renderSvgPkQuarterChart(stockA, stockB, quarterSeries)}
        </div>
      </div>

      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <div class="card-title">三年營收趨勢對比（柱＝當月營收(百萬) 左軸；線＝營收年增率(%) 右軸）</div>
        </div>
        <div style="background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; padding:12px;">
          ${this._renderSvgPkRevenueChart(stockA, stockB, revenueSeries)}
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">財務六大指標 & 估值正面對決</div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>比較維度</th>
                <th style="text-align:right;">① ${stockA.code} ${stockA.name}</th>
                <th style="text-align:right;">② ${stockB.code} ${stockB.name}</th>
                <th>勝出方</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td style="font-weight:700;">六大指標當期總均分</td>
                <td class="font-mono" style="text-align:right; font-weight:700;">${stockA.sixEval.current.avgScore.toFixed(2)} (${stockA.sixEval.current.grade})</td>
                <td class="font-mono" style="text-align:right; font-weight:700;">${stockB.sixEval.current.avgScore.toFixed(2)} (${stockB.sixEval.current.grade})</td>
                <td>${stockA.sixEval.current.avgScore >= stockB.sixEval.current.avgScore ? stockA.name : stockB.name}</td>
              </tr>
              <tr>
                <td style="font-weight:700;">較前月評分變化 (ΔMoM)</td>
                <td style="text-align:right;">${this._renderDeltaBadge(stockA.sixEval.deltaMoM)}</td>
                <td style="text-align:right;">${this._renderDeltaBadge(stockB.sixEval.deltaMoM)}</td>
                <td>${stockA.sixEval.deltaMoM >= stockB.sixEval.deltaMoM ? stockA.name : stockB.name}</td>
              </tr>
              <tr>
                <td style="font-weight:700;">較前季評分變化 (ΔQoQ)</td>
                <td style="text-align:right;">${this._renderDeltaBadge(stockA.sixEval.deltaQoQ)}</td>
                <td style="text-align:right;">${this._renderDeltaBadge(stockB.sixEval.deltaQoQ)}</td>
                <td>${stockA.sixEval.deltaQoQ >= stockB.sixEval.deltaQoQ ? stockA.name : stockB.name}</td>
              </tr>
              ${stockA.sixEval.current.items.map((itA, idx) => {
                const itB = stockB.sixEval.current.items[idx];
                const sA = itA.score ?? -1;
                const sB = itB.score ?? -1;
                return `
                  <tr>
                    <td>${itA.label}</td>
                    <td class="font-mono" style="text-align:right;">${itA.score !== null ? `${itA.score.toFixed(1)} 分` : '-'}</td>
                    <td class="font-mono" style="text-align:right;">${itB.score !== null ? `${itB.score.toFixed(1)} 分` : '-'}</td>
                    <td>${sA === sB ? '平手' : sA > sB ? stockA.name : stockB.name}</td>
                  </tr>
                `;
              }).join('')}
              <tr>
                <td style="font-weight:700;">財務地雷命中數 (越少越好)</td>
                <td class="font-mono" style="text-align:right;">${stockA.landmines.hitCount} / 7</td>
                <td class="font-mono" style="text-align:right;">${stockB.landmines.hitCount} / 7</td>
                <td>${stockA.landmines.hitCount <= stockB.landmines.hitCount ? stockA.name : stockB.name}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderSvg8QuarterChart(q8) {
    const W = 760, H = 250, padL = 48, padR = 48, padT = 20, padB = 38;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const margins = q8.flatMap((q) => [q.opMargin, q.netMargin]);
    const minM = Math.min(0, Math.floor(Math.min(...margins) / 5) * 5);
    const maxM = Math.max(20, Math.ceil(Math.max(...margins) / 5) * 5 + 5);
    const maxEps = Math.max(5, Math.ceil(Math.max(...q8.map((q) => Math.max(0, q.eps))) * 1.15));

    const xAt = (i) => padL + (i + 0.5) * (plotW / q8.length);
    const yMargin = (v) => padT + plotH - ((v - minM) / Math.max(1, maxM - minM)) * plotH;
    const yEps = (v) => padT + plotH - (Math.max(0, v) / maxEps) * plotH;

    const opPoints = q8.map((q, i) => `${xAt(i)},${yMargin(q.opMargin)}`).join(' ');
    const netPoints = q8.map((q, i) => `${xAt(i)},${yMargin(q.netMargin)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:260px; display:block;">
        ${[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const y = padT + plotH * (1 - t);
          const mVal = (minM + (maxM - minM) * t).toFixed(0);
          const eVal = (maxEps * t).toFixed(1);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-color)" stroke-dasharray="3,3" />
            <text x="${padL - 6}" y="${y + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10">${mVal}%</text>
            <text x="${W - padR + 6}" y="${y + 4}" text-anchor="start" fill="var(--text-muted)" font-size="10">${eVal}元</text>
          `;
        }).join('')}

        ${q8.map((q, i) => {
          const cx = xAt(i);
          const bw = Math.min(36, (plotW / q8.length) * 0.5);
          const yTop = yEps(q.eps);
          const bh = Math.max(2, padT + plotH - yTop);
          return `
            <rect x="${cx - bw / 2}" y="${yTop}" width="${bw}" height="${bh}" fill="var(--accent-blue-soft)" stroke="var(--accent-blue)" stroke-width="1.2" rx="2" />
            <text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10.5">${q.q}</text>
          `;
        }).join('')}

        <polyline fill="none" stroke="var(--accent-blue)" stroke-width="2.4" points="${opPoints}" />
        <polyline fill="none" stroke="var(--accent-emerald)" stroke-width="2.4" points="${netPoints}" />
      </svg>
    `;
  }

  _renderSvg36MonthRevChart(m36) {
    const W = 760, H = 230, padL = 54, padR = 46, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxRev = Math.max(100, ...m36.map((m) => m.revM)) * 1.1;
    const yoys = m36.map((m) => m.yoy);
    const minY = Math.min(-10, Math.floor(Math.min(...yoys) / 10) * 10);
    const maxY = Math.max(40, Math.ceil(Math.max(...yoys) / 10) * 10);

    const xAt = (i) => padL + (i + 0.5) * (plotW / m36.length);
    const yRev = (v) => padT + plotH - (Math.max(0, v) / maxRev) * plotH;
    const yYoY = (v) => padT + plotH - ((v - minY) / Math.max(1, maxY - minY)) * plotH;

    const yoyPoints = m36.map((m, i) => `${xAt(i)},${yYoY(m.yoy)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:240px; display:block;">
        ${[0, 0.5, 1].map((t) => {
          const y = padT + plotH * (1 - t);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-color)" stroke-dasharray="3,3" />
            <text x="${padL - 6}" y="${y + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10">${Math.round(maxRev * t).toLocaleString()}</text>
            <text x="${W - padR + 6}" y="${y + 4}" text-anchor="start" fill="var(--text-muted)" font-size="10">${Math.round(minY + (maxY - minY) * t)}%</text>
          `;
        }).join('')}

        ${m36.map((m, i) => {
          const cx = xAt(i);
          const bw = Math.max(4, (plotW / m36.length) * 0.62);
          const yTop = yRev(m.revM);
          const bh = Math.max(2, padT + plotH - yTop);
          const showLabel = i % 6 === 0 || i === m36.length - 1;
          return `
            <rect x="${cx - bw / 2}" y="${yTop}" width="${bw}" height="${bh}" fill="var(--accent-blue)" opacity="0.45" />
            ${showLabel ? `<text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10">${m.ym}</text>` : ''}
          `;
        }).join('')}

        <polyline fill="none" stroke="var(--accent-emerald)" stroke-width="2" points="${yoyPoints}" />
      </svg>
    `;
  }

  _renderSvgTargetPriceChart(stock, targetData) {
    const W = 780, H = 290, padL = 52, padR = 90, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const prices = stock.monthlyPrices || [];
    const allVals = [
      ...prices.map((p) => p.close),
      ...targetData.lines.map((l) => l.targetPrice)
    ];
    const minP = Math.max(0, Math.floor(Math.min(...allVals) * 0.85));
    const maxP = Math.ceil(Math.max(...allVals) * 1.08);

    const xAt = (i) => padL + (i / Math.max(1, prices.length - 1)) * plotW;
    const yAt = (v) => padT + plotH - ((v - minP) / Math.max(1, maxP - minP)) * plotH;

    const closePoints = prices.map((p, i) => `${xAt(i)},${yAt(p.close)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:300px; display:block;">
        ${[0, 0.25, 0.5, 0.75, 1].map((t) => {
          const v = Math.round(minP + (maxP - minP) * t);
          const y = yAt(v);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-color)" />
            <text x="${padL - 6}" y="${y + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10">${v}</text>
          `;
        }).join('')}

        ${targetData.lines.map((ln) => {
          const y = yAt(ln.targetPrice);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${ln.color}" stroke-width="1.4" stroke-dasharray="5,4" />
            <text x="${W - padR + 4}" y="${y + 3}" fill="${ln.color}" font-size="9.5" font-weight="600">PE${ln.pe}${ln.scenario} ${ln.targetPrice}</text>
          `;
        }).join('')}

        <polyline fill="none" stroke="var(--text-primary)" stroke-width="2.4" points="${closePoints}" />

        ${prices.map((p, i) => (i % 6 === 0 || i === prices.length - 1) ? `
          <text x="${xAt(i)}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10">${p.ym}</text>
        ` : '').join('')}
      </svg>
    `;
  }

  _renderSvgPkPriceChart(stockA, stockB, priceSeries) {
    const W = 780, H = 260, padL = 56, padR = 56, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxSpread = Math.max(50, ...priceSeries.map((p) => Math.abs(p.spread))) * 1.12;
    const maxClose = Math.max(50, ...priceSeries.flatMap((p) => [p.closeA, p.closeB])) * 1.1;

    const xAt = (i) => padL + (i + 0.5) * (plotW / priceSeries.length);
    const ySpread = (v) => padT + plotH - (Math.abs(v) / maxSpread) * plotH;
    const yClose = (v) => padT + plotH - (v / maxClose) * plotH;

    const ptsA = priceSeries.map((p, i) => `${xAt(i)},${yClose(p.closeA)}`).join(' ');
    const ptsB = priceSeries.map((p, i) => `${xAt(i)},${yClose(p.closeB)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:270px; display:block;">
        ${[0, 0.5, 1].map((t) => {
          const y = padT + plotH * (1 - t);
          return `
            <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border-color)" stroke-dasharray="3,3" />
            <text x="${padL - 6}" y="${y + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10">${Math.round(maxSpread * t).toLocaleString()}</text>
            <text x="${W - padR + 6}" y="${y + 4}" text-anchor="start" fill="var(--text-muted)" font-size="10">${Math.round(maxClose * t).toLocaleString()}</text>
          `;
        }).join('')}

        ${priceSeries.map((p, i) => {
          const cx = xAt(i);
          const bw = Math.max(6, (plotW / priceSeries.length) * 0.62);
          const yTop = ySpread(p.spread);
          const bh = Math.max(2, padT + plotH - yTop);
          const isAHigher = p.spread >= 0;
          const fill = isAHigher ? 'var(--accent-emerald-soft)' : 'var(--accent-rose-soft)';
          const stroke = isAHigher ? 'var(--accent-emerald)' : 'var(--accent-rose)';
          const showLabel = i % 5 === 0 || i === priceSeries.length - 1;
          return `
            <rect x="${cx - bw / 2}" y="${yTop}" width="${bw}" height="${bh}" fill="${fill}" stroke="${stroke}" stroke-width="1" />
            ${showLabel ? `<text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10">${p.ym}</text>` : ''}
          `;
        }).join('')}

        <polyline fill="none" stroke="#2563eb" stroke-width="2.4" points="${ptsA}" />
        <polyline fill="none" stroke="#ea580c" stroke-width="2.4" points="${ptsB}" />
      </svg>
    `;
  }

  _renderSvgPkQuarterChart(stockA, stockB, quarterSeries) {
    const W = 760, H = 240, padL = 48, padR = 48, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const allM = quarterSeries.flatMap((q) => [q.opMarginA, q.opMarginB]);
    const minM = Math.min(-5, Math.floor(Math.min(...allM) / 5) * 5);
    const maxM = Math.max(20, Math.ceil(Math.max(...allM) / 5) * 5 + 5);
    const maxE = Math.max(5, ...quarterSeries.flatMap((q) => [Math.max(0, q.epsA), Math.max(0, q.epsB)])) * 1.15;

    const xAt = (i) => padL + (i + 0.5) * (plotW / quarterSeries.length);
    const yM = (v) => padT + plotH - ((v - minM) / Math.max(1, maxM - minM)) * plotH;
    const yE = (v) => padT + plotH - (Math.max(0, v) / maxE) * plotH;

    const opPtsA = quarterSeries.map((q, i) => `${xAt(i)},${yM(q.opMarginA)}`).join(' ');
    const opPtsB = quarterSeries.map((q, i) => `${xAt(i)},${yM(q.opMarginB)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:250px; display:block;">
        ${quarterSeries.map((q, i) => {
          const cx = xAt(i);
          const bw = 15;
          const yEA = yE(q.epsA);
          const yEB = yE(q.epsB);
          return `
            <rect x="${cx - bw - 2}" y="${yEA}" width="${bw}" height="${Math.max(2, padT + plotH - yEA)}" fill="rgba(59,130,246,0.35)" stroke="#3b82f6" />
            <rect x="${cx + 2}" y="${yEB}" width="${bw}" height="${Math.max(2, padT + plotH - yEB)}" fill="rgba(249,115,22,0.35)" stroke="#f97316" />
            <text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10.5">${q.q}</text>
          `;
        }).join('')}

        <polyline fill="none" stroke="#3b82f6" stroke-width="2.4" points="${opPtsA}" />
        <polyline fill="none" stroke="#f97316" stroke-width="2.4" points="${opPtsB}" />
      </svg>
    `;
  }

  _renderSvgPkRevenueChart(stockA, stockB, revenueSeries) {
    const W = 760, H = 230, padL = 54, padR = 48, padT = 18, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxRev = Math.max(100, ...revenueSeries.flatMap((r) => [r.revMA, r.revMB])) * 1.1;
    const allY = revenueSeries.flatMap((r) => [r.yoyA, r.yoyB]);
    const minY = Math.min(-20, Math.floor(Math.min(...allY) / 10) * 10);
    const maxY = Math.max(40, Math.ceil(Math.max(...allY) / 10) * 10);

    const xAt = (i) => padL + (i + 0.5) * (plotW / revenueSeries.length);
    const yRev = (v) => padT + plotH - (Math.max(0, v) / maxRev) * plotH;
    const yYoY = (v) => padT + plotH - ((v - minY) / Math.max(1, maxY - minY)) * plotH;

    const ptsYA = revenueSeries.map((r, i) => `${xAt(i)},${yYoY(r.yoyA)}`).join(' ');
    const ptsYB = revenueSeries.map((r, i) => `${xAt(i)},${yYoY(r.yoyB)}`).join(' ');

    return `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; max-height:240px; display:block;">
        ${revenueSeries.map((r, i) => {
          const cx = xAt(i);
          const bw = 5;
          const yA = yRev(r.revMA);
          const yB = yRev(r.revMB);
          const showLbl = i % 6 === 0 || i === revenueSeries.length - 1;
          return `
            <rect x="${cx - bw}" y="${yA}" width="${bw}" height="${Math.max(2, padT + plotH - yA)}" fill="rgba(59,130,246,0.38)" />
            <rect x="${cx}" y="${yB}" width="${bw}" height="${Math.max(2, padT + plotH - yB)}" fill="rgba(249,115,22,0.38)" />
            ${showLbl ? `<text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" fill="var(--text-secondary)" font-size="10">${r.ym}</text>` : ''}
          `;
        }).join('')}

        <polyline fill="none" stroke="#3b82f6" stroke-width="2" points="${ptsYA}" />
        <polyline fill="none" stroke="#f97316" stroke-width="2" points="${ptsYB}" />
      </svg>
    `;
  }

  _bindEvents(container, state, store, showToast) {
    const rerender = () => this.render(container, store.getState(), store, showToast);

    container.querySelectorAll('[data-gs-market]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = btn.getAttribute('data-gs-market');
        const mkt = raw === 'US' ? 'US' : (raw === 'AI' ? 'AI' : 'TW');
        this.marketTab = mkt;
        if (mkt === 'US') {
          this.twSopInspectCode = null;
          this.mainTab = 'screener';
          this.screenerMode = 'us_sop';
        } else if (mkt === 'TW') {
          this.usSopInspectCode = null;
          if (this.screenerMode === 'us_sop') this.screenerMode = 'sop_guide';
        } else {
          this.twSopInspectCode = null;
          this.usSopInspectCode = null;
        }
        rerender();
      });
    });

    bindAiAdvisorPanel(container, this.aiAdvisorState, {
      state,
      defaultScope: 'goodstock',
      getActiveCalibrations: () => {
        const twCal = GoodStockCore.getActiveSopCalibration();
        const usCal = UsGoodStockCore.getActiveSopCalibration();
        if (!twCal && !usCal) return null;
        return {
          ...(twCal ? { twSop: { savedAt: twCal.savedAt || null, regime: twCal.regime || '', rationale: twCal.rationale || '', params: twCal.params } } : {}),
          ...(usCal ? { usSop: { savedAt: usCal.savedAt || null, regime: usCal.regime || '', rationale: usCal.rationale || '', params: usCal.params } } : {})
        };
      },
      getGoodstockMetrics: () => {
        const twUni = GoodStockCore.getEnrichedUniverse(store.getState());
        const usUni = UsGoodStockCore.getRawStocks();
        const twAcc = GoodStockCore.getMarketSopAccuracy({ horizon: 'T60' });
        const usAcc = UsGoodStockCore.getMarketSopAccuracy({ horizon: 'T60' });
        const twDe = summarizeDualEngineUniverse(twUni, { market: 'TW' });
        const usDe = summarizeDualEngineUniverse(usUni, { market: 'US' });
        const twDiag = buildDualEngineDiagnostics(twUni, { market: 'TW' });
        const usDiag = buildDualEngineDiagnostics(usUni, { market: 'US' });
        return {
          twMarket: {
            universeCount: twUni.length,
            updatedAt: GoodStockCore._universeIndex?.updatedAt || null,
            sopAccuracyT60: twAcc ? {
              evaluatedEvents: twAcc.evaluatedEvents,
              bullishWinRatePct: twAcc.bullishWinRatePct,
              bearishWinRatePct: twAcc.bearishWinRatePct,
              combinedAccuracyPct: twAcc.combinedAccuracyPct
            } : null,
            dualEngine: twDe,
            diagnostics: twDiag
          },
          usMarket: {
            universeCount: usUni.length,
            asOfDate: UsGoodStockCore.getMeta()?.asOfDate || null,
            marketRegime: UsGoodStockCore._universeIndex?.marketRegime?.status || null,
            sopAccuracyT60: usAcc ? {
              evaluatedEvents: usAcc.evaluatedEvents,
              bullishWinRatePct: usAcc.bullishWinRatePct,
              bearishWinRatePct: usAcc.bearishWinRatePct,
              combinedAccuracyPct: usAcc.combinedAccuracyPct
            } : null,
            dualEngine: usDe,
            diagnostics: usDiag
          }
        };
      },
      rerender,
      showToast
    });

    // Dual-Engine Filter Bar buttons (TW & US)
    container.querySelectorAll('[data-de-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mkt = btn.getAttribute('data-de-market') === 'US' ? 'US' : 'TW';
        const val = btn.getAttribute('data-de-filter') || 'ALL';
        if (mkt === 'US') this.usDualEngineFilter = val;
        else this.twDualEngineFilter = val;
        rerender();
      });
    });

    // Dual-Engine AI Qualitative Review Prompt Copy button
    container.querySelectorAll('[data-copy-de-prompt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = btn.getAttribute('data-copy-de-prompt') || '';
        const mkt = btn.getAttribute('data-copy-de-market') === 'US' ? 'US' : 'TW';
        let target = null;
        if (mkt === 'US') {
          target = UsGoodStockCore.getEvaluatedStockByCode(code, this.usSopStyle, this.usFvOverrides[code])
            || UsGoodStockCore.getRawStocks().find((s) => s.code === code)
            || null;
        } else {
          target = GoodStockCore.getEnrichedUniverse(store.getState()).find((s) => String(s.code) === String(code)) || null;
        }
        if (!target) {
          showToast('找不到個股資料，無法產生雙引擎 Prompt', 'error');
          return;
        }
        const prompt = buildDualEngineAiPrompt(target, null, { market: mkt });
        try {
          if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(prompt);
            showToast(`已複製 ${code} 雙引擎 AI 質化複核 Prompt，可直接貼給 AI 執行！`, 'success');
          } else {
            showToast('瀏覽器不支援自動複製，請從開發者工具或 CLI 取得 Prompt', 'warning');
          }
        } catch (_) {
          showToast('剪貼簿權限受限，請重新點擊或使用 CLI 模式', 'warning');
        }
      });
    });

    container.querySelectorAll('[data-gs-main]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.marketTab = 'TW';
        this.mainTab = btn.getAttribute('data-gs-main');
        rerender();
      });
    });

    container.querySelectorAll('[data-gs-screen]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-gs-screen');
        this.mainTab = 'screener';
        this.screenerMode = mode;
        this.marketTab = mode === 'us_sop' ? 'US' : 'TW';
        rerender();
      });
    });

    // Toggle data maintenance drawer
    const maintBtn = container.querySelector('#btn-gs-toggle-maint');
    if (maintBtn) {
      maintBtn.addEventListener('click', () => {
        this.showMaintenancePanel = !this.showMaintenancePanel;
        const panel = container.querySelector('#gs-maintenance-panel');
        if (panel) {
          panel.hidden = !this.showMaintenancePanel;
          maintBtn.setAttribute('aria-expanded', this.showMaintenancePanel ? 'true' : 'false');
          maintBtn.className = `btn ${this.showMaintenancePanel || this.isSyncingAllFinancials || this.isSyncingAllPrices ? 'btn-primary' : 'btn-ghost'} btn-sm`;
          if (!this.isSyncingAllFinancials && !this.isSyncingAllPrices) {
            maintBtn.textContent = `資料更新 ${this.showMaintenancePanel ? '▴' : '▾'}`;
          }
        } else {
          rerender();
        }
      });
    }

    // Toggle advanced filters drawer
    const advBtn = container.querySelector('#btn-toggle-gs-filters');
    if (advBtn) {
      advBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showAdvancedFilters = !this.showAdvancedFilters;
        rerender();
      });
    }

    // Load more pagination button
    container.querySelectorAll('[data-gs-load-more]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-gs-load-more');
        if (mode) {
          const step = 50;
          this.pageLimit[mode] = (this.pageLimit[mode] || step) + step;
          rerender();
        }
      });
    });

    // Universal column sorting across all 5 screeners
    container.querySelectorAll('th[data-gs-sort-mode]').forEach((th) => {
      th.addEventListener('click', () => {
        const mode = th.getAttribute('data-gs-sort-mode');
        const col = th.getAttribute('data-gs-sort-col');
        const def = th.getAttribute('data-gs-sort-def') || 'desc';
        this._toggleSort(mode, col, def);
        rerender();
      });
    });

    // Quick Jump Input in Top Toolbar
    const qJumpBtn = container.querySelector('#btn-gs-quick-jump');
    const qJumpInp = container.querySelector('#gs-quick-jump-input');
    if (qJumpBtn && qJumpInp) {
      const doJump = () => {
        const v = qJumpInp.value.trim();
        if (v) {
          if (this.mainTab === 'screener' && window.NIC_Nav?.pushIntraView) {
            window.NIC_Nav.pushIntraView('goodstock', '選股結果', this.getViewSnapshot().state);
          }
          this.openStockInfo(v, 'all');
          rerender();
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
        }
      };
      qJumpBtn.addEventListener('click', doJump);
      qJumpInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doJump();
      });
    }

    container.querySelectorAll('[data-open-stock]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const code = btn.getAttribute('data-open-stock');
        if (this.mainTab === 'screener' && window.NIC_Nav?.pushIntraView) {
          window.NIC_Nav.pushIntraView('goodstock', '選股結果', this.getViewSnapshot().state);
        }
        this.openStockInfo(code, 'all');
        rerender();
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
      });
    });

    // Sequential Prev/Next & Recent Chips inside Stock Info (keeps back stack pointing to screener)
    container.querySelectorAll('[data-gs-step-stock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-gs-step-stock');
        if (!code) return;
        this.openStockInfo(code, this.infoSection);
        rerender();
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
      });
    });

    container.querySelectorAll('[data-pk-select]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-pk-select');
        if (this.mainTab === 'screener' && window.NIC_Nav?.pushIntraView) {
          window.NIC_Nav.pushIntraView('goodstock', '選股結果', this.getViewSnapshot().state);
        }
        if (this.pkCodeA !== code) {
          this.pkCodeB = this.pkCodeA;
          this.pkCodeA = code;
        }
        this.mainTab = 'pk';
        rerender();
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
      });
    });

    container.querySelectorAll('[data-six-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-six-preset');
        this.activeSixPreset = p === 'RESET' ? null : p;
        this.sixFilters = {
          scope: 'ALL', industry: 'ALL', minAvgScore: 0, maxLandmines: '',
          onlyInflection: false,
          momDeltaMode: 'ALL', qoqDeltaMode: 'ALL', improvedItem: 'ALL',
          minRevScore: 0, minOpScore: 0, minProfitScore: 0, minEpsScore: 0, minInvScore: 0, minFcfScore: 0,
          sortBy: 'avgScore'
        };
        if (p === 'ETF_0050') {
          this.sixFilters.scope = 'ETF_0050';
        } else if (p === 'INFLECTION') {
          this.sixFilters.scope = 'SYNCED_FIN';
          this.sixFilters.onlyInflection = true;
          this.sixFilters.maxLandmines = '1';
          this.tableSort.six_indicators = { col: 'deltaQoQ', dir: 'desc' };
        } else if (p === 'ALL_HIGH') {
          this.sixFilters.minAvgScore = 3.0;
          this.sixFilters.maxLandmines = '1';
        } else if (p === 'MOM_UP') {
          this.sixFilters.momDeltaMode = 'UP';
          this.tableSort.six_indicators = { col: 'deltaMoM', dir: 'desc' };
        } else if (p === 'QOQ_UP') {
          this.sixFilters.qoqDeltaMode = 'UP';
          this.tableSort.six_indicators = { col: 'deltaQoQ', dir: 'desc' };
        } else if (p === 'DUAL_UP') {
          this.sixFilters.minAvgScore = 3.0;
          this.sixFilters.momDeltaMode = 'NON_DEC';
          this.sixFilters.qoqDeltaMode = 'UP';
          this.tableSort.six_indicators = { col: 'deltaQoQ', dir: 'desc' };
        } else if (p === 'MY_HOLDINGS') {
          this.sixFilters.scope = 'HOLDINGS';
        } else if (p === 'WEAKENING') {
          this.sixFilters.momDeltaMode = 'DOWN';
        }
        rerender();
      });
    });

    const bindSelect = (id, targetObj, key, presetKey = null) => {
      const el = container.querySelector(`#${id}`);
      if (el) {
        el.addEventListener('change', () => {
          targetObj[key] = el.value;
          if (presetKey === 'six') this.activeSixPreset = null;
          if (presetKey === 'fin') this.activeFinPreset = null;
          rerender();
        });
      }
    };

    bindSelect('six-scope', this.sixFilters, 'scope', 'six');
    bindSelect('six-industry', this.sixFilters, 'industry', 'six');
    bindSelect('six-min-avg', this.sixFilters, 'minAvgScore', 'six');
    bindSelect('six-max-avg', this.sixFilters, 'maxAvgScore', 'six');
    bindSelect('six-max-landmines', this.sixFilters, 'maxLandmines', 'six');
    bindSelect('six-mom-mode', this.sixFilters, 'momDeltaMode', 'six');
    bindSelect('six-qoq-mode', this.sixFilters, 'qoqDeltaMode', 'six');
    bindSelect('six-improved-item', this.sixFilters, 'improvedItem', 'six');
    bindSelect('six-min-rev', this.sixFilters, 'minRevScore', 'six');
    bindSelect('six-min-op', this.sixFilters, 'minOpScore', 'six');
    bindSelect('six-min-profit', this.sixFilters, 'minProfitScore', 'six');
    bindSelect('six-min-eps', this.sixFilters, 'minEpsScore', 'six');
    bindSelect('six-min-inv', this.sixFilters, 'minInvScore', 'six');
    bindSelect('six-min-fcf', this.sixFilters, 'minFcfScore', 'six');

    bindSelect('strong-min-price', this.strongFilters, 'minPrice');
    bindSelect('strong-min-op', this.strongFilters, 'minOpMargin');
    bindSelect('strong-min-vol', this.strongFilters, 'minVolumeLots');
    bindSelect('strong-c1-days', this.strongFilters, 'cond1Days');
    bindSelect('strong-c1-gain', this.strongFilters, 'cond1GainPct');
    bindSelect('strong-c2-days', this.strongFilters, 'cond2Days');
    bindSelect('strong-c2-prev', this.strongFilters, 'cond2PrevDays');
    bindSelect('strong-c2-surge', this.strongFilters, 'cond2VolSurgePct');
    bindSelect('strong-c3-days', this.strongFilters, 'cond3Days');
    bindSelect('strong-c3-gain', this.strongFilters, 'cond3GainPct');

    const strongApply = container.querySelector('#btn-strong-apply');
    if (strongApply) strongApply.addEventListener('click', () => rerender());

    // 4-Step SOP tab controls
    container.querySelectorAll('[data-sop-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.sopStyle = btn.getAttribute('data-sop-style') || 'golden';
        rerender();
      });
    });

    // US SOP tab controls (isolated from TW)
    container.querySelectorAll('[data-us-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.usSopStyle = btn.getAttribute('data-us-style') || 'compounder';
        this.usSopExpandFocus = false;
        this.usSopInspectCode = null;
        this.pageLimit.us_sop = 50;
        rerender();
      });
    });
    const usSectorSel = container.querySelector('#us-sop-sector');
    if (usSectorSel) {
      usSectorSel.addEventListener('change', (e) => {
        this.usSopSector = e.target.value || 'ALL';
        this.pageLimit.us_sop = 50;
        rerender();
      });
    }
    const usHealthSel = container.querySelector('#us-sop-health');
    if (usHealthSel) {
      usHealthSel.addEventListener('change', (e) => {
        this.usSopHealthFilter = e.target.value || 'ALL';
        this.pageLimit.us_sop = 50;
        rerender();
      });
    }
    const usImpCheck = container.querySelector('#us-sop-only-improving');
    if (usImpCheck) {
      usImpCheck.addEventListener('change', (e) => {
        this.usSopOnlyImproving = Boolean(e.target.checked);
        rerender();
      });
    }
    const usUndervalCheck = container.querySelector('#us-sop-only-undervalued');
    if (usUndervalCheck) {
      usUndervalCheck.addEventListener('change', (e) => {
        this.usSopOnlyUndervalued = Boolean(e.target.checked);
        rerender();
      });
    }
    const usFvSave = container.querySelector('#btn-us-fv-save');
    if (usFvSave) {
      usFvSave.addEventListener('click', () => {
        const code = usFvSave.getAttribute('data-us-fv-code');
        if (!code) return;
        const moatEl = container.querySelector('#us-fv-moat');
        const growthEl = container.querySelector('#us-fv-growth');
        const waccEl = container.querySelector('#us-fv-wacc');
        const remarkEl = container.querySelector('#us-fv-remark');
        const next = {};
        if (moatEl?.value && MOAT_META[moatEl.value]) next.moat = moatEl.value;
        const gVal = Number(growthEl?.value);
        if (Number.isFinite(gVal)) next.growthRatePct = gVal;
        const wVal = Number(waccEl?.value);
        if (Number.isFinite(wVal)) next.discountRatePct = wVal;
        const rmk = String(remarkEl?.value || '').trim();
        if (rmk) next.aiRemark = rmk;
        this.usFvOverrides[code] = next;
        this._saveUsFvOverrides();
        if (showToast) showToast(`💾 已儲存 ${code} 公允價參數並同步更新列表`);
        rerender();
      });
    }
    const usFvReset = container.querySelector('#btn-us-fv-reset');
    if (usFvReset) {
      usFvReset.addEventListener('click', () => {
        const code = usFvReset.getAttribute('data-us-fv-code');
        if (code) {
          delete this.usFvOverrides[code];
          this._saveUsFvOverrides();
          if (showToast) showToast(`↺ 已恢復 ${code} 自動推估參數`);
        }
        rerender();
      });
    }
    const buildPromptByKey = (key) => {
      const [mkt, code] = String(key || '').split(':');
      if (mkt === 'US') {
        const st = UsGoodStockCore.findStockInUniverse(code);
        return st ? buildUsAiValuationPrompt(st, this.usFvOverrides[st.code] || {}) : '';
      }
      const st = GoodStockCore.getEnrichedUniverse(store?.getState ? store.getState() : {}).find((u) => String(u.code) === String(code));
      return st ? GoodStockCore.buildTwAiValuationPrompt(st) : '';
    };
    container.querySelectorAll('[data-ai-copy-prompt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.getAttribute('data-ai-copy-prompt');
        const prompt = buildPromptByKey(key);
        if (!prompt) return;
        try {
          if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(prompt);
            if (showToast) showToast('✅ 已複製 AI 深度估值 Prompt，可直接貼到 Google AI Pro！');
          } else if (showToast) {
            showToast('⚠️ 瀏覽器不支援自動複製，請改用 HTTPS 環境');
          }
        } catch (err) {
          if (showToast) showToast(`⚠️ 複製失敗：${err.message || err}`, 'error');
        }
      });
    });
    container.querySelectorAll('[data-ai-run-val]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.getAttribute('data-ai-run-val');
        const [market, code] = String(key || '').split(':');
        const prompt = buildPromptByKey(key);
        if (!prompt) return;
        this.aiValLoadingKey = key;
        rerender();
        try {
          const data = await GasApiClient.analyzeStockValuation({ market, code, prompt });
          this.aiValCache[key] = data;
          if (showToast) {
            showToast(data.configured === false
              ? 'ℹ️ 尚未設定 GEMINI_API_KEY，已顯示設定說明（可直接改用一鍵複製 Prompt）'
              : `✅ AI 估值診斷完成 (${data.model || 'Gemini'})`);
          }
        } catch (err) {
          if (showToast) showToast(`⚠️ AI 診斷失敗：${err.message || err}`, 'error');
        } finally {
          this.aiValLoadingKey = null;
          rerender();
        }
      });
    });
    container.querySelectorAll('[data-ai-apply-us]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-ai-apply-us');
        const aiRes = this.aiValCache[`US:${code}`];
        if (!code || !aiRes) return;
        const next = { ...(this.usFvOverrides[code] || {}) };
        if (aiRes.moat && MOAT_META[aiRes.moat]) next.moat = aiRes.moat;
        if (isFiniteNum(aiRes.suggestedGrowthPct)) next.growthRatePct = Number(aiRes.suggestedGrowthPct);
        if (isFiniteNum(aiRes.suggestedWaccPct)) next.discountRatePct = Number(aiRes.suggestedWaccPct);
        this.usFvOverrides[code] = next;
        this._saveUsFvOverrides();
        if (showToast) showToast(`✨ 已套用並儲存 AI 建議參數重算 ${code} 公允價`);
        rerender();
      });
    });
    const usRedCheck = container.querySelector('#us-sop-exclude-red');
    if (usRedCheck) {
      usRedCheck.addEventListener('change', (e) => {
        this.usSopExcludeRed = Boolean(e.target.checked);
        rerender();
      });
    }
    const usStrictCheck = container.querySelector('#us-sop-strict-trend');
    if (usStrictCheck) {
      usStrictCheck.addEventListener('change', (e) => {
        this.usSopStrictTrend = Boolean(e.target.checked);
        rerender();
      });
    }
    const usToggleFocus = container.querySelector('#btn-us-toggle-focus');
    if (usToggleFocus) {
      usToggleFocus.addEventListener('click', () => {
        this.usSopExpandFocus = !this.usSopExpandFocus;
        rerender();
      });
    }
    container.querySelectorAll('[data-us-inspect]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-us-inspect');
        this.usSopInspectCode = this.usSopInspectCode === code ? null : code;
        rerender();
      });
    });
    const usCloseInspect = container.querySelector('#btn-us-close-inspect');
    if (usCloseInspect) {
      usCloseInspect.addEventListener('click', () => {
        this.usSopInspectCode = null;
        rerender();
      });
    }
    const usModalBackdrop = container.querySelector('#us-health-modal-backdrop');
    if (usModalBackdrop) {
      usModalBackdrop.addEventListener('click', (e) => {
        if (e.target === usModalBackdrop) {
          this.usSopInspectCode = null;
          rerender();
        }
      });
    }
    container.querySelectorAll('[data-us-inspect-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextCode = btn.getAttribute('data-us-inspect-nav');
        if (nextCode) {
          this.usSopInspectCode = nextCode;
          rerender();
        }
      });
    });
    const usSearchInp = container.querySelector('#us-sop-ticker-search');
    const usSearchBtn = container.querySelector('#btn-us-ticker-search');
    const triggerUsSearch = async () => {
      const q = (usSearchInp?.value || '').trim();
      this.usSopSearchQuery = q;
      if (!q) {
        if (showToast) showToast('請輸入美股代號或公司名稱（如 AMAT、NVDA、RKLB）', 'error');
        return;
      }
      // 1. Try local full 500+ universe or live cache first (instant)
      const localHit = UsGoodStockCore.findStockInUniverse(q);
      if (localHit) {
        this.usSopInspectCode = localHit.code;
        rerender();
        return;
      }
      // 2. Off-index ticker -> fetch live via GAS pure proxy (no Sheet access)
      const sym = q.toUpperCase().replace(/[^A-Z0-9.\-]/g, '').replace(/\./g, '-');
      if (!sym) {
        if (showToast) showToast('請輸入有效的美股英文代號（如 RKLB、PLTR）', 'error');
        return;
      }
      this.isFetchingUsLive = true;
      rerender();
      try {
        const liveData = await GasApiClient.fetchUsStockHealth(sym);
        UsGoodStockCore.cacheLiveStock(liveData);
        this.usSopInspectCode = liveData.code;
        if (showToast) showToast(`✅ 已即時抓取美股 ${liveData.code}（基準日 ${liveData.asOfDate}）`);
      } catch (err) {
        if (showToast) showToast(`⚠️ 查詢 ${sym} 失敗：${err.message || err}`, 'error');
      } finally {
        this.isFetchingUsLive = false;
        rerender();
      }
    };
    if (usSearchBtn) usSearchBtn.addEventListener('click', triggerUsSearch);
    if (usSearchInp) {
      usSearchInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          triggerUsSearch();
        }
      });
    }
    container.querySelectorAll('th[data-us-sort-col]').forEach((th) => {
      th.addEventListener('click', () => {
        const col = th.getAttribute('data-us-sort-col');
        const def = th.getAttribute('data-us-sort-def') || 'desc';
        if (this.usSopSort?.col === col) {
          this.usSopSort.dir = this.usSopSort.dir === 'asc' ? 'desc' : 'asc';
        } else {
          this.usSopSort = { col, dir: def };
        }
        rerender();
      });
    });
    const bindUsReload = (id) => {
      const btn = container.querySelector(`#${id}`);
      if (btn) {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          const idx = await UsGoodStockCore.loadUniverseIndex({ force: true });
          if (showToast) {
            showToast(idx ? `✅ 已重載美股索引（${idx.stocks.length} 檔，基準日 ${idx.asOfDate}）` : '⚠️ 尚未找到 us-universe-index.json，請先執行抓取腳本');
          }
          rerender();
        });
      }
    };
    bindUsReload('btn-us-reload-index');
    bindUsReload('btn-us-reload-index-empty');
    container.querySelectorAll('[data-us-watch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-us-watch');
        const price = Number(btn.getAttribute('data-us-price') || 0);
        if (!code || !store || typeof store.mutate !== 'function') return;
        const sym = String(code).toUpperCase();
        store.mutate('stock.upsertWatchlist', { '代號': sym, '市場': 'US', '公允價格': price }, (s) => {
          if (!Array.isArray(s.stock.watchlist)) s.stock.watchlist = [];
          const hit = s.stock.watchlist.find((w) => String(w['代號'] || '').toUpperCase() === sym);
          if (hit) hit['公允價格'] = String(price);
          else s.stock.watchlist.push({ '代號': sym, '市場': 'US', '公允價格': String(price) });
        });
        if (showToast) showToast(`✅ 已將美股 ${sym} 加入觀察清單`);
      });
    });
    const sopMomCheck = container.querySelector('#sop-req-momentum');
    if (sopMomCheck) {
      sopMomCheck.addEventListener('change', (e) => {
        this.sopRequireMomentum = Boolean(e.target.checked);
        rerender();
      });
    }
    const sopUndervalCheck = container.querySelector('#sop-only-undervalued');
    if (sopUndervalCheck) {
      sopUndervalCheck.addEventListener('change', (e) => {
        this.sopOnlyUndervalued = Boolean(e.target.checked);
        rerender();
      });
    }
    container.querySelectorAll('[data-tw-sop-inspect]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-tw-sop-inspect');
        this.twSopInspectCode = this.twSopInspectCode === code ? null : code;
        rerender();
      });
    });
    const twSopClose = container.querySelector('#btn-tw-sop-close-inspect');
    if (twSopClose) {
      twSopClose.addEventListener('click', () => {
        this.twSopInspectCode = null;
        rerender();
      });
    }
    const twSopBackdrop = container.querySelector('#tw-sop-modal-backdrop');
    if (twSopBackdrop) {
      twSopBackdrop.addEventListener('click', (e) => {
        if (e.target === twSopBackdrop) {
          this.twSopInspectCode = null;
          rerender();
        }
      });
    }
    container.querySelectorAll('[data-tw-sop-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextCode = btn.getAttribute('data-tw-sop-nav');
        if (nextCode) {
          this.twSopInspectCode = nextCode;
          rerender();
        }
      });
    });
    container.querySelectorAll('[data-tw-modal-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.twModalTab = btn.getAttribute('data-tw-modal-tab') || 'fairvalue';
        rerender();
      });
    });
    const twFvSave = container.querySelector('#btn-tw-fv-save');
    if (twFvSave) {
      twFvSave.addEventListener('click', () => {
        const code = twFvSave.getAttribute('data-tw-fv-code');
        if (!code) return;
        const next = {};
        const peEl = container.querySelector('#tw-fv-pe');
        const pbEl = container.querySelector('#tw-fv-pb');
        const gEl = container.querySelector('#tw-fv-growth');
        const wEl = container.querySelector('#tw-fv-wacc');
        const rEl = container.querySelector('#tw-fv-remark');
        if (peEl && peEl.value !== '' && Number.isFinite(Number(peEl.value))) next.fairPe = Number(peEl.value);
        if (pbEl && pbEl.value !== '' && Number.isFinite(Number(pbEl.value))) next.fairPb = Number(pbEl.value);
        if (gEl && gEl.value !== '' && Number.isFinite(Number(gEl.value))) next.growthRatePct = Number(gEl.value);
        if (wEl && wEl.value !== '' && Number.isFinite(Number(wEl.value))) next.discountRatePct = Number(wEl.value);
        const rmk = String(rEl?.value || '').trim();
        if (rmk) next.aiRemark = rmk;
        this.twFvOverrides[code] = next;
        this._saveTwFvOverrides();
        if (showToast) showToast(`💾 已儲存台股 ${code} 公允價參數並同步更新 SOP`);
        rerender();
      });
    }
    const twFvReset = container.querySelector('#btn-tw-fv-reset');
    if (twFvReset) {
      twFvReset.addEventListener('click', () => {
        const code = twFvReset.getAttribute('data-tw-fv-code');
        if (code) {
          delete this.twFvOverrides[code];
          this._saveTwFvOverrides();
          if (showToast) showToast(`↺ 已恢復台股 ${code} 自動推估參數`);
        }
        rerender();
      });
    }
    container.querySelectorAll('[data-sop-watch]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-sop-watch');
        const price = Number(btn.getAttribute('data-sop-price') || 0);
        if (!code || !store || typeof store.mutate !== 'function') return;
        const sym = `${code}.TW`;
        store.mutate('stock.upsertWatchlist', { '代號': sym, '市場': 'TW', '公允價格': price }, (s) => {
          if (!Array.isArray(s.stock.watchlist)) s.stock.watchlist = [];
          const hit = s.stock.watchlist.find((w) => String(w['代號'] || '').toUpperCase() === sym);
          if (hit) hit['公允價格'] = String(price);
          else s.stock.watchlist.push({ '代號': sym, '市場': 'TW', '公允價格': String(price) });
        });
        if (showToast) showToast(`✅ 已將 ${sym} 加入觀察清單`);
      });
    });
    container.querySelectorAll('[data-strong-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-strong-preset');
        if (p === 'DEFAULT') {
          Object.assign(this.strongFilters, {
            minPrice: 50, minOpMargin: 0, minVolumeLots: 100,
            cond1Days: 5, cond1GainPct: 20,
            cond2Days: 3, cond2PrevDays: 10, cond2VolSurgePct: 50,
            cond3Days: '', cond3GainPct: ''
          });
        } else if (p === 'ADVANCED') {
          Object.assign(this.strongFilters, {
            minPrice: 50, minOpMargin: 10, minVolumeLots: 500,
            cond1Days: 5, cond1GainPct: 15,
            cond2Days: 3, cond2PrevDays: 10, cond2VolSurgePct: 80,
            cond3Days: 20, cond3GainPct: 25
          });
        } else if (p === 'CLEAR') {
          Object.assign(this.strongFilters, {
            minPrice: '', minOpMargin: '', minVolumeLots: '',
            cond1Days: '', cond1GainPct: '',
            cond2Days: '', cond2PrevDays: '', cond2VolSurgePct: '',
            cond3Days: '', cond3GainPct: ''
          });
        }
        rerender();
      });
    });

    container.querySelectorAll('[data-fin-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-fin-preset');
        this.activeFinPreset = p === 'CLEAR' ? null : p;
        if (p === 'CLEAR') {
          Object.assign(this.finFilters, {
            minOpMargin: '', maxOpMargin: '', minEps: '', maxEps: '',
            minRevYoY: '', maxRevYoY: '', minCumYoY: '', maxCumYoY: '',
            minDoubleArrow: '', maxDoubleArrow: '', minPrice: '', maxPrice: '', minPe: '', maxPe: ''
          });
        } else if (p === 'DEFAULT') {
          Object.assign(this.finFilters, {
            minOpMargin: 10, minEps: 1, minRevYoY: 20, minCumYoY: 20, minDoubleArrow: '', minPrice: ''
          });
        } else if (p === 'DOUBLE_ARROW') {
          Object.assign(this.finFilters, {
            minOpMargin: 15, minEps: 2, minRevYoY: 25, minCumYoY: 20, minDoubleArrow: 65
          });
          this.tableSort.financial = { col: 'doubleArrow', dir: 'desc' };
        } else if (p === 'HIGH_PRICE') {
          Object.assign(this.finFilters, {
            minOpMargin: 10, minEps: 5, minRevYoY: 15, minCumYoY: 15, minPrice: 1000
          });
          this.tableSort.financial = { col: 'latestOpMargin', dir: 'desc' };
        }
        rerender();
      });
    });

    bindSelect('fin-min-op', this.finFilters, 'minOpMargin', 'fin');
    bindSelect('fin-max-op', this.finFilters, 'maxOpMargin', 'fin');
    bindSelect('fin-min-eps', this.finFilters, 'minEps', 'fin');
    bindSelect('fin-max-eps', this.finFilters, 'maxEps', 'fin');
    bindSelect('fin-min-revyoy', this.finFilters, 'minRevYoY', 'fin');
    bindSelect('fin-max-revyoy', this.finFilters, 'maxRevYoY', 'fin');
    bindSelect('fin-min-arrow', this.finFilters, 'minDoubleArrow', 'fin');
    bindSelect('fin-max-arrow', this.finFilters, 'maxDoubleArrow', 'fin');

    bindSelect('trend-days', this.trendFilters, 'moveDays');
    bindSelect('trend-move-dir', this.trendFilters, 'moveDir');
    bindSelect('trend-move', this.trendFilters, 'movePct');
    bindSelect('trend-breakout-days', this.trendFilters, 'breakoutDays');
    bindSelect('trend-breakout-dir', this.trendFilters, 'breakoutDir');
    bindSelect('trend-ma-filter', this.trendFilters, 'maFilter');

    const trendApply = container.querySelector('#btn-trend-apply');
    if (trendApply) trendApply.addEventListener('click', () => rerender());
    container.querySelectorAll('[data-trend-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-trend-preset');
        if (p === 'DEFAULT') {
          Object.assign(this.trendFilters, {
            moveDays: 20, moveDir: 'UP', movePct: 30,
            breakoutDays: 20, breakoutDir: 'HIGH', maFilter: 'ALL'
          });
        } else if (p === 'CLEAR') {
          Object.assign(this.trendFilters, {
            moveDays: '', moveDir: 'UP', movePct: '',
            breakoutDays: '', breakoutDir: 'HIGH', maFilter: 'ALL'
          });
        }
        rerender();
      });
    });

    bindSelect('nh-rev', this.newHighFilters, 'revHighMonths');
    bindSelect('nh-op', this.newHighFilters, 'opHighQuarters');
    bindSelect('nh-eps', this.newHighFilters, 'epsHighQuarters');
    bindSelect('nh-price', this.newHighFilters, 'priceHighDays');
    bindSelect('nh-vol', this.newHighFilters, 'volHighDays');

    const nhApply = container.querySelector('#btn-nh-apply');
    if (nhApply) nhApply.addEventListener('click', () => rerender());
    container.querySelectorAll('[data-nh-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-nh-preset');
        if (p === 'DEFAULT') {
          Object.assign(this.newHighFilters, {
            revHighMonths: 3, opHighQuarters: 3, epsHighQuarters: 3,
            priceHighDays: 20, volHighDays: 5
          });
        } else if (p === 'CLEAR') {
          Object.assign(this.newHighFilters, {
            revHighMonths: '', opHighQuarters: '', epsHighQuarters: '',
            priceHighDays: '', volHighDays: ''
          });
        }
        rerender();
      });
    });

    container.querySelectorAll('[data-gs-info-sec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.infoSection = btn.getAttribute('data-gs-info-sec');
        rerender();
      });
    });

    // Time Machine controls (shared by TW & US)
    container.querySelectorAll('[data-us-detail-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.usDetailTab = btn.getAttribute('data-us-detail-tab') || 'health';
        rerender();
      });
    });

    container.querySelectorAll('[data-tm-horizon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.tmHorizon = btn.getAttribute('data-tm-horizon') || 'T60';
        rerender();
      });
    });

    const tmBlindBtn = container.querySelector('[data-tm-toggle-blind]');
    if (tmBlindBtn) {
      tmBlindBtn.addEventListener('click', () => {
        this.tmBlindMode = !this.tmBlindMode;
        if (this.tmBlindMode) this.tmRevealedKeys.clear();
        rerender();
      });
    }

    container.querySelectorAll('[data-tm-reveal-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.getAttribute('data-tm-reveal-key');
        if (k === '__ALL__') {
          this.tmBlindMode = false;
          this.tmRevealedKeys.clear();
        } else if (k) {
          this.tmRevealedKeys.add(k);
        }
        rerender();
      });
    });

    // 🤖 AI SOP Parameter Calibration controls (TW / US separated)
    container.querySelectorAll('[data-sop-cal-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mkt = btn.getAttribute('data-sop-cal-toggle') === 'US' ? 'US' : 'TW';
        this.sopCalPanelOpen[mkt] = !this.sopCalPanelOpen[mkt];
        rerender();
      });
    });

    container.querySelectorAll('[data-sop-cal-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mkt = btn.getAttribute('data-sop-cal-copy') === 'US' ? 'US' : 'TW';
        const prompt = mkt === 'US'
          ? UsGoodStockCore.buildSopCalibrationPrompt()
          : GoodStockCore.buildSopCalibrationPrompt();
        try {
          if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(prompt);
            if (showToast) showToast(`✅ 已複製 ${mkt === 'US' ? '美股' : '台股'} AI 參數校準 Prompt，請貼到 AI 對話取得 JSON 後貼回試算！`);
          } else if (showToast) {
            showToast('⚠️ 瀏覽器不支援自動複製，請改用 HTTPS 環境');
          }
        } catch (err) {
          if (showToast) showToast(`⚠️ 複製失敗：${err.message || err}`, 'error');
        }
      });
    });

    container.querySelectorAll('[data-sop-cal-input]').forEach((ta) => {
      ta.addEventListener('input', () => {
        const mkt = ta.getAttribute('data-sop-cal-input') === 'US' ? 'US' : 'TW';
        this.sopCalDraftText[mkt] = ta.value;
      });
    });

    container.querySelectorAll('[data-sop-cal-run]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mkt = btn.getAttribute('data-sop-cal-run') === 'US' ? 'US' : 'TW';
        const ta = container.querySelector(`[data-sop-cal-input="${mkt}"]`);
        const raw = ta ? ta.value : (this.sopCalDraftText[mkt] || '');
        this.sopCalDraftText[mkt] = raw;
        const core = mkt === 'US' ? UsGoodStockCore : GoodStockCore;
        const parsed = core.parseAiSopCalibration(raw);
        if (!parsed.ok) {
          this.sopCalError[mkt] = parsed.error || 'JSON 解析失敗';
          this.sopCalTrial[mkt] = null;
          rerender();
          return;
        }
        this.sopCalError[mkt] = '';
        const compare = core.compareSopParams(parsed.params, { horizon: this.tmHorizon });
        const preview = core.previewSopFilteredStocks(parsed.params, { limit: 30 });
        this.sopCalTrial[mkt] = { parsed, compare, preview };
        this.sopCalPanelOpen[mkt] = true;
        if (showToast) showToast(`🧪 ${mkt === 'US' ? '美股' : '台股'} AI 參數試算完成（判定：${compare.verdict.toUpperCase()}）`);
        rerender();
      });
    });

    container.querySelectorAll('[data-sop-cal-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mkt = btn.getAttribute('data-sop-cal-apply') === 'US' ? 'US' : 'TW';
        const trial = this.sopCalTrial[mkt];
        if (!trial?.parsed?.ok) return;
        const core = mkt === 'US' ? UsGoodStockCore : GoodStockCore;
        core.saveActiveSopCalibration({
          params: trial.parsed.params,
          regime: trial.parsed.regime,
          rationale: trial.parsed.rationale
        });
        this.sopCalTrial[mkt] = null;
        this.sopCalPanelOpen[mkt] = false;
        if (showToast) showToast(`✅ 已正式套用至 ${mkt === 'US' ? '美股' : '台股'} 選股 SOP，候選清單已更新（隨時可一鍵恢復預設）`);
        rerender();
      });
    });

    container.querySelectorAll('[data-sop-cal-reset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mkt = btn.getAttribute('data-sop-cal-reset') === 'US' ? 'US' : 'TW';
        const core = mkt === 'US' ? UsGoodStockCore : GoodStockCore;
        core.resetActiveSopCalibration();
        this.sopCalTrial[mkt] = null;
        this.sopCalError[mkt] = '';
        if (showToast) showToast(`↺ 已恢復 ${mkt === 'US' ? '美股' : '台股'} SOP 預設參數`);
        rerender();
      });
    });

    container.querySelectorAll('[data-sop-cal-list-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [mktRaw, tab] = String(btn.getAttribute('data-sop-cal-list-tab') || '').split(':');
        const mkt = mktRaw === 'US' ? 'US' : 'TW';
        this.sopCalListTab[mkt] = tab || 'bullish';
        rerender();
      });
    });

    // ✨ Per-stock AI Valuation JSON auto-apply controls (TW / US)
    container.querySelectorAll('[data-stock-ai-json-input]').forEach((ta) => {
      ta.addEventListener('input', () => {
        const key = ta.getAttribute('data-stock-ai-json-input');
        if (key) this.stockAiJsonDraft[key] = ta.value;
      });
    });

    container.querySelectorAll('[data-stock-ai-json-apply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-stock-ai-json-apply') || '';
        const [mktRaw, code] = key.split(':');
        const mkt = mktRaw === 'US' ? 'US' : 'TW';
        const ta = container.querySelector(`[data-stock-ai-json-input="${key}"]`);
        const raw = ta ? ta.value : (this.stockAiJsonDraft[key] || '');
        this.stockAiJsonDraft[key] = raw;

        const parsed = parseAiStockValuationResponse(raw, mkt, code);
        if (!parsed.ok) {
          this.stockAiJsonError[key] = parsed.error || 'JSON 解析失敗';
          rerender();
          return;
        }
        this.stockAiJsonError[key] = '';
        if (mkt === 'US') {
          this.usFvOverrides[code] = { ...(this.usFvOverrides[code] || {}), ...parsed.overrides };
          this._saveUsFvOverrides();
        } else {
          this.twFvOverrides[code] = { ...(this.twFvOverrides[code] || {}), ...parsed.overrides };
          this._saveTwFvOverrides();
          if (Array.isArray(parsed.peBands) && parsed.peBands.length === 3) {
            this.customPeBands = parsed.peBands;
          }
          if (parsed.forecastYoY !== null) {
            this.twRevForecastYoYByCode[code] = parsed.forecastYoY;
          }
        }
        this.stockAiJsonDraft[key] = '';
        if (showToast) {
          const clampNote = parsed.clampedFields.length ? `（${parsed.clampedFields.length} 欄已夾限）` : '';
          showToast(`✅ 已自動套用 ${code} AI 估值參數：${parsed.appliedKeys.join(', ')}${clampNote}`);
        }
        rerender();
      });
    });

    container.querySelectorAll('[data-stock-ai-json-reset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-stock-ai-json-reset') || '';
        const [mktRaw, code] = key.split(':');
        if (mktRaw === 'US') {
          delete this.usFvOverrides[code];
          this._saveUsFvOverrides();
        } else {
          delete this.twFvOverrides[code];
          this._saveTwFvOverrides();
          this.customPeBands = null;
          delete this.twRevForecastYoYByCode[code];
        }
        this.stockAiJsonError[key] = '';
        if (showToast) showToast(`↺ 已恢復 ${code} 系統自動推估參數`);
        rerender();
      });
    });

    // TW Monthly Revenue Time Machine controls
    const revCutoffSel = container.querySelector('#tm-tw-rev-cutoff');
    if (revCutoffSel) {
      revCutoffSel.addEventListener('change', () => {
        const code = revCutoffSel.getAttribute('data-code') || this.selectedCode;
        this.twRevCutoffByCode[code] = revCutoffSel.value;
        this.twRevManualByCode[code] = {};
        rerender();
      });
    }

    const revApplyBtn = container.querySelector('#btn-tm-tw-apply-yoy');
    const revYoyInp = container.querySelector('#tm-tw-rev-yoy-inp');
    if (revApplyBtn && revYoyInp) {
      revApplyBtn.addEventListener('click', () => {
        const code = revApplyBtn.getAttribute('data-code') || this.selectedCode;
        const val = Number(revYoyInp.value);
        if (Number.isFinite(val)) {
          this.twRevForecastYoYByCode[code] = val;
          this.twRevManualByCode[code] = {};
          rerender();
        }
      });
    }

    const revClearBtn = container.querySelector('#btn-tm-tw-clear-est');
    if (revClearBtn) {
      revClearBtn.addEventListener('click', () => {
        const code = revClearBtn.getAttribute('data-code') || this.selectedCode;
        delete this.twRevForecastYoYByCode[code];
        this.twRevManualByCode[code] = {};
        rerender();
      });
    }

    container.querySelectorAll('[data-tm-rev-ym]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const code = inp.getAttribute('data-code') || this.selectedCode;
        const ym = inp.getAttribute('data-tm-rev-ym');
        const raw = inp.value.trim();
        if (!this.twRevManualByCode[code]) this.twRevManualByCode[code] = {};
        if (raw === '') {
          delete this.twRevManualByCode[code][ym];
        } else {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 0) {
            this.twRevManualByCode[code][ym] = n;
          }
        }
        rerender();
      });
    });

    container.querySelectorAll('[data-gs-health-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.healthTab = btn.getAttribute('data-gs-health-tab');
        rerender();
      });
    });

    const searchBtn = container.querySelector('#btn-gs-search-stock');
    const searchInput = container.querySelector('#gs-stock-search-input');
    if (searchBtn && searchInput) {
      const doSearch = () => {
        const val = searchInput.value.trim();
        if (val) {
          this.openStockInfo(val, this.infoSection);
          rerender();
        }
      };
      searchBtn.addEventListener('click', doSearch);
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doSearch();
      });
    }

    const liveBtn = container.querySelector('#btn-gs-fetch-live');
    if (liveBtn) {
      liveBtn.addEventListener('click', async () => {
        const code = searchInput && searchInput.value.trim() ? searchInput.value.trim() : this.selectedCode;
        this.isFetchingLive = true;
        rerender();
        try {
          const res = await GoodStockData.fetchLiveFinMindStock(code);
          this.selectedCode = res.stock.code;
          if (showToast) {
            showToast(res.source === 'finmind-live'
              ? `已從 FinMind 更新 ${res.stock.code} ${res.stock.name} 最新收盤價 (${res.stock.price})`
              : `已載入 ${res.stock.code} ${res.stock.name} 內建財報快取 (${res.stock.price})`);
          }
        } catch (err) {
          if (showToast) showToast(`錯誤：${err.message}`);
        } finally {
          this.isFetchingLive = false;
          rerender();
        }
      });
    }

    const syncAllFinBtn = container.querySelector('#btn-gs-sync-all-financials');
    if (syncAllFinBtn) {
      syncAllFinBtn.addEventListener('click', async () => {
        if (this.isSyncingAllFinancials) return;
        // Auto-include any newly added TW stock holdings & watchlist into GoodStockData
        const curState = store.getState();
        const existingCodes = new Set(GoodStockData.getAllStocks().map((s) => s.code));
        const extraTwCodes = new Set();
        for (const r of (curState?.stock?.overview || [])) {
          const c = String(r['代號'] || '').replace(/\.TW$/i, '').trim();
          if (/^\d{4}$/.test(c) && !existingCodes.has(c)) extraTwCodes.add(c);
        }
        for (const w of (curState?.stock?.watchlist || [])) {
          const c = String(w['代號'] || '').replace(/\.TW$/i, '').trim();
          if (/^\d{4}$/.test(c) && !existingCodes.has(c)) extraTwCodes.add(c);
        }
        for (const c of extraTwCodes) {
          const uMatch = GoodStockCore._universeIndex?.stocks?.find((u) => u.code === c);
          GoodStockData.saveCustomStock({
            code: c,
            name: uMatch?.name || c,
            industry: uMatch?.industry || '上市櫃',
            price: uMatch?.price || 0,
            peBands: [12, 16, 20],
            monthlyRevenues: uMatch?.monthlyRevenues || [],
            quarters: [],
            annualDividends: [],
            priceHistory: [],
            inUserPortfolio: true
          });
        }

        const allStocks = GoodStockData.getAllStocks();
        const unsyncedCount = allStocks.filter((s) => s.dataSource !== 'finmind-live').length;
        const onlyUnsynced = unsyncedCount > 0 && unsyncedCount < allStocks.length;
        this.isSyncingAllFinancials = true;
        this.syncFinProgress = { done: 0, total: onlyUnsynced ? unsyncedCount : allStocks.length, successCount: 0, failCount: 0 };
        if (showToast) {
          showToast(`開始從 FinMind 批次抓取 ${this.syncFinProgress.total} 檔真實季報與月營收，請稍候...`);
        }
        rerender();
        try {
          const res = await GoodStockData.syncAllFinMindFinancials((prog) => {
            this.syncFinProgress = prog;
            const btn = container.querySelector('#btn-gs-sync-all-financials');
            if (btn) btn.textContent = `同步財報 (${prog.done}/${prog.total})`;
            const mBtn = container.querySelector('#btn-gs-toggle-maint');
            if (mBtn) mBtn.textContent = `⏳ 財報 ${prog.done}/${prog.total}`;
          }, { onlyUnsynced });
          if (showToast) {
            showToast(res.successCount > 0
              ? `真實財報同步完成！成功 ${res.successCount} 檔${res.failCount > 0 ? `，略過/失敗 ${res.failCount} 檔` : ''}`
              : '無法連線 FinMind API 或已達免費額度上限，請稍後再試');
          }
        } catch (err) {
          if (showToast) showToast(`同步真實財報失敗：${err.message}`);
        } finally {
          this.isSyncingAllFinancials = false;
          this.syncFinProgress = null;
          rerender();
        }
      });
    }

    const syncAllBtn = container.querySelector('#btn-gs-sync-all-prices');
    if (syncAllBtn) {
      syncAllBtn.addEventListener('click', async () => {
        if (this.isSyncingAllPrices) return;
        this.isSyncingAllPrices = true;
        rerender();
        try {
          const res = await GoodStockData.syncAllLatestPrices();
          if (showToast) {
            showToast(res.updatedCount > 0
              ? `已同步證交所最新收盤價（共更新 ${res.updatedCount} 檔）`
              : `目前全股票池 (${GoodStockData.getAllStocks().length} 檔) 已是最新收盤價`);
          }
        } catch (err) {
          if (showToast) showToast(`同步報價失敗：${err.message}`);
        } finally {
          this.isSyncingAllPrices = false;
          rerender();
        }
      });
    }

    const applyPeBtn = container.querySelector('#btn-gs-apply-pe');
    if (applyPeBtn) {
      applyPeBtn.addEventListener('click', () => {
        const p1 = Number(container.querySelector('#gs-pe-1')?.value) || 20;
        const p2 = Number(container.querySelector('#gs-pe-2')?.value) || 30;
        const p3 = Number(container.querySelector('#gs-pe-3')?.value) || 40;
        this.customPeBands = [p1, p2, p3];
        rerender();
      });
    }

    const resetPeBtn = container.querySelector('#btn-gs-reset-pe');
    if (resetPeBtn) {
      resetPeBtn.addEventListener('click', () => {
        this.customPeBands = null;
        rerender();
      });
    }

    container.querySelectorAll('[data-pk-pair]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [a, b] = btn.getAttribute('data-pk-pair').split(',');
        this.pkCodeA = a;
        this.pkCodeB = b;
        rerender();
      });
    });

    const selA = container.querySelector('#pk-select-a');
    const selB = container.querySelector('#pk-select-b');
    if (selA) {
      selA.addEventListener('change', () => {
        this.pkCodeA = selA.value;
        rerender();
      });
    }
    if (selB) {
      selB.addEventListener('change', () => {
        this.pkCodeB = selB.value;
        rerender();
      });
    }

    const reloadUniBtn = container.querySelector('#btn-gs-reload-universe');
    if (reloadUniBtn) {
      reloadUniBtn.addEventListener('click', async () => {
        reloadUniBtn.disabled = true;
        reloadUniBtn.textContent = '⏳ 載入中...';
        const idx = await GoodStockCore.loadUniverseIndex(true);
        if (idx && idx.stocks?.length) {
          showToast(`✅ 已載入全市場索引：${idx.stocks.length} 檔（更新時間：${idx.updatedAt || '最新'}）`);
        } else {
          showToast('⚠️ 尚未產生全市場索引檔，請先點擊「⚡ 觸發全市場更新」跑一次 GitHub Actions');
        }
        rerender();
      });
    }
  }

  _renderSixHistoryCharts(series) {
    if (!Array.isArray(series) || series.length === 0) return '';
    const W = 720;
    const H1 = 210;
    const L = 42, R = 14, T = 16, B = 32;
    const pw = W - L - R;
    const ph = H1 - T - B;
    const n = series.length;
    const step = pw / n;
    const barW = Math.max(12, step * 0.68);
    const scoreColor = (v) => {
      if (v === null || v === undefined || !isFinite(v)) return 'transparent';
      if (v >= 3.8) return '#dc143c';
      if (v >= 2.8) return '#f59e0b';
      if (v >= 1.8) return '#facc15';
      if (v >= 0.8) return '#22c55e';
      return '#64748b';
    };

    const avgSvg = `
      <svg viewBox="0 0 ${W} ${H1}" style="width:100%; height:auto; display:block;">
        ${[0, 1, 2, 3, 4].map((tick) => {
          const y = T + ph - (tick / 4) * ph;
          return `
            <line x1="${L}" y1="${y.toFixed(1)}" x2="${W - R}" y2="${y.toFixed(1)}" stroke="${tick === 3 ? '#dc143c' : 'var(--border)'}" stroke-dasharray="${tick === 3 ? '4 3' : ''}" stroke-width="${tick === 3 ? '1.2' : '1'}" opacity="${tick === 3 ? '0.65' : '0.5'}" />
            <text x="${L - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10">${tick.toFixed(1)}</text>
          `;
        }).join('')}
        ${series.map((pt, i) => {
          const val = Math.max(0, Math.min(4, Number(pt.avgScore) || 0));
          const bh = (val / 4) * ph;
          const x = L + i * step + (step - barW) / 2;
          const y = T + ph - bh;
          const fill = val >= 3.0 ? '#dc143c' : '#22c55e';
          return `
            <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${fill}">
              <title>${pt.label}：平均 ${val.toFixed(2)} 分</title>
            </rect>
            <text x="${(x + barW / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" text-anchor="middle" fill="var(--text-main)" font-size="9.5" font-weight="600">${val.toFixed(1)}</text>
            <text x="${(x + barW / 2).toFixed(1)}" y="${H1 - 10}" text-anchor="middle" fill="var(--text-muted)" font-size="9">${pt.label.slice(2)}</text>
          `;
        }).join('')}
      </svg>
    `;

    const subMetrics = [
      { key: 'revGrowth', label: '營收' },
      { key: 'opMargin', label: '營業利益' },
      { key: 'profitGrowth', label: '稅後淨利' },
      { key: 'eps', label: 'EPS' },
      { key: 'invTurnover', label: '存貨周轉率' },
      { key: 'fcf', label: '自由現金' }
    ];

    const rowH = 56;
    const H2 = subMetrics.length * rowH + 26;
    const L2 = 68;
    const pw2 = W - L2 - R;
    const step2 = pw2 / n;
    const barW2 = Math.max(12, step2 * 0.68);

    const subSvg = `
      <svg viewBox="0 0 ${W} ${H2}" style="width:100%; height:auto; display:block;">
        ${subMetrics.map((m, rIdx) => {
          const top = rIdx * rowH + 8;
          const innerH = rowH - 14;
          const baseLine = top + innerH;
          return `
            <rect x="${L2}" y="${top}" width="${pw2}" height="${innerH}" fill="none" stroke="var(--border)" stroke-width="1" opacity="0.6" />
            <text x="${L2 - 8}" y="${(top + innerH / 2 + 4).toFixed(1)}" text-anchor="end" fill="var(--text-main)" font-size="10.5" font-weight="600">${m.label}</text>
            ${series.map((pt, i) => {
              const raw = pt.byKey ? pt.byKey[m.key] : null;
              if (raw === null || raw === undefined || !isFinite(raw)) return '';
              const val = Math.max(0, Math.min(4, Number(raw)));
              const bh = (val / 4) * (innerH - 4);
              const x = L2 + i * step2 + (step2 - barW2) / 2;
              const y = baseLine - bh;
              return `
                <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW2.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${scoreColor(val)}">
                  <title>${pt.label} ${m.label}：${val} 分</title>
                </rect>
              `;
            }).join('')}
          `;
        }).join('')}
        ${series.map((pt, i) => {
          const x = L2 + i * step2 + step2 / 2;
          return `<text x="${x.toFixed(1)}" y="${H2 - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="9">${pt.label.slice(2)}</text>`;
        }).join('')}
      </svg>
    `;

    return `
      <div style="margin-top:16px; display:flex; flex-direction:column; gap:14px;">
        <div style="padding:12px; border-radius:10px; border:1px solid var(--border); background:var(--bg-elevated, rgba(255,255,255,0.02));">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
            <span style="font-size:13px; font-weight:700;">近 12 個月六大指標平均分走勢 (≥ 3.0 紅柱轉強)</span>
            <span class="text-muted" style="font-size:11px;">紅 ≥ 3.0 ｜ 綠 &lt; 3.0</span>
          </div>
          ${avgSvg}
        </div>
        <div style="padding:12px; border-radius:10px; border:1px solid var(--border); background:var(--bg-elevated, rgba(255,255,255,0.02));">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
            <span style="font-size:13px; font-weight:700;">六大指標分項 12 個月評分細覽 (0 ~ 4 分)</span>
            <span class="text-muted" style="font-size:11px;">4分紅 ｜ 3分橘 ｜ 2分黃 ｜ 1分綠</span>
          </div>
          ${subSvg}
        </div>
      </div>
    `;
  }

  /**
   * ⏳ 時光機驗證區塊（台股 + 美股共用）：
   * 白話對照「財報從幾分進步到幾分 → 股價從多少變到多少 → 0~100 一致性評分」＋ 盲測揭曉模式
   */
  _renderTimeMachineBlock(stock, market = 'TW', opts = {}) {
    if (!stock) return '';
    const isUs = market === 'US';
    const report = isUs
      ? UsGoodStockCore.getTimeMachineReport(stock, { horizon: this.tmHorizon })
      : GoodStockCore.getTimeMachineReport(stock, { horizon: this.tmHorizon });
    const sopAcc = isUs
      ? UsGoodStockCore.getSopAccuracy(stock, { horizon: this.tmHorizon, report })
      : GoodStockCore.getSopAccuracy(stock, { horizon: this.tmHorizon, report });
    const marketAcc = isUs
      ? UsGoodStockCore.getMarketSopAccuracy({ horizon: this.tmHorizon })
      : GoodStockCore.getMarketSopAccuracy({ horizon: this.tmHorizon });
    const sopEventByPeriod = new Map((sopAcc?.events || []).map((e) => [e.period, e]));

    const scoreScale = isUs ? '5.0' : '4.0';
    const pricePrefix = isUs ? '$' : '';
    const priceSuffix = isUs ? '' : ' 元';
    const gradeTone = report.grade.tone === 'emerald'
      ? 'pill-emerald'
      : report.grade.tone === 'rose'
        ? 'pill-rose'
        : report.grade.tone === 'amber'
          ? 'pill-amber'
          : '';

    const wrapStart = opts.embedded
      ? '<div style="display:flex; flex-direction:column; gap:12px;">'
      : '<div class="card" style="margin-bottom:14px;">';
    const wrapEnd = '</div>';

    const nextInfo = report.nextEarnings || null;
    const nextAdvice = report.consistencyScore === null
      ? '歷史資料累積中，公布後可納入追蹤'
      : report.consistencyScore >= 80
        ? '歷史高度一致（基本面主導），本次財報值得重點追蹤'
        : report.consistencyScore >= 55
          ? '歷史中度一致，建議搭配均線趨勢觀察'
          : '歷史低一致性（題材/籌碼主導），財報前後留意波動風險';

    return `
      ${wrapStart}
        <div class="card-header" style="flex-wrap:wrap; gap:8px; ${opts.embedded ? 'padding:0 0 8px 0;' : ''}">
          <div>
            <div class="card-title">⏳ ${stock.code} ${stock.name} 時光機驗證（財報 vs. 股價一致性）</div>
            <div class="text-muted" style="font-size:12px;">
              以「財報公布日」為基準防未來函數，直接對照<strong>財報分數變化</strong>與公布後 <strong>${report.horizon.label}</strong> 實際股價變化。
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            ${HORIZON_OPTIONS.map((h) => `
              <button type="button" class="btn ${this.tmHorizon === h.key ? 'btn-primary' : 'btn-ghost'} btn-sm" data-tm-horizon="${h.key}">
                ${h.short}
              </button>
            `).join('')}
            <button type="button" class="btn ${this.tmBlindMode ? 'btn-primary' : 'btn-ghost'} btn-sm" data-tm-toggle-blind="1">
              ${this.tmBlindMode ? '🙈 盲測中（點擊關閉）' : '🙈 盲測練習模式'}
            </button>
          </div>
        </div>

        <!-- Consistency Score Summary Banner -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin-bottom:12px;">
          <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11.5px; margin-bottom:4px;">財報－股價一致性評分 (0~100)</div>
            <div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap;">
              <span class="font-mono" style="font-size:26px; font-weight:800; color:var(--accent-blue);">
                ${report.consistencyScore !== null ? `${report.consistencyScore} 分` : '—'}
              </span>
              <span class="pill ${gradeTone}" style="font-size:11.5px;">${report.grade.label}</span>
            </div>
            <div class="text-muted" style="font-size:11.5px; margin-top:4px;">${report.grade.desc}</div>
          </div>

          <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color);">
            <div class="text-muted" style="font-size:11.5px; margin-bottom:6px;">歷期四象限分布（有效對照 ${report.validCount} 期）</div>
            <div style="display:flex; flex-wrap:wrap; gap:6px; font-size:12px;">
              <span class="pill pill-emerald">🟢 同向共振 ${report.counts.aligned}</span>
              <span class="pill pill-amber">🟡 尚未反應 ${report.counts.lagging}</span>
              <span class="pill pill-amber">🟠 題材提早 ${report.counts.leading}</span>
              <span class="pill pill-rose">🔴 明顯背離 ${report.counts.divergent}</span>
            </div>
            ${this.tmBlindMode ? `
              <div style="margin-top:8px; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span class="text-muted" style="font-size:11.5px;">盲測模式已遮蔽後續股價，可逐期揭曉或一次展開：</span>
                <button type="button" class="btn btn-primary btn-sm" data-tm-reveal-key="__ALL__">👁️ 全部揭曉未來</button>
              </div>
            ` : ''}
          </div>

          ${nextInfo ? `
            <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid ${nextInfo.isImminent ? 'rgba(244,63,94,0.55)' : 'var(--border-color)'};">
              <div class="text-muted" style="font-size:11.5px; margin-bottom:4px;">📅 下一次財報倒數（${nextInfo.periodLabel}）</div>
              <div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap;">
                <span class="font-mono" style="font-size:18px; font-weight:800; color:${nextInfo.isImminent ? 'var(--accent-rose, #f43f5e)' : 'var(--text-main)'};">
                  ${nextInfo.dateStr || '待公告'}
                </span>
                <span class="pill ${nextInfo.isImminent ? 'pill-rose' : 'pill-amber'}" style="font-size:11px;">
                  ${nextInfo.statusText}
                </span>
              </div>
              ${nextInfo.secondaryText ? `<div class="text-muted" style="font-size:11.5px; margin-top:4px;">${nextInfo.secondaryText}</div>` : ''}
            </div>
          ` : ''}
        </div>

        ${this._renderSopAccuracySummary(sopAcc, marketAcc, isUs)}

        ${!report.hasPriceBacktest ? `
          <div style="padding:10px 12px; border-radius:8px; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.35); font-size:12px; margin-bottom:12px;">
            ℹ️ 本檔目前尚未寫入 3 年歷史事件股價快照（<code>eventBacktest</code>），下方先顯示歷期財報分數軌跡；待執行最新資料更新腳本後即會自動帶入 T+5 / T+20 / T+60 股價對照與一致性評分。
          </div>
        ` : ''}

        <!-- Event Verification Table -->
        <div class="table-wrap">
          <table class="data-table" style="font-size:12.5px;">
            <thead>
              <tr>
                <th>財報期別</th>
                <th>可視公布日</th>
                <th>財報分數變化 (滿分 ${scoreScale})</th>
                <th>SOP 訊號</th>
                <th>公布後 ${report.horizon.short} 股價變化</th>
                ${isUs ? '<th style="text-align:right;">相對 SPY</th>' : ''}
                <th>一致性判定</th>
              </tr>
            </thead>
            <tbody>
              ${nextInfo ? `
                <tr style="background:rgba(59,130,246,0.07);">
                  <td class="font-mono" style="font-weight:700; color:var(--accent-blue);">🔮 ${nextInfo.periodLabel}</td>
                  <td class="font-mono" style="font-weight:700;">${nextInfo.dateStr || '尚未公告'}</td>
                  <td><span class="pill ${nextInfo.isImminent ? 'pill-rose' : ''}" style="font-size:11px;">待公布 · ${nextInfo.statusText}</span></td>
                  <td><span class="pill" style="font-size:11px;">待判定</span></td>
                  <td class="text-muted" style="font-size:12px;">${nextAdvice}</td>
                  ${isUs ? '<td class="font-mono text-muted" style="text-align:right;">—</td>' : ''}
                  <td><span class="pill" style="font-size:11px;">⏳ 即將揭曉</span></td>
                </tr>
              ` : ''}
              ${report.events.length ? report.events.map((ev) => {
                const rowKey = `${market}:${stock.code}:${ev.period}`;
                const isHidden = this.tmBlindMode && !this.tmRevealedKeys.has(rowKey);
                const sopEv = sopEventByPeriod.get(ev.period) || null;
                const sig = sopEv?.sopSignal || { key: 'pending', icon: '—', label: '資料不足', tone: 'muted', desc: '' };
                const sigTone = sig.tone === 'emerald' ? 'pill-emerald' : sig.tone === 'rose' ? 'pill-rose' : '';
                const hitBadge = (!isHidden && sopEv && sopEv.sopHit !== null)
                  ? (sopEv.sopHit
                    ? ' <span class="text-emerald" style="font-size:11px; font-weight:700;">✓命中</span>'
                    : ' <span class="text-rose" style="font-size:11px; font-weight:700;">✗未中</span>')
                  : '';
                const sopCell = `<span class="pill ${sigTone}" title="${sig.desc}" style="font-size:11px;">${sig.icon} ${sig.label}</span>${hitBadge}`;
                const scoreText = (isFiniteNum(ev.prevScore) && isFiniteNum(ev.currScore))
                  ? `<span class="font-mono">${fmtFixed(ev.prevScore, 2)} → <strong>${fmtFixed(ev.currScore, 2)}</strong></span> ${this._renderDeltaBadge(ev.scoreDelta)}`
                  : isFiniteNum(ev.currScore)
                    ? `<span class="font-mono"><strong>${fmtFixed(ev.currScore, 2)}</strong></span> <span class="text-muted" style="font-size:11px;">(首期基準)</span>`
                    : '<span class="text-muted">資料不足</span>';

                const priceText = isHidden
                  ? `<button type="button" class="btn btn-ghost btn-sm" data-tm-reveal-key="${rowKey}">👁️ 揭曉未來股價</button>`
                  : (isFiniteNum(ev.priceT0) && isFiniteNum(ev.priceTarget) && isFiniteNum(ev.priceChangePct))
                    ? `<span class="font-mono">${pricePrefix}${fmtNum(ev.priceT0, 1)} → <strong>${pricePrefix}${fmtNum(ev.priceTarget, 1)}${priceSuffix}</strong></span> <span class="font-mono ${pctToneClass(ev.priceChangePct)}" style="font-weight:700;">(${fmtSignedPct(ev.priceChangePct, 1)})</span>`
                    : isFiniteNum(ev.priceT0)
                      ? `<span class="font-mono">${pricePrefix}${fmtNum(ev.priceT0, 1)}${priceSuffix}</span> <span class="text-muted" style="font-size:11px;">(${report.horizon.short} 未滿)</span>`
                      : '<span class="text-muted">待補歷史股價</span>';

                const qTone = ev.quadrant.tone === 'emerald'
                  ? 'pill-emerald'
                  : ev.quadrant.tone === 'rose'
                    ? 'pill-rose'
                    : ev.quadrant.tone === 'amber'
                      ? 'pill-amber'
                      : '';
                const quadBadge = isHidden
                  ? '<span class="pill">🙈 待揭曉</span>'
                  : `<span class="pill ${qTone}" title="${ev.quadrant.desc}">${ev.quadrant.icon} ${ev.quadrant.label}</span>`;

                return `
                  <tr>
                    <td class="font-mono" style="font-weight:700;">${ev.period}</td>
                    <td class="font-mono text-muted">${ev.announceDate || '—'}</td>
                    <td>${scoreText}</td>
                    <td>${sopCell}</td>
                    <td>${priceText}</td>
                    ${isUs ? `<td class="font-mono ${isHidden ? 'text-muted' : pctToneClass(ev.excessPct)}" style="text-align:right;">${isHidden ? '—' : fmtSignedPct(ev.excessPct, 1)}</td>` : ''}
                    <td>${quadBadge}</td>
                  </tr>
                `;
              }).join('') : `
                <tr><td colspan="${isUs ? 7 : 6}" class="text-muted" style="text-align:center; padding:16px;">目前無足夠歷史財報期別可供驗證。</td></tr>
              `}
            </tbody>
          </table>
        </div>

        ${!isUs ? this._renderTwRevenueTimeMachineBlock(stock) : ''}
      ${wrapEnd}
    `;
  }

  /**
   * 🎯 Render SOP Accuracy Panel (Market Benchmark vs. Single-Stock Fit, TW/US separated)
   */
  _renderSopAccuracySummary(sopAcc, marketAcc, isUs = false) {
    if (!sopAcc && !marketAcc) return '';
    const mktLabel = isUs ? '美股 SOP' : '台股 SOP';
    const fmtRate = (v) => (isFiniteNum(v) ? `${fmtFixed(v, 1)}%` : '—');
    const fmtRet = (v) => (isFiniteNum(v) ? `<span class="font-mono ${pctToneClass(v)}">${fmtSignedPct(v, 1)}</span>` : '<span class="text-muted">—</span>');

    const renderBucketLine = (label, bucket, rateKey, rateLabel) => {
      if (!bucket || bucket.count === 0) {
        return `<div style="display:flex; justify-content:space-between; font-size:12px; padding:3px 0;"><span class="text-muted">${label}</span><span class="text-muted">無觸發樣本</span></div>`;
      }
      const ratePart = rateKey ? `${rateLabel} <strong class="font-mono">${fmtRate(bucket[rateKey])}</strong> · ` : '';
      const excessPart = isFiniteNum(bucket.avgExcessPct) ? ` · 超額 ${fmtRet(bucket.avgExcessPct)}` : '';
      return `
        <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; font-size:12px; padding:3px 0; border-bottom:1px dashed var(--border-color);">
          <span>${label} <span class="text-muted">(${bucket.count}筆)</span></span>
          <span>${ratePart}均報酬 ${fmtRet(bucket.avgRetPct)}${excessPart}</span>
        </div>
      `;
    };

    const mHasData = marketAcc && marketAcc.totalEvents > 0;
    const sHasData = sopAcc && sopAcc.sampleCount > 0;

    return `
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(280px, 1fr)); gap:10px; margin-bottom:12px;">
        <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color);">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px;">
            <span style="font-size:12px; font-weight:700;">🎯 ${mktLabel} 全市場基準 (${marketAcc?.horizon?.short || 'T+60'})</span>
            ${mHasData ? `<span class="pill pill-emerald" style="font-size:11px;">${marketAcc.stocksWithEvents} 檔 · ${marketAcc.totalEvents} 筆事件</span>` : '<span class="pill" style="font-size:11px;">無全市場事件</span>'}
          </div>
          ${mHasData ? `
            <div style="display:flex; align-items:baseline; gap:10px; margin-bottom:6px; flex-wrap:wrap;">
              <span class="font-mono" style="font-size:20px; font-weight:800; color:var(--accent-blue);">
                ${fmtRate(marketAcc.directional?.accuracyPct)}
              </span>
              <span class="text-muted" style="font-size:11.5px;">多空方向總命中率 (${marketAcc.directional.hitCount}/${marketAcc.directional.count})</span>
              ${isFiniteNum(marketAcc.calibrationScore) ? `<span class="pill" style="font-size:11px;">校準分 ${marketAcc.calibrationScore}</span>` : ''}
            </div>
            ${renderBucketLine('🟢 偏多訊號', marketAcc.bullish, 'winRatePct', '勝率')}
            ${renderBucketLine('🔴 偏空警戒', marketAcc.bearish, 'avoidRatePct', '避險')}
            ${renderBucketLine('⚪ 中性對照', marketAcc.neutral, null, '')}
          ` : '<div class="text-muted" style="font-size:12px;">尚未載入含歷史回測事件的市場索引資料。</div>'}
        </div>

        <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color);">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:6px;">
            <span style="font-size:12px; font-weight:700;">📌 本檔個股 SOP 貼合度</span>
            <span class="pill ${sopAcc?.lowConfidence ? 'pill-amber' : 'pill-emerald'}" style="font-size:11px;">
              ${sopAcc?.confidenceLabel || '資料不足'}
            </span>
          </div>
          ${this.tmBlindMode ? `
            <div class="text-muted" style="font-size:12px;">🙈 盲測練習模式已開啟，為避免提前洩漏未來股價報酬，暫時隱藏本檔個股歷史勝率與均報酬；關閉盲測後即可查看。</div>
          ` : sHasData ? `
            <div style="display:flex; align-items:baseline; gap:10px; margin-bottom:6px; flex-wrap:wrap;">
              <span class="font-mono" style="font-size:20px; font-weight:800; color:var(--accent-blue);">
                ${fmtRate(sopAcc.directional?.accuracyPct)}
              </span>
              <span class="text-muted" style="font-size:11.5px;">多空方向命中 (${sopAcc.directional.hitCount}/${sopAcc.directional.count})</span>
            </div>
            ${renderBucketLine('🟢 偏多訊號', sopAcc.bullish, 'winRatePct', '勝率')}
            ${renderBucketLine('🔴 偏空警戒', sopAcc.bearish, 'avoidRatePct', '避險')}
            ${renderBucketLine('⚪ 中性對照', sopAcc.neutral, null, '')}
          ` : '<div class="text-muted" style="font-size:12px;">本檔尚無足夠的財報與後續股價配對樣本。</div>'}
          <div class="text-muted" style="font-size:11px; margin-top:6px;">
            ℹ️ ${sopAcc?.disclaimer || '歷史回測僅反映過去股性貼合度，不代表未來績效。'}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * 🤖 Dedicated per-stock AI Valuation Calibration Tab (First tab in TW/US Modals)
   * Single source of truth: Copy Prompt -> Paste AI JSON -> Auto-update all valuation params!
   */
  _renderStockAiCalibrationTab(stock, market = 'TW') {
    if (!stock) return '';
    const mkt = market === 'US' ? 'US' : 'TW';
    const isUs = mkt === 'US';
    const key = `${mkt}:${stock.code}`;
    const draft = this.stockAiJsonDraft?.[key] || '';
    const errMsg = this.stockAiJsonError?.[key] || '';
    const ov = isUs ? (this.usFvOverrides?.[stock.code] || null) : (this.twFvOverrides?.[stock.code] || null);
    const reasonKeySet = new Set(['buyReasons', 'avoidReasons', 'sellReasons', 'holdReasons', 'aiSummary']);
    const paramEntries = ov ? Object.entries(ov).filter(([k]) => !reasonKeySet.has(k)) : [];
    const hasCustom = Boolean(ov && Object.keys(ov).length > 0);
    const activeSummary = paramEntries.length > 0
      ? paramEntries.map(([k, v]) => `${k}=${v}`).join(' · ')
      : '目前使用系統自動推估參數';
    const summaryText = ov?.aiSummary || ov?.aiRemark || '';
    const hasAnyReasons = Boolean(ov && ['buyReasons', 'avoidReasons', 'sellReasons', 'holdReasons'].some((k) => Array.isArray(ov[k])));
    const renderReasonBox = (title, items, accentColor) => {
      const list = Array.isArray(items) ? items : [];
      return `
        <div style="padding:9px 11px; border-radius:8px; background:var(--bg-card); border:1px solid var(--border-color); border-left:3px solid ${accentColor};">
          <div style="font-size:12px; font-weight:700; margin-bottom:5px;">${title} <span class="text-muted font-mono" style="font-weight:400; font-size:11px;">(${list.length}/3)</span></div>
          ${list.length > 0
            ? `<ul style="margin:0; padding-left:16px; font-size:12px; line-height:1.55;">${list.map((it) => `<li>${escAttr(it)}</li>`).join('')}</ul>`
            : `<div class="text-muted" style="font-size:11.5px;">AI 未發現明確理由（不硬湊）</div>`}
        </div>
      `;
    };

    return `
      <div style="display:flex; flex-direction:column; gap:12px; margin-top:4px;">
        ${this._renderAiValuationSection(mkt, stock)}

        ${(summaryText || hasAnyReasons) ? `
          <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid var(--border-color); display:flex; flex-direction:column; gap:10px;">
            ${summaryText ? `
              <div style="padding:10px 12px; border-radius:8px; background:rgba(59,130,246,0.08); border:1px solid rgba(59,130,246,0.32);">
                <div style="font-size:12.5px; font-weight:700; color:var(--accent-blue); margin-bottom:4px;">🧭 AI 綜合總結與策略操作建議</div>
                <div style="font-size:12.5px; line-height:1.6;">${escAttr(summaryText)}</div>
              </div>
            ` : ''}
            ${hasAnyReasons ? `
              <div>
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
                  <strong style="font-size:12.5px;">⚖️ AI 個股買賣決策評估（2×2 四象限・最多各 3 條）</strong>
                  <span class="text-muted" style="font-size:11px;">空手看買入／不買 · 持股看賣出／續抱</span>
                </div>
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:8px;">
                  ${renderReasonBox('🟢 買入理由', ov.buyReasons, 'var(--accent-emerald, #10b981)')}
                  ${renderReasonBox('🔴 不買理由', ov.avoidReasons, 'var(--accent-rose, #f43f5e)')}
                  ${renderReasonBox('🟠 賣出／減碼理由', ov.sellReasons, 'var(--accent-amber, #f59e0b)')}
                  ${renderReasonBox('🔵 不賣／續抱理由', ov.holdReasons, 'var(--accent-blue, #3b82f6)')}
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}

        <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid ${hasCustom ? 'rgba(16,185,129,0.45)' : 'var(--border-color)'};">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
            <strong style="font-size:12.5px;">✨ 貼上 AI 回覆 JSON → 自動修改本檔所有估值參數</strong>
            <span class="pill ${hasCustom ? 'pill-emerald' : ''}" style="font-size:11px;">${hasCustom ? '✅ 已套用 AI / 自訂參數' : '系統預設推估'}</span>
          </div>
          <div class="text-muted" style="font-size:11.5px; margin-bottom:6px;">
            現行參數：${activeSummary}
          </div>
          <textarea data-stock-ai-json-input="${key}" rows="5" placeholder='${isUs ? '將 AI 回覆整段或 JSON 貼於此處（自動套用 moat / growthRatePct / discountRatePct / aiRemark）...' : '將 AI 回覆整段或 JSON 貼於此處（自動套用 fairPe / fairPb / growthRatePct / discountRatePct / peBands / forecastYoY / aiRemark）...'}' style="width:100%; font-family:var(--font-mono, monospace); font-size:12px; padding:8px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); resize:vertical;">${draft.replace(/</g, '&lt;')}</textarea>
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px;">
            <button type="button" class="btn btn-primary btn-sm" data-stock-ai-json-apply="${key}">✨ 解析並自動套用參數</button>
            ${hasCustom ? `<button type="button" class="btn btn-ghost btn-sm" data-stock-ai-json-reset="${key}">↺ 恢復系統自動推估</button>` : ''}
          </div>
          ${errMsg ? `<div style="margin-top:8px; padding:8px 10px; border-radius:6px; background:rgba(244,63,94,0.12); color:var(--accent-rose, #f43f5e); font-size:12px;">⚠️ ${errMsg}</div>` : ''}
        </div>
      </div>
    `;
  }

  /**
   * 🤖 Render AI SOP Parameter Calibration & Filtered Stock List Preview (TW / US separated)
   */
  _renderAiSopCalibrationBlock(market = 'TW') {
    const mkt = market === 'US' ? 'US' : 'TW';
    const isUs = mkt === 'US';
    const mktLabel = isUs ? '美股 SOP' : '台股 SOP';
    const core = isUs ? UsGoodStockCore : GoodStockCore;
    const activeCal = core.getActiveSopCalibration();
    const isOpen = Boolean(this.sopCalPanelOpen?.[mkt]);
    const trial = this.sopCalTrial?.[mkt] || null;
    const errMsg = this.sopCalError?.[mkt] || '';
    const draft = this.sopCalDraftText?.[mkt] || '';
    const listTab = this.sopCalListTab?.[mkt] || 'bullish';

    const preview = trial?.preview || null;
    const compare = trial?.compare || (isOpen && activeCal ? core.compareSopParams(activeCal.params, { horizon: this.tmHorizon }) : null);

    const fmtRate = (v) => (isFiniteNum(v) ? `${fmtFixed(v, 1)}%` : '—');
    const fmtDelta = (v, suffix = '%') => {
      if (!isFiniteNum(v)) return '<span class="text-muted">—</span>';
      const cls = v > 0 ? 'text-emerald' : v < 0 ? 'text-rose' : 'text-muted';
      return `<span class="font-mono ${cls}">${v > 0 ? '+' : ''}${fmtFixed(v, 1)}${suffix}</span>`;
    };

    const verdictMeta = {
      improved: { label: '✅ 歷史回測優於基準', cls: 'pill-emerald' },
      degraded: { label: '⚠️ 歷史回測弱於基準', cls: 'pill-rose' },
      mixed: { label: '➖ 歷史回測與基準相近', cls: 'pill-amber' },
      insufficient_sample: { label: '⚪ 樣本不足', cls: '' }
    };

    const renderStockPreviewRows = (rows, emptyText) => {
      if (!rows || !rows.length) {
        return `<tr><td colspan="5" class="text-muted" style="text-align:center; padding:12px;">${emptyText}</td></tr>`;
      }
      return rows.map((r) => {
        const diffBadge = r.diffTag === 'added'
          ? '<span class="pill pill-emerald" style="font-size:10.5px;">＋AI 新增</span>'
          : r.diffTag === 'removed'
            ? '<span class="pill pill-rose" style="font-size:10.5px;">－AI 排除</span>'
            : '<span class="pill" style="font-size:10.5px;">維持</span>';
        const scoreCell = isFiniteNum(r.currScore)
          ? `<span class="font-mono"><strong>${fmtFixed(r.currScore, 2)}</strong></span>${isFiniteNum(r.scoreDelta) ? ` <span class="font-mono ${pctToneClass(r.scoreDelta)}" style="font-size:11px;">(${r.scoreDelta > 0 ? '+' : ''}${fmtFixed(r.scoreDelta, 2)})</span>` : ''}`
          : '<span class="text-muted">—</span>';
        return `
          <tr>
            <td class="font-mono" style="font-weight:700;">${r.code}</td>
            <td>${r.name} <span class="text-muted" style="font-size:11px;">${r.sector || ''}</span></td>
            <td class="font-mono">${r.period || '—'}</td>
            <td>${scoreCell}${r.healthColor ? ` <span class="pill" style="font-size:10px;">${r.healthColor}</span>` : ''}</td>
            <td>${diffBadge}</td>
          </tr>
        `;
      }).join('');
    };

    const activeListRows = preview
      ? (listTab === 'removed' ? preview.removedFromBullish : listTab === 'bearish' ? preview.bearishList : preview.bullishList)
      : [];

    return `
      <div style="padding:12px 14px; border-radius:10px; background:var(--bg-subtle); border:1px solid ${activeCal ? 'rgba(16,185,129,0.45)' : 'var(--border-color)'}; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span style="font-size:12.5px; font-weight:700;">🤖 ${mktLabel} AI 參數校準與預覽清單</span>
            ${activeCal
              ? `<span class="pill pill-emerald" style="font-size:11px;">✅ AI 參數已正式套用於下方選股清單${activeCal.regime ? ` · ${activeCal.regime}` : ''}</span>`
              : '<span class="pill" style="font-size:11px;">使用預設固定參數</span>'}
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            <button type="button" class="btn btn-primary btn-sm" data-sop-cal-copy="${mkt}">📋 複製 AI 校準 Prompt</button>
            ${activeCal ? `<button type="button" class="btn btn-ghost btn-sm" data-sop-cal-reset="${mkt}">↺ 恢復預設</button>` : ''}
            <button type="button" class="btn btn-ghost btn-sm" data-sop-cal-toggle="${mkt}">
              ${isOpen ? '▲ 收合校準與清單' : '▼ 展開貼上 JSON / 套用清單'}
            </button>
          </div>
        </div>

        ${activeCal?.rationale ? `
          <div class="text-muted" style="font-size:11.5px; margin-top:6px;">
            💡 現行 AI 校準理由：${activeCal.rationale}
            ${activeCal.updatedAt ? ` <span class="font-mono">(${activeCal.updatedAt.slice(0, 10)})</span>` : ''}
          </div>
        ` : ''}

        ${isOpen ? `
          <div style="margin-top:10px; padding-top:10px; border-top:1px dashed var(--border-color); display:flex; flex-direction:column; gap:10px;">
            <div>
              <div class="text-muted" style="font-size:11.5px; margin-bottom:4px;">
                步驟 1：點上方「複製 AI 校準 Prompt」貼給 Gemini / AI → 步驟 2：將 AI 回覆整段貼於下方執行時光機 A/B 驗證與清單預覽（不影響原選股主清單）：
              </div>
              <textarea data-sop-cal-input="${mkt}" rows="4" placeholder='貼上 AI 回覆的 JSON（例如 {"market":"${mkt}","regime":"...","rationale":"...","params":{...}}）' style="width:100%; font-family:var(--font-mono, monospace); font-size:12px; padding:8px; border-radius:8px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); resize:vertical;">${draft.replace(/</g, '&lt;')}</textarea>
              <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-top:6px;">
                <button type="button" class="btn btn-primary btn-sm" data-sop-cal-run="${mkt}">🧪 時光機 A/B 試算與預覽清單</button>
                ${trial?.parsed?.ok ? `<button type="button" class="btn btn-primary btn-sm" style="background:var(--accent-emerald, #10b981);" data-sop-cal-apply="${mkt}">✅ 確認套用至 ${mktLabel}</button>` : ''}
                ${trial?.parsed?.clampedFields?.length ? `<span class="pill pill-amber" style="font-size:11px;">⚠️ 有 ${trial.parsed.clampedFields.length} 個超界參數已自動夾限至安全護欄內</span>` : ''}
              </div>
              ${errMsg ? `<div style="margin-top:6px; padding:8px 10px; border-radius:6px; background:rgba(244,63,94,0.12); color:var(--accent-rose, #f43f5e); font-size:12px;">⚠️ ${errMsg}</div>` : ''}
            </div>

            ${compare ? `
              <div style="padding:10px 12px; border-radius:8px; background:var(--bg-card); border:1px solid var(--border-color);">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
                  <strong style="font-size:12px;">📊 時光機 A/B 驗證（預設基準 vs. AI 校準參數 · ${compare.horizon.short}）</strong>
                  <span class="pill ${(verdictMeta[compare.verdict] || verdictMeta.mixed).cls}" style="font-size:11px;">
                    ${(verdictMeta[compare.verdict] || verdictMeta.mixed).label}（校準分 ${fmtDelta(compare.delta.calibrationScoreDelta, ' 分')}）
                  </span>
                </div>
                ${trial?.parsed?.rationale ? `<div class="text-muted" style="font-size:11.5px; margin-bottom:6px;">🤖 AI 判定：<strong>${trial.parsed.regime || '—'}</strong> — ${trial.parsed.rationale}</div>` : ''}
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:6px; font-size:11.5px;">
                  <div>多空命中：<strong>${fmtRate(compare.baseline.directional.accuracyPct)}</strong> → <strong>${fmtRate(compare.candidate.directional.accuracyPct)}</strong> (${fmtDelta(compare.delta.directionalAccuracyDelta)})</div>
                  <div>偏多勝率：<strong>${fmtRate(compare.baseline.bullish.winRatePct)}</strong> → <strong>${fmtRate(compare.candidate.bullish.winRatePct)}</strong> (${fmtDelta(compare.delta.bullishWinRateDelta)})</div>
                  <div>偏空避險：<strong>${fmtRate(compare.baseline.bearish.avoidRatePct)}</strong> → <strong>${fmtRate(compare.candidate.bearish.avoidRatePct)}</strong> (${fmtDelta(compare.delta.bearishAvoidRateDelta)})</div>
                  <div>訊號覆蓋：<strong>${fmtRate(compare.baseline.signalCoveragePct)}</strong> → <strong>${fmtRate(compare.candidate.signalCoveragePct)}</strong> (${fmtDelta(compare.delta.signalCoverageDelta)})</div>
                </div>
              </div>
            ` : ''}

            ${preview ? `
              <div style="padding:10px 12px; border-radius:8px; background:var(--bg-card); border:1px solid var(--border-color);">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
                  <div>
                    <strong style="font-size:12px;">📋 套用 AI 參數後的標的清單預覽（共評估 ${preview.counts.evaluated} 檔）</strong>
                    <div class="text-muted" style="font-size:11px;">
                      偏多入選 <strong>${preview.counts.bullishCount}</strong> 檔（＋新增 ${preview.counts.addedBullishCount} / －排除 ${preview.counts.removedBullishCount}）· 偏空警戒 <strong>${preview.counts.bearishCount}</strong> 檔
                    </div>
                  </div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button type="button" class="btn ${listTab === 'bullish' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-sop-cal-list-tab="${mkt}:bullish">🟢 偏多入選 (${preview.counts.bullishCount})</button>
                    <button type="button" class="btn ${listTab === 'removed' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-sop-cal-list-tab="${mkt}:removed">➖ 被排除 (${preview.counts.removedBullishCount})</button>
                    <button type="button" class="btn ${listTab === 'bearish' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-sop-cal-list-tab="${mkt}:bearish">🔴 偏空警戒 (${preview.counts.bearishCount})</button>
                  </div>
                </div>
                <div class="table-wrap" style="max-height:260px; overflow:auto;">
                  <table class="data-table" style="font-size:12px;">
                    <thead>
                      <tr>
                        <th>代號</th>
                        <th>名稱 / 產業</th>
                        <th>最新期別</th>
                        <th>最新財報分數</th>
                        <th>相較預設</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${renderStockPreviewRows(
                        activeListRows,
                        listTab === 'removed' ? '無相較預設被排除的標的。' : listTab === 'bearish' ? '目前無落入偏空警戒的標的。' : '目前無符合偏多門檻的標的。'
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </div>
    `;
  }

  /**
   * ⏳ 台股月營收時光機與剩餘月份預估回推（截斷至指定月份，之後改為可預估）
   */
  _renderTwRevenueTimeMachineBlock(stock) {
    const code = stock.code;
    const cutoffYm = this.twRevCutoffByCode[code] || null;
    const forecastYoY = this.twRevForecastYoYByCode[code];
    const manualForecasts = this.twRevManualByCode[code] || {};

    const revTm = GoodStockCore.getRevenueTimeMachine(stock, cutoffYm, {
      forecastYoYPct: forecastYoY,
      manualForecasts
    });

    if (!revTm.availableCutoffs.length) return '';

    return `
      <div style="margin-top:16px; padding-top:14px; border-top:1px solid var(--border-color);">
        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; padding:10px 12px; border-radius:10px; background:rgba(245,158,11,0.10); border:1px solid rgba(245,158,11,0.30); margin-bottom:10px;">
          <span style="font-weight:700; font-size:13px;">⏱️ 月營收時光機：最新營收公布月份</span>
          <select id="tm-tw-rev-cutoff" data-code="${code}" class="form-input font-mono" style="width:auto; padding:4px 10px;">
            ${revTm.availableCutoffs.map((ym) => `
              <option value="${ym}" ${ym === revTm.cutoffYm ? 'selected' : ''}>${ym.replace('-', '/')}</option>
            `).join('')}
          </select>
          <span class="text-muted" style="font-size:12px;">
            模擬資料只公布到 <strong class="font-mono">${revTm.cutoffYm.replace('-', '/')}</strong>，之後的月份都改成可預估
          </span>
        </div>

        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:10px; font-size:12.5px;">
          <span>預估年增率（今年尚未公布月份）</span>
          <input type="number" step="1" id="tm-tw-rev-yoy-inp" class="form-input font-mono" style="width:82px; padding:4px 8px;" value="${isFiniteNum(forecastYoY) ? forecastYoY : 0}" />
          <span>%</span>
          <button type="button" class="btn btn-primary btn-sm" id="btn-tm-tw-apply-yoy" data-code="${code}">帶入預估</button>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-tm-tw-clear-est" data-code="${code}">清除預估</button>
          <span class="text-muted" style="font-size:11.5px;">= 去年同月營收 × (1 + 預估年增率)，填入下方空格</span>
        </div>

        <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; padding:10px 12px; border-radius:10px; background:var(--bg-subtle); margin-bottom:10px; font-size:12.5px;">
          <div style="display:flex; flex-wrap:wrap; gap:10px; align-items:center;">
            <span>
              <strong>${revTm.prevYear} 全年營收</strong>
              <span class="font-mono" style="color:var(--accent-blue); font-weight:700;">${revTm.prevYearTotalM !== null ? `${fmtInt(revTm.prevYearTotalM)} 百萬` : '資料未齊'}</span>
              ${revTm.prevYearMonthsFound < 12 ? `<span class="text-muted" style="font-size:11px;">(僅收錄 ${revTm.prevYearMonthsFound} 月)</span>` : ''}
            </span>
            <span>
              <strong>${revTm.targetYear}</strong> 已公布 <strong>${revTm.publishedCount}</strong> 個月 + 預估 <strong>${revTm.estimatedCount}</strong> 個月 =
              <span class="font-mono" style="color:var(--accent-blue); font-weight:700;">${fmtInt(revTm.combinedTotalM)} 百萬</span>
              ${revTm.missingCount > 0 ? `<span class="text-muted">（尚有 ${revTm.missingCount} 個月未填）</span>` : ''}
            </span>
          </div>
          <div>
            ${revTm.impliedFullYearYoYPct !== null ? `
              <span class="pill ${revTm.impliedFullYearYoYPct >= 0 ? 'pill-emerald' : 'pill-rose'}" style="font-size:12px; font-weight:700;">
                回推 ${revTm.targetYear} 全年營收年增率：${fmtSignedPct(revTm.impliedFullYearYoYPct, 2)}
              </span>
            ` : `
              <span class="pill" style="font-size:11.5px;">填滿剩餘月份即可回推全年年增率</span>
            `}
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table" style="font-size:12px;">
            <thead>
              <tr>
                <th>月份</th>
                <th style="text-align:right;">當月營收 (百萬)</th>
                <th style="text-align:right;">月增率</th>
                <th style="text-align:right;">年增率</th>
                <th style="text-align:right;">累計營收 (百萬)</th>
                <th style="text-align:right;">累計年增率</th>
              </tr>
            </thead>
            <tbody>
              ${revTm.rows.map((r) => `
                <tr style="${r.isEstimated ? 'background:rgba(59,130,246,0.05);' : ''}">
                  <td class="font-mono" style="font-weight:${r.isEstimated ? '600' : '700'};">
                    ${r.label} ${r.isEstimated ? '<span class="text-muted" style="font-size:11px;">(預估)</span>' : ''}
                  </td>
                  <td style="text-align:right;">
                    ${r.isEstimated ? `
                      <input type="number" step="1" class="form-input font-mono" data-code="${code}" data-tm-rev-ym="${r.ym}" value="${r.revM !== null ? Math.round(r.revM) : ''}" placeholder="百萬" style="width:104px; text-align:right; padding:3px 6px;" />
                    ` : `<span class="font-mono">${fmtInt(r.revM)}</span>`}
                  </td>
                  <td class="font-mono ${pctToneClass(r.mom)}" style="text-align:right;">${fmtSignedPct(r.mom, 2)}</td>
                  <td class="font-mono ${pctToneClass(r.yoy)}" style="text-align:right;">${fmtSignedPct(r.yoy, 2)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtInt(r.cumRevM)}</td>
                  <td class="font-mono ${pctToneClass(r.cumYoY)}" style="text-align:right;">${fmtSignedPct(r.cumYoY, 2)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }
}
