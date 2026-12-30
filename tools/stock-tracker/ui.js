import { StockCore } from './core.js';
import { renderAiAdvisorPanel, bindAiAdvisorPanel } from '../../core/ai-advisor.js';
import { GoodStockCore } from '../goodstock/core.js';
import { UsGoodStockCore } from '../goodstock/us-core.js';
import { analyzePortfolioIntel, buildDataFreshnessStatus, buildRadarTrimPlan } from './portfolio-intel.js';

const toNum = (v, fallback = 0) => {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  const cleaned = String(v).replace(/(?:NT\$|US\$|[$,%\s,])/gi, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
};
const toRatio = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const s = String(v).trim();
  const num = toNum(s, 0);
  return s.includes('%') ? num / 100 : num;
};
const fmtInt = (n) => toNum(n, 0).toLocaleString('zh-TW', { maximumFractionDigits: 0 });
const fmtDec = (n, d = 2) => toNum(n, 0).toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtPct = (n) => `${(toRatio(n) * 100).toFixed(2)}%`;
const escapeHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const NBDC_SHEET_URL = 'https://docs.google.com/spreadsheets/d/18zTY4jjQ8Q1BRmqp_meYS24OOLE0GOkbn_56DWdwQrM/edit';

export class StockTrackerUI {
  constructor() {
    this.activeTab = 'holdings'; // 'holdings' | 'rebalance' | 'watchlist' | 'history'
    this.filterMarket = 'ALL';
    this.filterType = 'ALL';
    this.searchQuery = '';
    this.onlyRedAlerts = false;
    this.radarTrimMode = 'LIVE'; // 'LIVE' | 'YELLOW' | 'RED'
    this._gsPreloadTriggered = false;
    this._lastPortfolioIntel = null;
    this.showAddForm = false;
    this.aiAdvisorState = { scope: 'stock', open: true, maskAmounts: true, draft: '', error: '', activeReport: null };

    // Rebalance state
    this.rebalancePool = '進攻型';
    this.rebalanceCalcMode = 'TOP_DOWN';
    this.rebalanceQuery = '';

    // Unified Trade Records filter state
    this.tradeFilterSide = 'ALL'; // 'ALL' | 'BUY' | 'SELL'
    this.tradeFilterYear = 'ALL';
    this.tradeQuery = '';

    // Lot-level drilldown state
    this.selectedSymbol = null;
    this.selectedLotId = null;
    this.editingLotId = null;
    this.showBuyForSelected = false;
    this.showClosedLots = false;

    // Universal table sorting state
    this.sortState = {
      holdings: { col: 'market', dir: 'desc' },
      lots: { col: 'date', dir: 'desc' },
      rebalance: { col: 'targetPct', dir: 'desc' },
      watchlist: { col: 'gap', dir: 'asc' },
      history: { col: 'date', dir: 'desc' },
      trades: { col: 'date', dir: 'desc' }
    };
  }

  getViewSnapshot() {
    let label = '股票庫存';
    if (this.activeTab === 'holdings' && this.selectedSymbol) label = `${this.selectedSymbol} 庫存`;
    else if (this.activeTab === 'rebalance') label = '權重再平衡';
    else if (this.activeTab === 'watchlist') label = '觀察清單';
    else if (this.activeTab === 'trades') label = '交易紀錄';
    else if (this.activeTab === 'history') label = '進場紀錄';
    return {
      label,
      state: {
        activeTab: this.activeTab,
        filterMarket: this.filterMarket,
        filterType: this.filterType,
        searchQuery: this.searchQuery,
        selectedSymbol: this.selectedSymbol,
        rebalancePool: this.rebalancePool,
        rebalanceCalcMode: this.rebalanceCalcMode,
        rebalanceQuery: this.rebalanceQuery,
        tradeFilterSide: this.tradeFilterSide,
        tradeFilterYear: this.tradeFilterYear,
        tradeQuery: this.tradeQuery
      }
    };
  }

  restoreViewSnapshot(snap) {
    if (!snap) return;
    if (snap.activeTab) this.activeTab = snap.activeTab;
    if (snap.filterMarket !== undefined) this.filterMarket = snap.filterMarket;
    if (snap.filterType !== undefined) this.filterType = snap.filterType;
    if (snap.searchQuery !== undefined) this.searchQuery = snap.searchQuery;
    if (snap.selectedSymbol !== undefined) this.selectedSymbol = snap.selectedSymbol;
    if (snap.rebalancePool) this.rebalancePool = snap.rebalancePool;
    if (snap.rebalanceCalcMode) this.rebalanceCalcMode = snap.rebalanceCalcMode;
    if (snap.rebalanceQuery !== undefined) this.rebalanceQuery = snap.rebalanceQuery;
    if (snap.tradeFilterSide !== undefined) this.tradeFilterSide = snap.tradeFilterSide;
    if (snap.tradeFilterYear !== undefined) this.tradeFilterYear = snap.tradeFilterYear;
    if (snap.tradeQuery !== undefined) this.tradeQuery = snap.tradeQuery;
    this.selectedLotId = null;
    this.editingLotId = null;
    this.showBuyForSelected = false;
    this.showAddForm = false;
  }

  handleEscape() {
    if (this.editingLotId) {
      this.editingLotId = null;
      return true;
    }
    if (this.selectedLotId) {
      this.selectedLotId = null;
      return true;
    }
    if (this.showBuyForSelected) {
      this.showBuyForSelected = false;
      return true;
    }
    if (this.showAddForm) {
      this.showAddForm = false;
      return true;
    }
    if (this.selectedSymbol) {
      this.selectedSymbol = null;
      return true;
    }
    return false;
  }

  _sortHoldingsList(rawHoldings) {
    const holdings = [...(rawHoldings || [])];
    const sortCfg = this.sortState.holdings || { col: 'market', dir: 'desc' };
    const dirMul = sortCfg.dir === 'asc' ? 1 : -1;
    holdings.sort((a, b) => {
      if (sortCfg.col === 'code') return String(a['代號'] || '').localeCompare(String(b['代號'] || '')) * dirMul;
      if (sortCfg.col === 'type') return String(a['類型'] || '').localeCompare(String(b['類型'] || '')) * dirMul;
      if (sortCfg.col === 'shares') return (toNum(a['剩餘股數'], 0) - toNum(b['剩餘股數'], 0)) * dirMul;
      if (sortCfg.col === 'avgCost') return (toNum(a['平均成本(原幣)'], 0) - toNum(b['平均成本(原幣)'], 0)) * dirMul;
      if (sortCfg.col === 'price') return (toNum(a['現價(原幣)'], 0) - toNum(b['現價(原幣)'], 0)) * dirMul;
      if (sortCfg.col === 'pnl') return (toNum(a['未實現(TWD)'], 0) - toNum(b['未實現(TWD)'], 0)) * dirMul;
      if (sortCfg.col === 'roi') return (toRatio(a['報酬率']) - toRatio(b['報酬率'])) * dirMul;
      return (toNum(a['市值(TWD)'], 0) - toNum(b['市值(TWD)'], 0)) * dirMul;
    });
    return holdings;
  }

  _sortTier2Rows(tier2Rows) {
    const sortCfg = this.sortState.rebalance || { col: 'targetPct', dir: 'desc' };
    const dirMul = sortCfg.dir === 'asc' ? 1 : -1;
    return [...(tier2Rows || [])].sort((a, b) => {
      if (sortCfg.col === 'symbol') return String(a.symbol || '').localeCompare(String(b.symbol || '')) * dirMul;
      if (sortCfg.col === 'costTwd') return (a.costTwd - b.costTwd) * dirMul;
      if (sortCfg.col === 'costWeightPct') return (a.costWeightPct - b.costWeightPct) * dirMul;
      if (sortCfg.col === 'marketTwd') return (a.marketTwd - b.marketTwd) * dirMul;
      if (sortCfg.col === 'marketWeightPct') return (a.marketWeightPct - b.marketWeightPct) * dirMul;
      return (a.targetPct - b.targetPct) * dirMul;
    });
  }

  _renderRebDiffBadge(diffPct, targetPct) {
    if (targetPct <= 0 && Math.abs(diffPct) < 0.05) return '<span class="text-muted">-</span>';
    const sign = diffPct > 0 ? '+' : '';
    if (Math.abs(diffPct) < 0.1) {
      return '<span class="pill pill-emerald">0.0% 達標</span>';
    }
    if (!Number.isFinite(Number(diffPct))) return '<span class="text-muted">—</span>';
    const d = Number(diffPct);
    return `<span class="pill">${sign}${d.toFixed(1)}% (${d < 0 ? '不足' : '超標'})</span>`;
  }

  _renderRebActionCell(actionTwd, actionShares, targetPct, currentTwd) {
    if (targetPct <= 0 && currentTwd <= 0) return '<span class="text-muted">-</span>';
    if (Math.abs(actionTwd) < 500) {
      return '<span class="text-emerald" style="font-size:12px; font-weight:600;">✓ 達標</span>';
    }
    const isBuy = actionTwd > 0;
    const absTwd = Math.abs(actionTwd);
    const absShares = actionShares !== undefined ? Math.abs(actionShares) : undefined;
    return `
      <div class="${isBuy ? 'text-emerald' : 'text-rose'} font-mono" style="font-weight:700;">
        ${isBuy ? '▲ 買入' : '▼ 賣出'} $${fmtInt(absTwd)}
      </div>
      ${absShares !== undefined ? `<div class="text-muted font-mono" style="font-size:11px;">約 ${fmtDec(absShares, 1)} 股</div>` : ''}
    `;
  }

  _toggleSort(tableKey, col, defaultDir = 'desc') {
    const cur = this.sortState[tableKey] || { col, dir: defaultDir };
    if (cur.col === col) {
      cur.dir = cur.dir === 'desc' ? 'asc' : 'desc';
    } else {
      cur.col = col;
      cur.dir = defaultDir;
    }
    this.sortState[tableKey] = cur;
  }

  _sortTh(tableKey, col, label, defaultDir = 'desc', align = 'left', extraStyle = '') {
    const cur = this.sortState[tableKey] || {};
    const isAct = cur.col === col;
    const arrow = isAct ? (cur.dir === 'desc' ? '▼' : '▲') : '↕';
    const alignCss = align === 'right' ? 'text-align:right;' : '';
    return `<th class="sortable ${isAct ? 'sort-active' : ''}" data-st-sort-table="${tableKey}" data-st-sort-col="${col}" data-st-sort-def="${defaultDir}" style="${alignCss}${extraStyle}">${label}<span class="sort-indicator">${arrow}</span></th>`;
  }

  render(container, state, store, showToast) {
    // Non-blocking background preload of GoodStock TW & US indices for automatic cross-check & sector exposure
    if (!this._gsPreloadTriggered && typeof window !== 'undefined' && typeof fetch === 'function') {
      this._gsPreloadTriggered = true;
      Promise.allSettled([
        GoodStockCore.loadUniverseIndex(),
        UsGoodStockCore.loadUniverseIndex()
      ]).then(() => {
        if (container && container.isConnected) {
          this.render(container, store.getState(), store, showToast);
        }
      }).catch(() => {});
    }

    const summary = StockCore.getSummary(state);
    this._lastPortfolioIntel = analyzePortfolioIntel(state);
    const options = StockCore.getFormOptions(state);
    const holdings = StockCore.filterHoldings(state, {
      market: this.filterMarket,
      type: this.filterType,
      query: this.searchQuery
    });

    const cfg = store.getConfig();
    this._latestPriceStatusMap = state?.stock?.priceStatusMap || {};
    const updatedTs = state?.stock?.priceUpdatedAt || cfg.lastSyncAt;
    const lastSyncText = updatedTs
      ? new Date(updatedTs).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      : '尚未同步';
    const refreshSum = state?.stock?.lastPriceRefreshSummary || null;
    const refreshBadgeHtml = refreshSum
      ? (() => {
          const failList = Array.isArray(refreshSum.failedSymbols) ? refreshSum.failedSymbols : [];
          const failTitle = failList.length ? `未更新代號：${failList.join(', ')}` : '全部標的皆已成功取得最新報價';
          const pillCls = failList.length === 0 ? 'pill-emerald' : (refreshSum.updatedCount > 0 ? 'pill-amber' : 'pill-rose');
          const failText = failList.length > 0 ? ` · ${failList.length} 檔未更新` : '';
          return `<span class="pill ${pillCls}" style="margin-left:8px; font-size:11px; cursor:help;" title="${failTitle}">上次刷新：${refreshSum.updatedCount}/${refreshSum.totalCount} 檔成功${failText}</span>`;
        })()
      : '';

    container.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
        <div class="text-muted" style="font-size:12px; display:flex; align-items:center; flex-wrap:wrap; gap:4px;">
          <span>最後更新：<strong class="font-mono">${lastSyncText}</strong>${state?.stock?.priceUpdatedAt ? '（已套用 FinMind 最新收盤價）' : '（Google Sheets 快照）'}</span>
          ${refreshBadgeHtml}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-force-refresh-prices">
          🔄 強制刷新現價
        </button>
      </div>

      <!-- Clean Minimalist KPI Cards -->
      <div class="grid-kpi">
        <div class="card">
          <div class="kpi-label">
            <span>總持倉市值 (TWD)</span>
            <span class="pill">${summary.holdingCount} 檔</span>
          </div>
          <div class="kpi-value mask-amount">$${fmtInt(summary.totalMarketTwd)}</div>
          <div class="kpi-sub mask-amount">總投入成本 $${fmtInt(summary.totalCostTwd)}</div>
        </div>

        <div class="card">
          <div class="kpi-label">
            <span>未實現總損益</span>
            <span class="pill ${summary.unrealizedTwd >= 0 ? 'pill-emerald' : 'pill-rose'}">
              ${summary.unrealizedTwd >= 0 ? '▲ ' : '▼ '}${fmtPct(summary.returnRate)}
            </span>
          </div>
          <div class="kpi-value mask-amount ${summary.unrealizedTwd >= 0 ? 'text-emerald' : 'text-rose'}">
            ${summary.unrealizedTwd >= 0 ? '+' : ''}$${fmtInt(summary.unrealizedTwd)}
          </div>
          <div class="kpi-sub mask-amount">已實現累計 $${fmtInt(summary.realizedTwd)}</div>
        </div>

        <div class="card" data-filter-market-card="TW" style="cursor:pointer; transition:border-color 0.15s, box-shadow 0.15s; ${this.filterMarket === 'TW' ? 'border-color:var(--accent-blue); box-shadow:0 0 0 1px var(--accent-blue);' : ''}" title="點擊篩選台股標的（再點一次恢復全部）">
          <div class="kpi-label">
            <span>台股部位 (TW)</span>
            <span class="pill ${this.filterMarket === 'TW' ? 'pill-emerald' : ''}">${this.filterMarket === 'TW' ? '✓ 篩選中' : 'TWD 計價'}</span>
          </div>
          <div class="kpi-value mask-amount">$${fmtInt(summary.twMarketTwd)}</div>
          <div class="kpi-sub">佔總持倉 ${summary.totalMarketTwd ? ((summary.twMarketTwd / summary.totalMarketTwd) * 100).toFixed(1) : 0}%</div>
        </div>

        <div class="card" data-filter-market-card="US" style="cursor:pointer; transition:border-color 0.15s, box-shadow 0.15s; ${this.filterMarket === 'US' ? 'border-color:var(--accent-blue); box-shadow:0 0 0 1px var(--accent-blue);' : ''}" title="點擊篩選美股標的（再點一次恢復全部）">
          <div class="kpi-label">
            <span>美股部位 (US)</span>
            <span class="pill ${this.filterMarket === 'US' ? 'pill-emerald' : ''}">${this.filterMarket === 'US' ? '✓ 篩選中' : 'USD 折合 TWD'}</span>
          </div>
          <div class="kpi-value mask-amount">$${fmtInt(summary.usMarketTwd)}</div>
          <div class="kpi-sub">佔總持倉 ${summary.totalMarketTwd ? ((summary.usMarketTwd / summary.totalMarketTwd) * 100).toFixed(1) : 0}%</div>
        </div>
      </div>

      <!-- Sub-navigation & Quick Action Toolbar -->
      <div class="action-toolbar">
        <div class="tabs-bar" style="margin-bottom:0; border-bottom:none;">
          <button class="tab-btn ${this.activeTab === 'ai_advisor' ? 'active' : ''}" data-tab="ai_advisor">🤖 AI 評估顧問</button>
          <button class="tab-btn ${this.activeTab === 'holdings' ? 'active' : ''}" data-tab="holdings">持倉總覽 (${holdings.length})</button>
          <button class="tab-btn ${this.activeTab === 'trades' ? 'active' : ''}" data-tab="trades">交易紀錄</button>
          <button class="tab-btn ${this.activeTab === 'rebalance' ? 'active' : ''}" data-tab="rebalance">權重配置與再平衡</button>
          <button class="tab-btn ${this.activeTab === 'watchlist' ? 'active' : ''}" data-tab="watchlist">觀察清單與目標價</button>
          <button class="tab-btn ${this.activeTab === 'history' ? 'active' : ''}" data-tab="history">風控與進場紀錄</button>
        </div>
        <div class="action-toolbar-group">
          <button class="btn ${this.showAddForm ? 'btn-primary' : 'btn-ghost'}" id="btn-toggle-trade-form">
            ${this.showAddForm ? '✕ 收起新股進場' : '＋ 新增買進交易'}
          </button>
          <a class="btn btn-ghost btn-sm" href="${NBDC_SHEET_URL}" target="_blank" rel="noopener">
            ↗ 開啟 N_BD_C 試算表
          </a>
        </div>
      </div>

      <!-- Collapsible New Stock Entry Form -->
      ${this.showAddForm ? this._renderAddTradeModal(options) : ''}

      <!-- Active Tab View -->
      <div id="stock-tab-body">
        ${this.activeTab === 'ai_advisor' ? renderAiAdvisorPanel(this.aiAdvisorState, 'stock') : ''}
        ${this.activeTab === 'holdings' ? this._renderHoldingsTab(holdings, options, state) : ''}
        ${this.activeTab === 'trades' ? this._renderTradesTab(state) : ''}
        ${this.activeTab === 'rebalance' ? this._renderRebalanceTab(state) : ''}
        ${this.activeTab === 'watchlist' ? this._renderWatchlistTab(state) : ''}
        ${this.activeTab === 'history' ? this._renderHistoryTab(state, summary) : ''}
      </div>
    `;

    this._bindEvents(container, state, store, showToast);
  }

  _renderAddTradeModal(options, prefillSymbol = '', prefillType = '進攻型', prefillBroker = '') {
    const today = new Date().toISOString().slice(0, 10);
    const isTwPrefill = /\.(TW|TWO)$/i.test(prefillSymbol) || /^\d{4,6}[A-Z]?$/i.test(prefillSymbol);
    const resolvedBroker = prefillBroker || (isTwPrefill ? 'B' : '');
    const brokerOptions = options.brokers.includes('B') ? options.brokers : ['B', ...options.brokers];
    return `
      <div class="card" style="margin-bottom:16px; border-color:var(--accent-blue);">
        <div class="card-header">
          <div class="card-title">
            ${prefillSymbol ? `加碼買進【${prefillSymbol}】新批次` : '新增股票進場紀錄 (N_BD_C)'}
          </div>
          <span class="text-muted" style="font-size:12px;">手續費將自動折算併入「進場價」寫入 Google Sheet</span>
        </div>
        <form id="form-add-trade">
          <div class="form-grid">
            <div class="form-group">
              <label class="form-label">股票代號</label>
              <input class="form-control font-mono" name="symbol" id="trade-input-symbol" list="dl-symbols" placeholder="如 AAPL 或 2330.TW" value="${prefillSymbol}" required />
              <datalist id="dl-symbols">
                ${options.symbols.map((s) => `<option value="${s}"></option>`).join('')}
              </datalist>
            </div>
            <div class="form-group">
              <label class="form-label">進場日期</label>
              <input class="form-control" type="date" name="date" value="${today}" required />
            </div>
            <div class="form-group">
              <label class="form-label">策略類型</label>
              <select class="form-control" name="type">
                ${options.types.map((t) => `<option value="${t}" ${t === prefillType ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">交易券商</label>
              <select class="form-control" name="broker" id="trade-input-broker">
                ${brokerOptions.map((b) => `<option value="${b}" ${b === resolvedBroker ? 'selected' : ''}>${b}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">進場成交單價 (原幣)</label>
              <input class="form-control font-mono" type="number" inputmode="decimal" enterkeyhint="next" step="any" min="0.0001" name="price" id="trade-input-price" placeholder="如 185.5" required />
            </div>
            <div class="form-group">
              <label class="form-label">買進股數</label>
              <input class="form-control font-mono" type="number" inputmode="decimal" enterkeyhint="next" step="any" min="0.0001" name="shares" id="trade-input-shares" placeholder="如 100 或 1000" required />
            </div>
            <div class="form-group">
              <label class="form-label">手續費 (原幣，自動併入進場價)</label>
              <input class="form-control font-mono" type="number" inputmode="decimal" enterkeyhint="done" step="any" min="0" name="fee" id="trade-input-fee" placeholder="0 (選填)" value="0" />
            </div>
            <div class="form-group">
              <label class="form-label">進場理由 / 備註（可點下方快速加入策略標籤）</label>
              <input class="form-control" name="note" id="trade-input-note" enterkeyhint="done" placeholder="例如 #四步SOP 營收創高" />
              <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:6px;">
                ${['#四步SOP', '#六大拐點', '#創新高', '#強勢突破'].map((tg) => `<button type="button" class="btn btn-ghost btn-sm" data-append-trade-tag="${tg}" style="padding:2px 7px; font-size:11px;">${tg}</button>`).join('')}
              </div>
            </div>
          </div>
          <div style="margin-top:12px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
            <div id="trade-fee-preview" class="text-muted font-mono" style="font-size:12.5px;">
              輸入成交單價、股數與手續費後，將即時預覽折算後之含手續費進場價
            </div>
            <button type="submit" class="btn btn-primary">儲存進場並重算均價</button>
          </div>
        </form>
      </div>
    `;
  }

  _renderSelectedSymbolLotsPanel(state, options) {
    if (!this.selectedSymbol) return '';

    const lotSort = this.sortState.lots || { col: 'date', dir: 'desc' };
    const detail = StockCore.getLotsForSymbol(state, this.selectedSymbol, {
      sortBy: lotSort.col,
      sortDir: lotSort.dir
    });
    const openLots = detail.openLots || [];
    const closedLots = detail.closedLots || [];
    const selectedLot = openLots.find((l) => l.id === this.selectedLotId) || null;
    const editingLot = openLots.find((l) => l.id === this.editingLotId) || null;
    const today = new Date().toISOString().slice(0, 10);
    const curLabel = detail.market === 'TW' ? 'TWD' : 'USD';
    const defaultType = openLots[0]?.type || '進攻型';
    const defaultBroker = detail.market === 'TW' ? 'B' : (openLots[0]?.broker || options.brokers[0] || 'F');
    const brokerOptions = options.brokers.includes('B') ? options.brokers : ['B', ...options.brokers];
    const isDateSort = lotSort.col === 'date';
    const isAmtSort = lotSort.col === 'amount';

    return `
      <div class="card" id="lot-drilldown-panel" style="margin-bottom:16px; border-color:var(--accent-blue);">
        <div class="card-header" style="flex-wrap:wrap; gap:8px;">
          <div>
            <div class="card-title">
              【${detail.symbol}】分批庫存明細與指定出場
              <span class="pill">${openLots.length} 筆持有中</span>
              <span class="pill">現價 ${curLabel} ${fmtDec(detail.currentPrice)}</span>
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            <span class="text-muted" style="font-size:12px;">排序：</span>
            <button type="button" class="btn ${isDateSort ? 'btn-primary' : 'btn-ghost'} btn-sm" data-lot-sort="date">
              依日期 ${isDateSort ? (lotSort.dir === 'desc' ? '▼ 最新' : '▲ 最舊') : ''}
            </button>
            <button type="button" class="btn ${isAmtSort ? 'btn-primary' : 'btn-ghost'} btn-sm" data-lot-sort="amount">
              依投入金額 ${isAmtSort ? (lotSort.dir === 'desc' ? '▼ 大→小' : '▲ 小→大') : ''}
            </button>
            ${detail.market === 'TW' ? `
              <button type="button" class="btn btn-ghost btn-sm" id="btn-open-goodstock-for-symbol" data-gs-symbol="${detail.symbol}">
                好股價財報與目標價
              </button>
            ` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="btn-buy-same-symbol">
              ${this.showBuyForSelected ? '✕ 收起加碼' : `＋ 加碼買進 ${detail.symbol}`}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-close-lots-panel">
              ✕ 收起明細
            </button>
          </div>
        </div>

        ${this.showBuyForSelected ? this._renderAddTradeModal(options, detail.symbol, defaultType, defaultBroker) : ''}

        ${editingLot ? `
          <div style="margin-bottom:12px; padding:12px; background:var(--bg-subtle); border:1px solid var(--accent-blue); border-radius:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:8px;">
              <div style="font-weight:700; font-size:13px;">
                編輯庫存批次：【${detail.symbol}】${editingLot.exitedShares > 0 ? `｜ 已出場 <span class="font-mono">${editingLot.exitedShares}</span> 股（股數不可低於此值）` : ''}
              </div>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-lot-edit">✕ 取消編輯</button>
            </div>
            <form id="form-lot-edit" class="form-grid" style="align-items:end;">
              <input type="hidden" name="id" value="${escapeHtml(editingLot.id)}" />
              <div class="form-group">
                <label class="form-label">進場日期</label>
                <input class="form-control" type="date" name="date" value="${escapeHtml(editingLot.hasEntryDate ? editingLot.entryDate : (editingLot.rawEntryDate || today))}" />
              </div>
              <div class="form-group">
                <label class="form-label">交易券商</label>
                <select class="form-control" name="broker">
                  ${(brokerOptions.includes(editingLot.broker) ? brokerOptions : [editingLot.broker, ...brokerOptions]).map((b) => `<option value="${escapeHtml(b)}" ${b === editingLot.broker ? 'selected' : ''}>${escapeHtml(b)}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">策略類型</label>
                <select class="form-control" name="type">
                  ${(options.types.includes(editingLot.type) ? options.types : [editingLot.type, ...options.types]).map((t) => `<option value="${escapeHtml(t)}" ${t === editingLot.type ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">進場單價 (${curLabel})</label>
                <input class="form-control font-mono" type="number" inputmode="decimal" step="any" min="0.0001" name="price" value="${editingLot.entryPrice}" required />
              </div>
              <div class="form-group">
                <label class="form-label">進場股數${editingLot.exitedShares > 0 ? ` (下限 ${editingLot.exitedShares})` : ''}</label>
                <input class="form-control font-mono" type="number" inputmode="decimal" step="any" min="${Math.max(0.0001, editingLot.exitedShares)}" name="shares" value="${editingLot.entryShares}" required />
              </div>
              <div class="form-group">
                <label class="form-label">備註</label>
                <input class="form-control" name="note" value="${escapeHtml(editingLot.note)}" placeholder="選填" />
              </div>
              <div class="form-group">
                <button type="submit" class="btn btn-primary" style="width:100%;">儲存變更並重算均價</button>
              </div>
            </form>
          </div>
        ` : ''}

        ${selectedLot ? `
          <div style="margin-bottom:12px; padding:12px; background:var(--bg-subtle); border:1px solid var(--accent-blue); border-radius:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:8px;">
              <div style="font-weight:700; font-size:13px;">
                指定賣出批次：進場日 <span class="font-mono">${selectedLot.entryDate}</span> ｜ 券商 <span class="font-mono">${selectedLot.broker}</span> ｜ 進場價 <span class="font-mono">${fmtDec(selectedLot.entryPrice)}</span> ｜ 剩餘可賣 <span class="font-mono">${selectedLot.remainingShares} 股</span> ｜ 該批成本 <span class="font-mono">${curLabel} ${fmtDec(selectedLot.costAmountNative)}</span>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-lot-exit">✕ 取消指定</button>
            </div>
            <form id="form-lot-exit" class="form-grid" style="align-items:end;">
              <input type="hidden" name="tradeId" value="${selectedLot.id}" />
              <input type="hidden" name="lotId" value="${selectedLot.id}" />
              <input type="hidden" name="symbol" value="${detail.symbol}" />
              <div class="form-group">
                <label class="form-label">賣出股數 (上限 ${selectedLot.remainingShares})</label>
                <input class="form-control font-mono" type="number" step="any" min="0.0001" max="${selectedLot.remainingShares}" name="exitShares" value="${selectedLot.remainingShares}" required />
              </div>
              <div class="form-group">
                <label class="form-label">出場成交價 (${curLabel})</label>
                <input class="form-control font-mono" type="number" step="any" min="0.0001" name="exitPrice" value="${detail.currentPrice || selectedLot.entryPrice}" required />
              </div>
              <div class="form-group">
                <label class="form-label">出場日期</label>
                <input class="form-control" type="date" name="date" value="${today}" required />
              </div>
              <div class="form-group">
                <label class="form-label">出場備註</label>
                <input class="form-control" name="note" placeholder="停利 / 停損 / 減碼" />
              </div>
              <div class="form-group">
                <button type="submit" class="btn btn-primary" style="width:100%;">確認從此批賣出</button>
              </div>
            </form>
          </div>
        ` : ''}

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>操作</th>
                ${this._sortTh('lots', 'date', '進場日', 'desc')}
                <th>券商</th>
                <th>類型</th>
                ${this._sortTh('lots', 'price', '進場單價', 'desc', 'right')}
                ${this._sortTh('lots', 'shares', '剩餘股數', 'desc', 'right')}
                ${this._sortTh('lots', 'amount', `投入成本 (${curLabel})`, 'desc', 'right')}
                ${this._sortTh('lots', 'pnl', `單批損益 (${curLabel})`, 'desc', 'right')}
                ${this._sortTh('lots', 'roi', '報酬率', 'desc', 'right')}
                <th>備註</th>
              </tr>
            </thead>
            <tbody>
              ${openLots.length === 0 ? `
                <tr><td colspan="10" class="text-muted" style="text-align:center; padding:16px;">無未出場批次明細</td></tr>
              ` : openLots.map((lot) => {
                const isSelected = lot.id === this.selectedLotId;
                const isEditing = lot.id === this.editingLotId;
                const pnlCls = lot.unrealizedNative >= 0 ? 'text-emerald' : 'text-rose';
                const sign = lot.unrealizedNative >= 0 ? '+' : '';
                return `
                  <tr style="${isSelected || isEditing ? 'background:var(--accent-blue-soft);' : ''}">
                    <td>
                      <div style="display:flex; gap:4px; flex-wrap:nowrap;">
                        <button type="button" class="btn ${isSelected ? 'btn-primary' : 'btn-ghost'} btn-sm" data-select-lot="${lot.id}">
                          ${isSelected ? '✓ 已指定' : '指定賣出'}
                        </button>
                        <button type="button" class="btn ${isEditing ? 'btn-primary' : 'btn-ghost'} btn-sm" data-edit-lot="${lot.id}">
                          ${isEditing ? '編輯中' : '編輯'}
                        </button>
                      </div>
                    </td>
                    <td class="font-mono ${lot.hasEntryDate ? '' : 'text-muted'}">${lot.entryDate}</td>
                    <td class="font-mono">${lot.broker}</td>
                    <td><span class="pill">${lot.type}</span></td>
                    <td class="font-mono" style="text-align:right;">${fmtDec(lot.entryPrice)}</td>
                    <td class="font-mono" style="text-align:right;">
                      <strong>${lot.remainingShares}</strong>
                      ${lot.exitedShares > 0 ? `<span class="text-muted" style="font-size:11px;"> (原 ${lot.entryShares})</span>` : ''}
                    </td>
                    <td class="font-mono mask-amount" style="text-align:right; font-weight:700;">
                      ${curLabel === 'TWD' ? `$${fmtInt(lot.costAmountNative)}` : fmtDec(lot.costAmountNative)}
                    </td>
                    <td class="font-mono mask-amount ${pnlCls}" style="text-align:right; font-weight:700;">${sign}${fmtDec(lot.unrealizedNative)}</td>
                    <td style="text-align:right;"><span class="pill ${lot.unrealizedNative >= 0 ? 'pill-emerald' : 'pill-rose'}">${lot.unrealizedNative >= 0 ? '▲ ' : '▼ '}${fmtPct(lot.roi)}</span></td>
                    <td class="text-muted">${lot.note || '-'}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>

        ${closedLots.length > 0 ? `
          <div style="margin-top:10px;">
            <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-closed-lots">
              ${this.showClosedLots ? '▲ 隱藏已出場完畢批次' : `▼ 查看已全數出場批次 (${closedLots.length} 筆)`}
            </button>
            ${this.showClosedLots ? `
              <div class="table-wrap" style="margin-top:8px;">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>進場日</th>
                      <th>券商</th>
                      <th style="text-align:right;">進場價</th>
                      <th style="text-align:right;">原股數</th>
                      <th style="text-align:right;">原投入成本 (${curLabel})</th>
                      <th>狀態</th>
                      <th>備註</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${closedLots.map((c) => `
                      <tr>
                        <td class="font-mono">${c.entryDate}</td>
                        <td class="font-mono">${c.broker}</td>
                        <td class="font-mono" style="text-align:right;">${fmtDec(c.entryPrice)}</td>
                        <td class="font-mono" style="text-align:right;">${c.entryShares}</td>
                        <td class="font-mono mask-amount" style="text-align:right;">${curLabel === 'TWD' ? `$${fmtInt(c.entryCostNative)}` : fmtDec(c.entryCostNative)}</td>
                        <td><span class="pill">已出場 (${c.exitedShares} 股)</span></td>
                        <td class="text-muted">${c.note || '-'}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </div>
    `;
  }

  _renderPortfolioIntelDashboard(intel, state) {
    if (!intel || intel.holdingCount === 0) return '';
    const ec = intel.entityConcentration;
    const hhiIncreased = intel.hhiDelta > 0;
    const topSectors = (intel.sectorExposure || []).slice(0, 6);
    const maxSecPct = Math.max(10, ...topSectors.map((s) => s.weightPct || 0));
    const idxReady = intel.loaded.tw || intel.loaded.us;
    const freshness = buildDataFreshnessStatus(intel, state);
    const trimPlan = buildRadarTrimPlan(state, intel, { simulateMode: this.radarTrimMode });

    return `
      ${freshness.isDegraded ? `
        <div style="margin-bottom:10px; padding:8px 12px; border-radius:8px; border:1px solid ${freshness.level === 'error' ? 'var(--accent-rose)' : 'var(--accent-amber)'}; background:${freshness.level === 'error' ? 'rgba(244,63,94,0.08)' : 'rgba(245,158,11,0.09)'}; font-size:12px;">
          <strong>⚠️ 好股價跨模組資料降級警示：</strong>${freshness.reasons.map((r) => escapeHtml(r)).join('；')}（部分評分暫不可靠，請至好股價觸發更新）。
        </div>
      ` : ''}

      <div class="card" style="margin-bottom:14px; padding:12px 14px; border-left:3px solid ${intel.redAlertCount > 0 ? 'var(--accent-rose)' : 'var(--accent-blue)'};">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
            <strong style="font-size:13.5px;">🏢 實質公司歸戶與產業曝險儀表板</strong>
            <span class="pill ${ec.entityHhi >= 2500 ? 'pill-rose' : ec.entityHhi >= 1500 ? 'pill-amber' : 'pill-emerald'}" style="font-size:11px;">
              實質 Entity HHI: ${ec.entityHhi}${hhiIncreased ? ` (名目 ${intel.nominalHhi} → +${intel.hhiDelta})` : ''}
            </span>
            <span class="pill" style="font-size:11px;">實質 Top1 ${ec.top1WeightPct}% · Top3 ${ec.top3WeightPct}%</span>
            ${intel.redAlertCount > 0
              ? `<span class="pill pill-rose" style="font-size:11px; font-weight:700;">🔴 紅燈風控警示 ${intel.redAlertCount} 檔</span>`
              : `<span class="pill pill-emerald" style="font-size:11px;">🟢 尚無紅燈風控警示</span>`}
          </div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:11.5px;">
            ${idxReady
              ? `<span class="pill pill-emerald" style="font-size:10.5px;">好股價連動：偏多 ${intel.sopCrossCheck.bullishCount} · 偏空 ${intel.sopCrossCheck.bearishCount}</span>`
              : `<span class="pill" style="font-size:10.5px;">⏳ 正在背景載入好股價索引...</span>`}
          </div>
        </div>

        ${intel.mergedEntities.length > 0 ? `
          <div style="margin-bottom:10px; padding:7px 10px; border-radius:8px; background:rgba(245,158,11,0.08); border:1px solid rgba(245,158,11,0.28); font-size:12px;">
            <strong>🔗 偵測到跨市場／雙類別實質歸戶合併：</strong>
            ${intel.mergedEntities.map((m) => `<span class="pill pill-amber" style="margin-left:6px; font-size:11px;">${escapeHtml(m.entityName)} (${m.codes.join(' + ')}) ＝ <strong>${m.weightPct}%</strong></span>`).join('')}
          </div>
        ` : ''}

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:8px 16px;">
          ${topSectors.map((sec) => {
            const barW = Math.max(4, Math.min(100, (sec.weightPct / maxSecPct) * 100));
            const isHot = sec.weightPct >= 40;
            return `
              <div style="font-size:12px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:3px;">
                  <span style="font-weight:600;">${escapeHtml(sec.sector)} <span class="text-muted" style="font-size:11px;">(${sec.count}檔)</span></span>
                  <span class="font-mono ${isHot ? 'text-rose' : ''}" style="font-weight:700;">${sec.weightPct}%</span>
                </div>
                <div style="height:7px; border-radius:4px; background:rgba(148,163,184,0.16); overflow:hidden;">
                  <div style="height:100%; width:${barW.toFixed(1)}%; background:${isHot ? 'var(--accent-rose)' : 'var(--accent-blue)'}; border-radius:4px;"></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <!-- TWSE Radar Trim Action & Entity HHI Stress Test -->
        <div style="margin-top:12px; padding-top:10px; border-top:1px dashed var(--border-color);">
          <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:12px;">
              <strong>📡 大盤雷達減碼應變與壓力測試：</strong>
              <span class="pill ${trimPlan.targetPosPct <= 25 ? 'pill-rose' : trimPlan.targetPosPct < 95 ? 'pill-amber' : 'pill-emerald'}" style="font-size:11px;">${escapeHtml(trimPlan.radarLabel)}</span>
              ${trimPlan.recommendedTrimTwd > 0 ? `
                <span class="pill pill-rose font-mono mask-amount" style="font-size:11px;">建議減碼 $${fmtInt(trimPlan.recommendedTrimTwd)} (${trimPlan.trimRatioPct}%)</span>
                <span class="pill pill-blue font-mono" style="font-size:11px;">減碼後 Entity HHI：${trimPlan.preTrimEntityHhi} → <strong>${trimPlan.postTrimEntityHhi}</strong></span>
              ` : `<span class="text-muted" style="font-size:11.5px;">目前無須減碼，可點右側按鈕預演黃燈／紅燈情境</span>`}
            </div>
            <div style="display:flex; gap:4px; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm ${this.radarTrimMode === 'LIVE' ? 'btn-primary' : 'btn-ghost'}" data-trim-sim-mode="LIVE" style="font-size:11px; padding:2px 7px;">即時雷達</button>
              <button type="button" class="btn btn-sm ${this.radarTrimMode === 'YELLOW' ? 'btn-primary' : 'btn-ghost'}" data-trim-sim-mode="YELLOW" style="font-size:11px; padding:2px 7px;">🟡 模擬黃燈 55%</button>
              <button type="button" class="btn btn-sm ${this.radarTrimMode === 'RED' ? 'btn-primary' : 'btn-ghost'}" data-trim-sim-mode="RED" style="font-size:11px; padding:2px 7px;">🔴 模擬紅燈 15%</button>
            </div>
          </div>

          ${trimPlan.suggestions.length > 0 ? `
            <div class="table-wrap">
              <table class="data-table" style="font-size:11.5px;">
                <thead>
                  <tr>
                    <th>優先順序</th>
                    <th>代號</th>
                    <th>優先減碼依據（紅燈 → 低分 → 高集中度）</th>
                    <th style="text-align:right;">建議調降金額 (TWD)</th>
                    <th style="text-align:right;">佔該檔比例</th>
                  </tr>
                </thead>
                <tbody>
                  ${trimPlan.suggestions.map((sg, idx) => `
                    <tr>
                      <td class="font-mono" style="font-weight:700;">#${idx + 1}</td>
                      <td class="font-mono" style="font-weight:700; color:var(--accent-blue);">${escapeHtml(sg.code)}</td>
                      <td>${sg.reasons.map((rs) => `<span class="pill" style="font-size:10px; margin-right:3px;">${escapeHtml(rs)}</span>`).join('')}</td>
                      <td class="font-mono mask-amount text-rose" style="text-align:right; font-weight:700;">-$${fmtInt(sg.suggestedTrimTwd)}</td>
                      <td class="font-mono" style="text-align:right;">-${sg.trimPctOfHolding}%</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  _renderHoldingsTab(rawHoldings, options, state) {
    const intel = this._lastPortfolioIntel || analyzePortfolioIntel(state);
    const filteredByAlert = this.onlyRedAlerts
      ? rawHoldings.filter((r) => intel.getHoldingIntel(r['代號'], r['市場'])?.hasRedAlert)
      : rawHoldings;
    const holdings = this._sortHoldingsList(filteredByAlert);
    return `
      ${this._renderSelectedSymbolLotsPanel(state, options)}
      ${this._renderPortfolioIntelDashboard(intel, state)}

      <div class="card">
        <div class="card-header" style="flex-wrap:wrap;">
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <select id="filter-market" class="form-control" style="width:auto; padding:5px 10px;">
              <option value="ALL" ${this.filterMarket === 'ALL' ? 'selected' : ''}>全部市場 (US+TW)</option>
              ${options.markets.map((m) => `<option value="${m}" ${this.filterMarket === m ? 'selected' : ''}>${m} 市場</option>`).join('')}
            </select>
            <select id="filter-type" class="form-control" style="width:auto; padding:5px 10px;">
              <option value="ALL" ${this.filterType === 'ALL' ? 'selected' : ''}>全部策略類型</option>
              ${options.types.map((t) => `<option value="${t}" ${this.filterType === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
            <input id="filter-query" type="search" class="form-control" style="width:150px; padding:5px 10px;" placeholder="搜尋代號..." value="${escapeHtml(this.searchQuery)}" />
            <label style="display:flex; align-items:center; gap:5px; font-size:12px; cursor:pointer; padding:4px 9px; border-radius:8px; border:1px solid ${this.onlyRedAlerts ? 'var(--accent-rose)' : 'var(--border-color)'}; background:${this.onlyRedAlerts ? 'rgba(244,63,94,0.1)' : 'var(--bg-subtle)'};">
              <input type="checkbox" id="filter-only-red-alerts" ${this.onlyRedAlerts ? 'checked' : ''} />
              <span>🔴 只看紅燈警示 (${intel.redAlertCount})</span>
            </label>
          </div>
          <div class="text-muted" style="font-size:12px;">
            點擊任一欄位標題可排序；點擊「代號」可展開該股分批庫存並指定出場
          </div>
        </div>

        <div id="holdings-list-container">
          ${this._renderHoldingsTableAndCards(holdings)}
        </div>
      </div>
    `;
  }

  _renderHoldingIntelCell(r) {
    const hi = this._lastPortfolioIntel?.getHoldingIntel(r['代號'], r['市場']) || null;
    if (!hi) return '<span class="text-muted" style="font-size:11px;">—</span>';
    const parts = [];
    if (hi.scoreLabel) {
      const scoreTone = hi.sopSignal === 'bullish' ? 'pill-emerald' : hi.sopSignal === 'bearish' ? 'pill-rose' : '';
      parts.push(`<span class="pill ${scoreTone}" style="font-size:10px; padding:1px 5px;">${hi.scoreLabel}</span>`);
    }
    if (hi.marginOfSafetyPct !== null) {
      const mosTone = hi.marginOfSafetyPct >= 15 ? 'pill-emerald' : hi.marginOfSafetyPct < -15 ? 'pill-rose' : '';
      const mosTxt = hi.marginOfSafetyPct >= 0 ? `折價${hi.marginOfSafetyPct}%` : `溢價${Math.abs(hi.marginOfSafetyPct)}%`;
      parts.push(`<span class="pill ${mosTone}" style="font-size:10px; padding:1px 5px;">${mosTxt}</span>`);
    }
    if (hi.dualEngine && hi.dualEngine.verdict !== 'WAIT') {
      const deTone = hi.dualEngine.tone === 'emerald' ? 'pill-emerald' : hi.dualEngine.tone === 'blue' ? 'pill-blue' : 'pill-amber';
      parts.push(`<span class="pill ${deTone}" style="font-size:10px; padding:1px 5px;">${hi.dualEngine.short}</span>`);
    }
    if (hi.hasRedAlert) {
      const reasonTitle = escapeHtml(hi.redAlerts.map((a) => a.reason).join('；'));
      parts.push(`<span class="pill pill-rose" style="font-size:10px; padding:1px 5px; font-weight:700; cursor:help;" title="${reasonTitle}">🔴 警示</span>`);
    }
    if (parts.length === 0) {
      return `<span class="text-muted" style="font-size:10.5px;">${escapeHtml(hi.sector)}</span>`;
    }
    return `<div style="display:flex; flex-wrap:wrap; gap:3px; align-items:center;">${parts.join('')}</div>`;
  }

  _renderHoldingsTableAndCards(holdings) {
    return `
      <div class="table-wrap desktop-table-only">
        <table class="data-table">
          <thead>
            <tr>
              ${this._sortTh('holdings', 'code', '代號 (點擊看批次)', 'asc')}
              ${this._sortTh('holdings', 'type', '類型', 'asc')}
              <th>好股價體質／警示</th>
              ${this._sortTh('holdings', 'shares', '股數', 'desc', 'right')}
              ${this._sortTh('holdings', 'avgCost', '均價 (原幣)', 'desc', 'right')}
              ${this._sortTh('holdings', 'price', '現價 (原幣)', 'desc', 'right')}
              ${this._sortTh('holdings', 'market', '市值 (TWD)', 'desc', 'right')}
              ${this._sortTh('holdings', 'pnl', '未實現 (TWD)', 'desc', 'right')}
              ${this._sortTh('holdings', 'roi', '報酬率', 'desc', 'right')}
              <th>券商</th>
              <th style="text-align:right;">評分</th>
            </tr>
          </thead>
          <tbody>
            ${holdings.map((r) => {
              const sym = r['代號'];
              const symKey = String(sym || '').trim().toUpperCase();
              const priceMeta = this._latestPriceStatusMap?.[symKey] || null;
              let priceStatusHtml = '';
              if (priceMeta?.status === 'updated' && priceMeta.updatedAt) {
                const hhmm = new Date(priceMeta.updatedAt).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
                const prevNote = Number.isFinite(priceMeta.prevPrice) && priceMeta.prevPrice > 0 ? `前次：${fmtDec(priceMeta.prevPrice)} → ` : '';
                priceStatusHtml = `<div style="font-size:10px; color:var(--accent-emerald); line-height:1.2; margin-top:2px;" title="${prevNote}最新：${fmtDec(priceMeta.price)}（${hhmm} 更新）">✓ ${hhmm}</div>`;
              } else if (priceMeta?.status === 'failed') {
                priceStatusHtml = `<div style="font-size:10px; color:var(--accent-amber); line-height:1.2; margin-top:2px;" title="${priceMeta.reason || '未取得新報價，維持原價'}">⚠ 未更新</div>`;
              }
              const isSelected = this.selectedSymbol === sym;
              const hi = this._lastPortfolioIntel?.getHoldingIntel(sym, r['市場']) || null;
              const pnl = toNum(r['未實現(TWD)'], 0);
              const roi = toRatio(r['報酬率']);
              const cls = pnl >= 0 ? 'text-emerald' : 'text-rose';
              const sign = pnl >= 0 ? '+' : '';
              return `
                <tr data-click-symbol="${sym}" style="cursor:pointer; ${isSelected ? 'background:var(--accent-blue-soft);' : (hi?.hasRedAlert ? 'background:rgba(244,63,94,0.06);' : '')}">
                  <td>
                    <div style="display:flex; align-items:center; gap:6px;">
                      <span class="font-mono" style="font-weight:700; color:var(--accent-blue);">${sym}</span>
                      <span class="pill" style="font-size:10px;">${r['市場']}</span>
                    </div>
                  </td>
                  <td><span class="pill">${r['類型'] || '-'}</span></td>
                  <td>${this._renderHoldingIntelCell(r)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtDec(r['剩餘股數'], 0)}</td>
                  <td class="font-mono text-muted" style="text-align:right;">${fmtDec(r['平均成本(原幣)'])}</td>
                  <td class="font-mono" style="text-align:right; font-weight:600;">
                    <div>${fmtDec(r['現價(原幣)'])}</div>
                    ${priceStatusHtml}
                  </td>
                  <td class="font-mono mask-amount" style="text-align:right; font-weight:700;">$${fmtInt(r['市值(TWD)'])}</td>
                  <td class="font-mono mask-amount ${cls}" style="text-align:right; font-weight:700;">${sign}$${fmtInt(pnl)}</td>
                  <td style="text-align:right;"><span class="pill ${pnl >= 0 ? 'pill-emerald' : 'pill-rose'}">${pnl >= 0 ? '▲ ' : '▼ '}${fmtPct(roi)}</span></td>
                  <td class="text-muted">${r['券商分佈'] || '-'}</td>
                  <td style="text-align:right; white-space:nowrap;">
                    <button type="button" class="btn btn-ghost btn-sm" data-open-gs="${sym}" style="padding:2px 7px; font-size:11px;">📊 好股價</button>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="mobile-card-list">
        ${holdings.map((r) => {
          const sym = r['代號'];
          const pnl = toNum(r['未實現(TWD)'], 0);
          const roi = toRatio(r['報酬率']);
          const cls = pnl >= 0 ? 'text-emerald' : 'text-rose';
          const sign = pnl >= 0 ? '+' : '';
          return `
            <details class="m-stock-card">
              <summary>
                <div class="m-stock-row1">
                  <div style="display:flex; align-items:center; gap:6px;">
                    <span class="font-mono" style="font-weight:700; font-size:14.5px; color:var(--accent-blue);">${sym}</span>
                    <span class="pill" style="font-size:10px;">${r['市場']}</span>
                    <span class="pill" style="font-size:10px;">${r['類型'] || '-'}</span>
                  </div>
                  <span class="pill ${pnl >= 0 ? 'pill-emerald' : 'pill-rose'}">${pnl >= 0 ? '▲ ' : '▼ '}${fmtPct(roi)}</span>
                </div>
                <div class="m-stock-row2">
                  <span class="font-mono mask-amount" style="font-weight:700;">市值 $${fmtInt(r['市值(TWD)'])}</span>
                  <span class="font-mono mask-amount ${cls}" style="font-weight:700;">${sign}$${fmtInt(pnl)}</span>
                </div>
                <div style="margin-top:4px;">${this._renderHoldingIntelCell(r)}</div>
              </summary>
              <div class="m-stock-detail">
                  <div><span class="text-muted">現價：</span><span class="font-mono">${fmtDec(r['現價(原幣)'])}</span></div>
                  <div><span class="text-muted">均價：</span><span class="font-mono">${fmtDec(r['平均成本(原幣)'])}</span></div>
                  <div><span class="text-muted">股數：</span><span class="font-mono">${fmtDec(r['剩餘股數'], 0)}</span></div>
                  <div><span class="text-muted">券商：</span><span>${r['券商分佈'] || '-'}</span></div>
                  <div style="grid-column: span 2; margin-top:4px; display:flex; gap:6px;">
                    <button type="button" class="btn btn-ghost btn-sm" data-click-symbol="${sym}" style="flex:1;">查看分批庫存 ▸</button>
                    <button type="button" class="btn btn-primary btn-sm" data-open-gs="${sym}" style="flex:1;">📊 好股價評分</button>
                  </div>
                </div>
              </details>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  _renderRebalanceTab(state) {
    const reb = StockCore.getRebalanceComparison(state, {
      activePool: this.rebalancePool,
      calcMode: this.rebalanceCalcMode,
      query: this.rebalanceQuery
    });

    const renderDiffBadge = (diffPct, targetPct) => this._renderRebDiffBadge(diffPct, targetPct);
    const renderActionCell = (actionTwd, actionShares, targetPct, currentTwd) =>
      this._renderRebActionCell(actionTwd, actionShares, targetPct, currentTwd);

    const t1SumOk = Math.abs(reb.tier1TotalTargetPct - 100) < 0.1;
    const t2SumOk = Math.abs(reb.tier2TotalTargetPct - 100) < 0.1;
    const sortedTier2 = this._sortTier2Rows(reb.tier2Rows);

    return `
      <!-- Tier 1: Strategy Pools Allocation -->
      <div class="card" style="margin-bottom:16px;">
        <div class="card-header" style="flex-wrap:wrap;">
          <div>
            <div class="card-title">第一層（Tier 1）：三大策略池權重配置（進攻型｜防禦型｜樂透型）</div>
            <div class="text-muted" style="font-size:12px; margin-top:2px;">
              持倉總成本 <strong class="font-mono">$${fmtInt(reb.portfolioCostTwd)}</strong> ｜ 持倉總現值 <strong class="font-mono">$${fmtInt(reb.portfolioMarketTwd)}</strong>（點擊策略列可切換下方個股池；修改 % 即時局部重算不失焦）
            </div>
          </div>
          <span id="reb-tier1-sum-badge" class="pill ${t1SumOk ? 'pill-emerald' : ''}">
            第一層目標合計：${reb.tier1TotalTargetPct.toFixed(1)}%
          </span>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>策略類型</th>
                <th>第一層目標 %</th>
                <th style="text-align:right; border-left:1px solid var(--border-color);">目前總成本</th>
                <th style="text-align:right;">成本佔比</th>
                <th>成本差距</th>
                <th>成本法建議</th>
                <th style="text-align:right; border-left:1px solid var(--border-color);">目前總現值</th>
                <th style="text-align:right;">現值佔比</th>
                <th>現值差距</th>
                <th>現值法建議</th>
              </tr>
            </thead>
            <tbody>
              ${reb.tier1Rows.map((r) => {
                const isSelected = this.rebalancePool === r.type;
                return `
                  <tr data-reb-t1-row="${r.type}" style="${isSelected ? 'background:var(--accent-blue-soft);' : ''}">
                    <td data-select-pool="${r.type}" style="cursor:pointer; font-weight:700;">
                      ${r.type} (${r.count} 檔) ${isSelected ? '<span style="color:var(--accent-blue); font-size:11px;">●</span>' : ''}
                    </td>
                    <td>
                      <div style="display:flex; align-items:center; gap:4px;">
                        <input type="number" step="0.5" min="0" max="100" class="form-control font-mono" style="width:76px; padding:4px 7px;" data-type-weight="${r.type}" value="${r.targetPct}" />
                        <span class="font-mono">%</span>
                      </div>
                    </td>
                    <td class="font-mono mask-amount" style="text-align:right; border-left:1px solid var(--border-color);">$${fmtInt(r.costTwd)}</td>
                    <td class="font-mono" style="text-align:right;">${r.costWeightPct.toFixed(1)}%</td>
                    <td data-reb-cell="t1-costDiff">${renderDiffBadge(r.costDiffPct, r.targetPct)}</td>
                    <td class="mask-amount" data-reb-cell="t1-costAct">${renderActionCell(r.costActionTwd, undefined, r.targetPct, r.costTwd)}</td>
                    <td class="font-mono mask-amount" style="text-align:right; border-left:1px solid var(--border-color);">$${fmtInt(r.marketTwd)}</td>
                    <td class="font-mono" style="text-align:right;">${r.marketWeightPct.toFixed(1)}%</td>
                    <td data-reb-cell="t1-mktDiff">${renderDiffBadge(r.marketDiffPct, r.targetPct)}</td>
                    <td class="mask-amount" data-reb-cell="t1-mktAct">${renderActionCell(r.marketActionTwd, undefined, r.targetPct, r.marketTwd)}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tier 2: Individual Stock Weights -->
      <div class="card">
        <div class="card-header" style="flex-wrap:wrap;">
          <div>
            <div class="card-title">第二層（Tier 2）：【${this.rebalancePool}】池內個股權重與買賣建議</div>
            <div id="reb-tier2-denom" class="text-muted" style="font-size:12px; margin-top:2px;">
              成本分母 <strong class="font-mono">$${fmtInt(reb.denomCostTwd)}</strong> ｜ 現值分母 <strong class="font-mono">$${fmtInt(reb.denomMarketTwd)}</strong>
            </div>
          </div>
          <span id="reb-tier2-sum-badge" class="pill ${t2SumOk ? 'pill-emerald' : ''}">
            【${this.rebalancePool}】目標合計：${reb.tier2TotalTargetPct.toFixed(1)}%
          </span>
        </div>

        <div class="action-toolbar" style="padding-bottom:10px; border-bottom:1px solid var(--border-color);">
          <div class="action-toolbar-group">
            ${['進攻型', '防禦型', '樂透型'].map((tp) => `
              <button type="button" class="btn ${this.rebalancePool === tp ? 'btn-primary' : 'btn-ghost'} btn-sm" data-select-pool="${tp}">${tp}</button>
            `).join('')}
            <input id="rebalance-query" type="search" class="form-control" style="width:130px; padding:4px 8px;" placeholder="篩選代號..." value="${escapeHtml(this.rebalanceQuery)}" />
          </div>
          <div class="action-toolbar-group">
            <button type="button" class="btn ${this.rebalanceCalcMode === 'TOP_DOWN' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-calc-mode="TOP_DOWN">連動第一層資金</button>
            <button type="button" class="btn ${this.rebalanceCalcMode === 'POOL_ONLY' ? 'btn-primary' : 'btn-ghost'} btn-sm" data-calc-mode="POOL_ONLY">僅依本池現有資金</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-autofill-pool-cost">帶入成本%</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-autofill-pool-mkt">帶入現值%</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-pool-weights">清空%</button>
          </div>
        </div>

        <div id="rebalance-table-container">
          ${this._renderRebalanceTable(sortedTier2)}
        </div>
      </div>
    `;
  }

  _renderRebalanceTable(sortedTier2) {
    return `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              ${this._sortTh('rebalance', 'symbol', '代號', 'asc')}
              ${this._sortTh('rebalance', 'targetPct', '池內目標 %', 'desc')}
              ${this._sortTh('rebalance', 'costTwd', '持有成本 (TWD)', 'desc', 'right', 'border-left:1px solid var(--border-color);')}
              ${this._sortTh('rebalance', 'costWeightPct', '池內成本%', 'desc', 'right')}
              <th>成本差距</th>
              <th>成本法建議</th>
              ${this._sortTh('rebalance', 'marketTwd', '目前現值 (TWD)', 'desc', 'right', 'border-left:1px solid var(--border-color);')}
              ${this._sortTh('rebalance', 'marketWeightPct', '池內現值%', 'desc', 'right')}
              <th>現值差距</th>
              <th>現值法建議</th>
            </tr>
          </thead>
          <tbody>
            ${sortedTier2.map((r) => `
              <tr data-reb-t2-row="${r.symbol}">
                <td data-jump-symbol="${r.symbol}" style="cursor:pointer;" title="點擊檢視 ${r.symbol} 分批庫存">
                  <div class="font-mono" style="font-weight:700; color:var(--accent-blue);">${r.symbol}</div>
                  <div class="text-muted font-mono" style="font-size:11px;">${r.shares} 股 @ ${fmtDec(r.currentPriceNative)}</div>
                </td>
                <td>
                  <div style="display:flex; align-items:center; gap:4px;">
                    <input type="number" step="0.1" min="0" max="100" class="form-control font-mono" style="width:76px; padding:4px 7px;" data-stock-weight="${r.symbol}" placeholder="0" value="${r.targetPct > 0 ? r.targetPct : ''}" />
                    <span class="font-mono">%</span>
                  </div>
                </td>
                <td class="font-mono mask-amount" style="text-align:right; border-left:1px solid var(--border-color);">$${fmtInt(r.costTwd)}</td>
                <td class="font-mono" style="text-align:right;">${r.costWeightPct.toFixed(1)}%</td>
                <td data-reb-cell="t2-costDiff">${this._renderRebDiffBadge(r.costDiffPct, r.targetPct)}</td>
                <td class="mask-amount" data-reb-cell="t2-costAct">${this._renderRebActionCell(r.costActionTwd, r.costActionShares, r.targetPct, r.costTwd)}</td>
                <td class="font-mono mask-amount" style="text-align:right; border-left:1px solid var(--border-color);">$${fmtInt(r.marketTwd)}</td>
                <td class="font-mono" style="text-align:right;">${r.marketWeightPct.toFixed(1)}%</td>
                <td data-reb-cell="t2-mktDiff">${this._renderRebDiffBadge(r.marketDiffPct, r.targetPct)}</td>
                <td class="mask-amount" data-reb-cell="t2-mktAct">${this._renderRebActionCell(r.marketActionTwd, r.marketActionShares, r.targetPct, r.marketTwd)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  _updateRebalanceNumbersInPlace(container, store) {
    const reb = StockCore.getRebalanceComparison(store.getState(), {
      activePool: this.rebalancePool,
      calcMode: this.rebalanceCalcMode,
      query: this.rebalanceQuery
    });

    const t1SumEl = container.querySelector('#reb-tier1-sum-badge');
    if (t1SumEl) {
      const ok = Math.abs(reb.tier1TotalTargetPct - 100) < 0.1;
      t1SumEl.className = `pill ${ok ? 'pill-emerald' : ''}`;
      t1SumEl.textContent = `第一層目標合計：${reb.tier1TotalTargetPct.toFixed(1)}%`;
    }
    const t2SumEl = container.querySelector('#reb-tier2-sum-badge');
    if (t2SumEl) {
      const ok = Math.abs(reb.tier2TotalTargetPct - 100) < 0.1;
      t2SumEl.className = `pill ${ok ? 'pill-emerald' : ''}`;
      t2SumEl.textContent = `【${this.rebalancePool}】目標合計：${reb.tier2TotalTargetPct.toFixed(1)}%`;
    }
    const denomEl = container.querySelector('#reb-tier2-denom');
    if (denomEl) {
      denomEl.innerHTML = `成本分母 <strong class="font-mono">$${fmtInt(reb.denomCostTwd)}</strong> ｜ 現值分母 <strong class="font-mono">$${fmtInt(reb.denomMarketTwd)}</strong>`;
    }

    const t1Map = new Map(reb.tier1Rows.map((r) => [r.type, r]));
    container.querySelectorAll('[data-reb-t1-row]').forEach((tr) => {
      const r = t1Map.get(tr.getAttribute('data-reb-t1-row'));
      if (!r) return;
      const cDiff = tr.querySelector('[data-reb-cell="t1-costDiff"]');
      const cAct = tr.querySelector('[data-reb-cell="t1-costAct"]');
      const mDiff = tr.querySelector('[data-reb-cell="t1-mktDiff"]');
      const mAct = tr.querySelector('[data-reb-cell="t1-mktAct"]');
      if (cDiff) cDiff.innerHTML = this._renderRebDiffBadge(r.costDiffPct, r.targetPct);
      if (cAct) cAct.innerHTML = this._renderRebActionCell(r.costActionTwd, undefined, r.targetPct, r.costTwd);
      if (mDiff) mDiff.innerHTML = this._renderRebDiffBadge(r.marketDiffPct, r.targetPct);
      if (mAct) mAct.innerHTML = this._renderRebActionCell(r.marketActionTwd, undefined, r.targetPct, r.marketTwd);
    });

    const t2Map = new Map(reb.tier2Rows.map((r) => [r.symbol, r]));
    container.querySelectorAll('[data-reb-t2-row]').forEach((tr) => {
      const r = t2Map.get(tr.getAttribute('data-reb-t2-row'));
      if (!r) return;
      const cDiff = tr.querySelector('[data-reb-cell="t2-costDiff"]');
      const cAct = tr.querySelector('[data-reb-cell="t2-costAct"]');
      const mDiff = tr.querySelector('[data-reb-cell="t2-mktDiff"]');
      const mAct = tr.querySelector('[data-reb-cell="t2-mktAct"]');
      if (cDiff) cDiff.innerHTML = this._renderRebDiffBadge(r.costDiffPct, r.targetPct);
      if (cAct) cAct.innerHTML = this._renderRebActionCell(r.costActionTwd, r.costActionShares, r.targetPct, r.costTwd);
      if (mDiff) mDiff.innerHTML = this._renderRebDiffBadge(r.marketDiffPct, r.targetPct);
      if (mAct) mAct.innerHTML = this._renderRebActionCell(r.marketActionTwd, r.marketActionShares, r.targetPct, r.marketTwd);
    });
  }

  _renderWatchlistTab(state) {
    const rawWatchlist = [...(state?.stock?.watchlist || [])];

    const sortCfg = this.sortState.watchlist || { col: 'gap', dir: 'asc' };
    const dirMul = sortCfg.dir === 'asc' ? 1 : -1;
    rawWatchlist.sort((a, b) => {
      const fairA = toNum(a['公允價格'], 0), curA = toNum(a['採用價'] || a['自動價'], 0);
      const fairB = toNum(b['公允價格'], 0), curB = toNum(b['採用價'] || b['自動價'], 0);
      const gapA = (fairA > 0 && curA > 0) ? (curA - fairA) / fairA : 999;
      const gapB = (fairB > 0 && curB > 0) ? (curB - fairB) / fairB : 999;
      if (sortCfg.col === 'symbol') return String(a['代號'] || '').localeCompare(String(b['代號'] || '')) * dirMul;
      if (sortCfg.col === 'fair') return (fairA - fairB) * dirMul;
      if (sortCfg.col === 'cur') return (curA - curB) * dirMul;
      return (gapA - gapB) * dirMul;
    });

    return `
      <div class="card">
        <div class="card-header">
          <div class="card-title">觀察清單（公允價值雷達）</div>
        </div>
        <form id="form-watchlist" class="form-grid" style="margin-bottom:12px;">
          <input class="form-control font-mono" name="symbol" placeholder="代號 (如 NVDA)" required />
          <input class="form-control font-mono" type="number" step="any" name="fairPrice" placeholder="目標公允價" required />
          <button type="submit" class="btn btn-primary">＋ 存入觀察清單</button>
        </form>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${this._sortTh('watchlist', 'symbol', '代號', 'asc')}
                <th>市場</th>
                ${this._sortTh('watchlist', 'fair', '公允價格', 'desc', 'right')}
                ${this._sortTh('watchlist', 'cur', '目前採用價', 'desc', 'right')}
                ${this._sortTh('watchlist', 'gap', '折溢價邊際', 'asc', 'right')}
              </tr>
            </thead>
            <tbody>
              ${rawWatchlist.map((w) => {
                const fair = toNum(w['公允價格'], 0);
                const cur = toNum(w['採用價'] || w['自動價'], 0);
                const diffPct = (fair > 0 && cur > 0) ? ((cur - fair) / fair) : null;
                const isUndervalued = diffPct !== null && diffPct <= 0;
                const sym = String(w['代號'] || '').trim();
                const isTw = (w['市場'] || '').toUpperCase() === 'TW' || /^\d{4}(\.TW)?$/i.test(sym);
                return `
                  <tr>
                    <td class="font-mono" style="font-weight:700;">
                      ${isTw
                        ? `<button type="button" class="btn btn-ghost btn-sm" data-wl-open-gs="${sym}" style="padding:2px 7px; color:var(--accent-blue); font-weight:700;" title="前往好股價查看 ${sym} 財報與目標價">${sym} ↗</button>`
                        : sym}
                    </td>
                    <td><span class="pill">${w['市場'] || 'US'}</span></td>
                    <td class="font-mono" style="text-align:right;">
                      <div style="display:inline-flex; align-items:center; justify-content:flex-end; gap:4px;">
                        <input type="number" step="any" min="0.01" class="form-control font-mono"
                          data-wl-fair-input="${w['代號']}" data-wl-market="${w['市場'] || 'US'}"
                          value="${fair > 0 ? fair : ''}"
                          style="width:92px; text-align:right; padding:3px 6px; font-size:12.5px; font-weight:700;" />
                        <button type="button" class="btn btn-ghost btn-sm"
                          data-wl-fair-save="${w['代號']}" data-wl-market="${w['市場'] || 'US'}"
                          style="padding:3px 7px; font-size:11px;">儲存</button>
                      </div>
                    </td>
                    <td class="font-mono" style="text-align:right;">${cur > 0 ? fmtDec(cur) : '-'}</td>
                    <td style="text-align:right;">
                      ${diffPct !== null
                        ? `<span class="pill ${isUndervalued ? 'pill-emerald' : 'pill-rose'}">
                             ${isUndervalued ? '低於公允 ' : '高於公允 +'}${(diffPct * 100).toFixed(1)}%
                           </span>`
                        : '<span class="text-muted">-</span>'}
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  _renderTradesTab(state) {
    const sortCfg = this.sortState.trades || { col: 'date', dir: 'desc' };
    const data = StockCore.getUnifiedTradeRecords(state, {
      side: this.tradeFilterSide,
      year: this.tradeFilterYear,
      query: this.tradeQuery,
      col: sortCfg.col,
      dir: sortCfg.dir
    });

    return `
      <div id="trades-summary-container">
        ${this._renderTradesSummaryHtml(data.summary)}
      </div>

      ${Array.isArray(data.strategyStats) && data.strategyStats.length > 0 ? `
        <div class="card" style="margin-bottom:14px;">
          <div class="card-header">
            <div class="card-title">📊 選股策略復盤統計（依 #策略標籤 自動計算勝率與損益）</div>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:10px;">
            ${data.strategyStats.map((st) => `
              <div style="padding:8px 12px; background:var(--bg-subtle); border:1px solid var(--border-color); border-radius:8px; font-size:12px;">
                <div style="font-weight:700; color:var(--accent-blue); margin-bottom:2px;">${escapeHtml(st.tag)}</div>
                <div class="font-mono">進場 ${st.buyCount} ｜ 出場 ${st.sellCount}${st.winRatePct !== null ? ` ｜ 勝率 ${st.winRatePct}%` : ''}</div>
                <div class="font-mono mask-amount ${st.realizedTwd >= 0 ? 'text-emerald' : 'text-rose'}" style="font-weight:700;">已實現 ${st.realizedTwd >= 0 ? '+' : ''}$${fmtInt(st.realizedTwd)}</div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="card">
        <div class="card-header" style="flex-wrap:wrap; gap:10px;">
          <div class="card-title">股票交易紀錄（買進 + 賣出時間軸）</div>
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
            <div class="btn-group">
              <button class="btn btn-sm ${this.tradeFilterSide === 'ALL' ? 'btn-primary' : 'btn-ghost'}" data-trade-side="ALL">全部</button>
              <button class="btn btn-sm ${this.tradeFilterSide === 'BUY' ? 'btn-primary' : 'btn-ghost'}" data-trade-side="BUY">買進</button>
              <button class="btn btn-sm ${this.tradeFilterSide === 'SELL' ? 'btn-primary' : 'btn-ghost'}" data-trade-side="SELL">賣出</button>
            </div>
            <select class="form-control" id="select-trade-year" style="width:auto; min-width:108px; padding:6px 10px;">
              <option value="ALL" ${this.tradeFilterYear === 'ALL' ? 'selected' : ''}>全部年度</option>
              ${data.years.map((y) => `<option value="${y}" ${this.tradeFilterYear === y ? 'selected' : ''}>${y} 年</option>`).join('')}
            </select>
            <input type="search" class="form-control" id="input-trade-search" placeholder="搜尋代號 / 備註..." value="${escapeHtml(this.tradeQuery)}" style="width:170px; padding:6px 10px;" />
          </div>
        </div>
        <div id="trades-table-container">
          ${this._renderTradesTableHtml(data.records)}
        </div>
      </div>
    `;
  }

  _renderTradesSummaryHtml(s) {
    const pnlCls = s.realizedTwd >= 0 ? 'text-emerald' : 'text-rose';
    return `
      <div class="grid-kpi" style="margin-bottom:14px;">
        <div class="card">
          <div class="kpi-label"><span>篩選筆數</span></div>
          <div class="kpi-value font-mono">${s.totalCount} 筆</div>
          <div class="kpi-sub">買進 ${s.buyCount} 筆 ｜ 賣出 ${s.sellCount} 筆</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>買進總額 (TWD)</span></div>
          <div class="kpi-value font-mono mask-amount">$${fmtInt(s.buyTotalTwd)}</div>
          <div class="kpi-sub">含台美股依當前匯率換算</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>賣出總額 (TWD)</span></div>
          <div class="kpi-value font-mono mask-amount">$${fmtInt(s.sellTotalTwd)}</div>
          <div class="kpi-sub">共 ${s.sellCount} 筆出場紀錄</div>
        </div>
        <div class="card">
          <div class="kpi-label"><span>已實現損益 (TWD)</span></div>
          <div class="kpi-value font-mono mask-amount ${pnlCls}">${s.realizedTwd >= 0 ? '+' : ''}$${fmtInt(s.realizedTwd)}</div>
          <div class="kpi-sub">依出場批次進出場價差計算</div>
        </div>
      </div>
    `;
  }

  _renderTradesTableHtml(records) {
    if (!records.length) {
      return `<div class="text-muted" style="padding:28px; text-align:center;">目前沒有符合條件的股票交易紀錄</div>`;
    }
    return `
      <div class="table-wrap" style="max-height:540px; overflow-y:auto;">
        <table class="data-table">
          <thead>
            <tr>
              ${this._sortTh('trades', 'date', '日期', 'desc')}
              ${this._sortTh('trades', 'side', '方向', 'asc')}
              ${this._sortTh('trades', 'symbol', '代號', 'asc')}
              <th>類型</th>
              <th>券商</th>
              ${this._sortTh('trades', 'price', '成交價', 'desc', 'right')}
              ${this._sortTh('trades', 'shares', '股數', 'desc', 'right')}
              ${this._sortTh('trades', 'amount', '成交金額 (TWD)', 'desc', 'right')}
              ${this._sortTh('trades', 'realized', '已實現損益 (TWD)', 'desc', 'right')}
              <th>備註</th>
            </tr>
          </thead>
          <tbody>
            ${records.map((r) => {
              const sideBadge = r.side === 'BUY'
                ? '<span class="pill" style="background:rgba(59,130,246,0.16); color:var(--accent-blue); border-color:rgba(59,130,246,0.35);">買進</span>'
                : '<span class="pill" style="background:rgba(245,158,11,0.16); color:var(--accent-amber); border-color:rgba(245,158,11,0.35);">賣出</span>';
              const pnlHtml = r.side === 'SELL' && r.realizedTwd !== null
                ? `<span class="${r.realizedTwd >= 0 ? 'text-emerald' : 'text-rose'}" style="font-weight:700;">${r.realizedTwd >= 0 ? '+' : ''}$${fmtInt(r.realizedTwd)}${r.roi !== null ? ` <small>(${fmtPct(r.roi)})</small>` : ''}</span>`
                : '<span class="text-muted">-</span>';
              return `
                <tr>
                  <td class="font-mono ${r.hasDate ? '' : 'text-muted'}">${escapeHtml(r.date)}</td>
                  <td>${sideBadge}</td>
                  <td class="font-mono" style="font-weight:700;">${escapeHtml(r.symbol)}</td>
                  <td><span class="pill">${escapeHtml(r.type)}</span></td>
                  <td class="font-mono">${escapeHtml(r.broker)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtDec(r.price)}</td>
                  <td class="font-mono" style="text-align:right;">${fmtDec(r.shares, 0)}</td>
                  <td class="font-mono mask-amount" style="text-align:right; font-weight:700;">$${fmtInt(r.amountTwd)}</td>
                  <td class="font-mono mask-amount" style="text-align:right;">${pnlHtml}</td>
                  <td class="text-muted">${escapeHtml(r.note)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  _renderHistoryTab(state, summary) {
    const sortCfg = this.sortState.history || { col: 'date', dir: 'desc' };
    const trades = StockCore.getSortedTrades(state, { col: sortCfg.col, dir: sortCfg.dir, limit: 100 });
    const totalCount = Array.isArray(state?.stock?.recentTrades) ? state.stock.recentTrades.length : trades.length;

    return `
      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <div class="card-title">風控策略配置比例 (防禦 / 進攻 / 樂透)</div>
          </div>
          <div style="display:flex; flex-direction:column; gap:14px;">
            ${summary.riskBreakdown.map((r) => `
              <div>
                <div style="display:flex; justify-content:space-between; font-size:13px; margin-bottom:5px;">
                  <span><strong>${r.type}</strong> (${r.count} 檔)</span>
                  <span class="font-mono mask-amount">$${fmtInt(r.marketTwd)} (${fmtPct(r.weight)} ｜ <span class="${r.roi >= 0 ? 'text-emerald' : 'text-rose'}">${r.roi >= 0 ? '▲ ' : '▼ '}${fmtPct(r.roi)}</span>)</span>
                </div>
                <div style="height:8px; background:var(--bg-subtle); border-radius:999px; overflow:hidden; border:1px solid var(--border-color);">
                  <div style="height:100%; width:${Math.min(100, Math.max(2, r.weight * 100))}%; background:var(--accent-blue);"></div>
                </div>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="card-title">進場交易明細 (最新 ${trades.length} 筆 / 共 ${totalCount} 筆)</div>
          </div>
          <div class="table-wrap" style="max-height:420px; overflow-y:auto;">
            <table class="data-table">
              <thead>
                <tr>
                  ${this._sortTh('history', 'date', '進場日', 'desc')}
                  ${this._sortTh('history', 'symbol', '代號', 'asc')}
                  <th>類型</th>
                  <th>券商</th>
                  ${this._sortTh('history', 'price', '進場價', 'desc', 'right')}
                  ${this._sortTh('history', 'shares', '股數', 'desc', 'right')}
                  ${this._sortTh('history', 'amount', '投入成本', 'desc', 'right')}
                  <th>備註</th>
                </tr>
              </thead>
              <tbody>
                ${trades.map((t) => `
                  <tr>
                    <td class="font-mono ${t.hasEntryDate ? '' : 'text-muted'}">${t.displayDate || t['進場日'] || t['建立時間'] || '-'}</td>
                    <td class="font-mono" style="font-weight:700;">${t['代號']}</td>
                    <td><span class="pill">${t['類型']}</span></td>
                    <td class="font-mono">${t['券商']}</td>
                    <td class="font-mono" style="text-align:right;">${fmtDec(t['進場價'])}</td>
                    <td class="font-mono" style="text-align:right;">${fmtDec(t['進場股數'], 0)}</td>
                    <td class="font-mono mask-amount" style="text-align:right; font-weight:700;">${fmtDec(t.costNative)}</td>
                    <td class="text-muted">${t['備註'] || ''}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  _bindHoldingsRowEvents(container, state, store, showToast) {
    container.querySelectorAll('#holdings-list-container th[data-st-sort-table]').forEach((th) => {
      th.addEventListener('click', () => {
        const tbl = th.getAttribute('data-st-sort-table');
        const col = th.getAttribute('data-st-sort-col');
        const def = th.getAttribute('data-st-sort-def') || 'desc';
        this._toggleSort(tbl, col, def);
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('#holdings-list-container [data-open-gs]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sym = btn.getAttribute('data-open-gs');
        if (sym && window.NIC_OpenGoodStock) window.NIC_OpenGoodStock(sym, 'all');
      });
    });

    container.querySelectorAll('#holdings-list-container [data-click-symbol]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const sym = tr.getAttribute('data-click-symbol');
        this.selectedSymbol = this.selectedSymbol === sym ? null : sym;
        this.selectedLotId = null;
        this.showBuyForSelected = false;
        this.render(container, store.getState(), store, showToast);
        if (this.selectedSymbol) {
          const panel = container.querySelector('#lot-drilldown-panel');
          if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
    });
  }

  _bindRebalanceRowEvents(container, state, store, showToast) {
    container.querySelectorAll('#rebalance-table-container th[data-st-sort-table]').forEach((th) => {
      th.addEventListener('click', () => {
        const tbl = th.getAttribute('data-st-sort-table');
        const col = th.getAttribute('data-st-sort-col');
        const def = th.getAttribute('data-st-sort-def') || 'desc';
        this._toggleSort(tbl, col, def);
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('#rebalance-table-container [data-jump-symbol]').forEach((td) => {
      td.addEventListener('click', () => {
        const sym = td.getAttribute('data-jump-symbol');
        if (window.NIC_Nav?.pushIntraView) {
          window.NIC_Nav.pushIntraView('stock-tracker', '權重再平衡', this.getViewSnapshot().state);
        }
        this.activeTab = 'holdings';
        this.selectedSymbol = sym;
        this.selectedLotId = null;
        this.showBuyForSelected = false;
        this.render(container, store.getState(), store, showToast);
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
      });
    });

    container.querySelectorAll('#rebalance-table-container [data-stock-weight]').forEach((input) => {
      input.addEventListener('change', (e) => {
        const symbol = input.getAttribute('data-stock-weight');
        const targetPct = e.target.value;
        StockCore.setStockTargetWeight(store.getState(), { symbol, targetPct }, store);
        this._updateRebalanceNumbersInPlace(container, store);
      });
    });
  }

  _bindEvents(container, state, store, showToast) {
    bindAiAdvisorPanel(container, this.aiAdvisorState, {
      state,
      defaultScope: 'stock',
      getPortfolioIntel: () => this._lastPortfolioIntel || analyzePortfolioIntel(store.getState()),
      rerender: () => this.render(container, store.getState(), store, showToast),
      showToast
    });
    const redAlertCb = container.querySelector('#filter-only-red-alerts');
    if (redAlertCb) {
      redAlertCb.addEventListener('change', () => {
        this.onlyRedAlerts = Boolean(redAlertCb.checked);
        this.render(container, store.getState(), store, showToast);
      });
    }
    container.querySelectorAll('[data-trim-sim-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.radarTrimMode = btn.getAttribute('data-trim-sim-mode') || 'LIVE';
        this.render(container, store.getState(), store, showToast);
      });
    });
    container.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.getAttribute('data-tab');
        this.render(container, store.getState(), store, showToast);
      });
    });

    // Quick strategy tag buttons in Add Trade form
    container.querySelectorAll('[data-append-trade-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.getAttribute('data-append-trade-tag');
        const noteInput = container.querySelector('#trade-input-note');
        if (!noteInput || !tag) return;
        const cur = String(noteInput.value || '').trim();
        if (!cur.includes(tag)) {
          noteInput.value = cur ? `${cur} ${tag}` : tag;
        }
      });
    });

    // Trade Records tab filter controls
    container.querySelectorAll('[data-trade-side]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.tradeFilterSide = btn.getAttribute('data-trade-side') || 'ALL';
        this.render(container, store.getState(), store, showToast);
      });
    });
    const tradeYearSel = container.querySelector('#select-trade-year');
    if (tradeYearSel) {
      tradeYearSel.addEventListener('change', (e) => {
        this.tradeFilterYear = e.target.value || 'ALL';
        this.render(container, store.getState(), store, showToast);
      });
    }
    const tradeSearch = container.querySelector('#input-trade-search');
    if (tradeSearch) {
      tradeSearch.addEventListener('input', (e) => {
        this.tradeQuery = e.target.value || '';
        const sortCfg = this.sortState.trades || { col: 'date', dir: 'desc' };
        const data = StockCore.getUnifiedTradeRecords(store.getState(), {
          side: this.tradeFilterSide,
          year: this.tradeFilterYear,
          query: this.tradeQuery,
          col: sortCfg.col,
          dir: sortCfg.dir
        });
        const sumEl = container.querySelector('#trades-summary-container');
        const tblEl = container.querySelector('#trades-table-container');
        if (sumEl) sumEl.innerHTML = this._renderTradesSummaryHtml(data.summary);
        if (tblEl) {
          tblEl.innerHTML = this._renderTradesTableHtml(data.records);
          tblEl.querySelectorAll('th[data-st-sort-table]').forEach((th) => {
            th.addEventListener('click', () => {
              const tbl = th.getAttribute('data-st-sort-table');
              const col = th.getAttribute('data-st-sort-col');
              const def = th.getAttribute('data-st-sort-def') || 'desc';
              this._toggleSort(tbl, col, def);
              this.render(container, store.getState(), store, showToast);
            });
          });
        }
      });
    }

    // Universal column sorting
    container.querySelectorAll('th[data-st-sort-table]').forEach((th) => {
      th.addEventListener('click', () => {
        const tbl = th.getAttribute('data-st-sort-table');
        const col = th.getAttribute('data-st-sort-col');
        const def = th.getAttribute('data-st-sort-def') || 'desc';
        this._toggleSort(tbl, col, def);
        this.render(container, store.getState(), store, showToast);
      });
    });

    // Quick toggle buttons for Lot sorting (by Date vs by Cost Amount)
    container.querySelectorAll('[data-lot-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const col = btn.getAttribute('data-lot-sort');
        this._toggleSort('lots', col, 'desc');
        this.render(container, store.getState(), store, showToast);
      });
    });

    const toggleBtn = container.querySelector('#btn-toggle-trade-form');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        this.showAddForm = !this.showAddForm;
        this.render(container, store.getState(), store, showToast);
      });
    }

    container.querySelectorAll('[data-click-symbol]').forEach((row) => {
      row.addEventListener('click', () => {
        const sym = row.getAttribute('data-click-symbol');
        if (this.selectedSymbol === sym) {
          this.selectedSymbol = null;
          this.selectedLotId = null;
        } else {
          this.selectedSymbol = sym;
          this.selectedLotId = null;
          this.showBuyForSelected = false;
          this.showClosedLots = false;
        }
        this.render(container, store.getState(), store, showToast);
        if (this.selectedSymbol) {
          const panel = container.querySelector('#lot-drilldown-panel');
          if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
    });

    const closePanelBtn = container.querySelector('#btn-close-lots-panel');
    if (closePanelBtn) {
      closePanelBtn.addEventListener('click', () => {
        this.selectedSymbol = null;
        this.selectedLotId = null;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const buySameBtn = container.querySelector('#btn-buy-same-symbol');
    if (buySameBtn) {
      buySameBtn.addEventListener('click', () => {
        this.showBuyForSelected = !this.showBuyForSelected;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const openGsBtn = container.querySelector('#btn-open-goodstock-for-symbol');
    if (openGsBtn) {
      openGsBtn.addEventListener('click', () => {
        const sym = openGsBtn.getAttribute('data-gs-symbol') || this.selectedSymbol;
        if (window.NIC_OpenGoodStock) window.NIC_OpenGoodStock(sym, 'all');
      });
    }

    const toggleClosedBtn = container.querySelector('#btn-toggle-closed-lots');
    if (toggleClosedBtn) {
      toggleClosedBtn.addEventListener('click', () => {
        this.showClosedLots = !this.showClosedLots;
        this.render(container, store.getState(), store, showToast);
      });
    }

    container.querySelectorAll('[data-select-lot]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const lotId = btn.getAttribute('data-select-lot');
        this.selectedLotId = this.selectedLotId === lotId ? null : lotId;
        this.editingLotId = null;
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('[data-edit-lot]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const lotId = btn.getAttribute('data-edit-lot');
        this.editingLotId = this.editingLotId === lotId ? null : lotId;
        this.selectedLotId = null;
        this.showBuyForSelected = false;
        this.render(container, store.getState(), store, showToast);
      });
    });

    const cancelLotEditBtn = container.querySelector('#btn-cancel-lot-edit');
    if (cancelLotEditBtn) {
      cancelLotEditBtn.addEventListener('click', () => {
        this.editingLotId = null;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const lotEditForm = container.querySelector('#form-lot-edit');
    if (lotEditForm) {
      lotEditForm.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const fd = new FormData(lotEditForm);
          const rec = StockCore.updateTrade(store.getState(), Object.fromEntries(fd.entries()), store);
          showToast(`✅ 已更新 ${rec['代號']} 庫存明細（${rec['進場股數']} 股 @ ${rec['進場價']}，券商 ${rec['券商']}）`);
          this.editingLotId = null;
          this.render(container, store.getState(), store, showToast);
        } catch (err) {
          showToast(`錯誤：${err.message}`);
        }
      });
    }

    const cancelLotBtn = container.querySelector('#btn-cancel-lot-exit');
    if (cancelLotBtn) {
      cancelLotBtn.addEventListener('click', () => {
        this.selectedLotId = null;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const lotExitForm = container.querySelector('#form-lot-exit');
    if (lotExitForm) {
      lotExitForm.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const fd = new FormData(lotExitForm);
          const rec = StockCore.addExit(store.getState(), Object.fromEntries(fd.entries()), store);
          showToast(`已從指定批次賣出 ${rec['出場股數']} 股 @ ${rec['出場價']}`);
          this.selectedLotId = null;
          this.render(container, store.getState(), store, showToast);
        } catch (err) {
          showToast(`錯誤：${err.message}`);
        }
      });
    }

    const mktEl = container.querySelector('#filter-market');
    if (mktEl) {
      mktEl.addEventListener('change', (e) => {
        this.filterMarket = e.target.value;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const typeEl = container.querySelector('#filter-type');
    if (typeEl) {
      typeEl.addEventListener('change', (e) => {
        this.filterType = e.target.value;
        this.render(container, store.getState(), store, showToast);
      });
    }

    const qEl = container.querySelector('#filter-query');
    if (qEl) {
      let isComposing = false;
      const updateHoldingsList = () => {
        const listContainer = container.querySelector('#holdings-list-container');
        if (!listContainer) return;
        const curState = store.getState();
        const filtered = this._sortHoldingsList(StockCore.filterHoldings(curState, {
          market: this.filterMarket,
          type: this.filterType,
          query: this.searchQuery
        }));
        listContainer.innerHTML = this._renderHoldingsTableAndCards(filtered);
        this._bindHoldingsRowEvents(container, curState, store, showToast);
      };

      qEl.addEventListener('compositionstart', () => { isComposing = true; });
      qEl.addEventListener('compositionend', (e) => {
        isComposing = false;
        this.searchQuery = e.target.value;
        updateHoldingsList();
      });
      qEl.addEventListener('input', (e) => {
        this.searchQuery = e.target.value;
        if (!isComposing) {
          updateHoldingsList();
        }
      });
    }

    const addTradeForm = container.querySelector('#form-add-trade');
    if (addTradeForm) {
      const symbolInp = addTradeForm.querySelector('#trade-input-symbol');
      const brokerSel = addTradeForm.querySelector('#trade-input-broker');
      const priceInp = addTradeForm.querySelector('#trade-input-price');
      const sharesInp = addTradeForm.querySelector('#trade-input-shares');
      const feeInp = addTradeForm.querySelector('#trade-input-fee');
      const previewEl = addTradeForm.querySelector('#trade-fee-preview');

      // Auto-select broker 'B' for TW stocks unless the user manually changed broker
      if (symbolInp && brokerSel) {
        let userChangedBroker = false;
        brokerSel.addEventListener('change', () => { userChangedBroker = true; });
        const syncTwBroker = () => {
          if (userChangedBroker) return;
          const symVal = String(symbolInp.value || '').trim().toUpperCase();
          if (/\.(TW|TWO)$/.test(symVal) || /^\d{4,6}[A-Z]?$/.test(symVal)) {
            brokerSel.value = 'B';
          }
        };
        symbolInp.addEventListener('input', syncTwBroker);
        symbolInp.addEventListener('change', syncTwBroker);
      }

      const updateFeePreview = () => {
        if (!previewEl) return;
        const p = toNum(priceInp?.value, 0);
        const s = toNum(sharesInp?.value, 0);
        const f = Math.max(0, toNum(feeInp?.value, 0));
        if (p > 0 && s > 0) {
          const rawTotal = p * s;
          const total = rawTotal + f;
          const effPrice = Math.round((total / s) * 10000) / 10000;
          previewEl.innerHTML = f > 0
            ? `試算：成交 <strong>${fmtDec(rawTotal)}</strong> + 手續費 <strong>${fmtDec(f)}</strong> = 總成本 <strong>${fmtDec(total)}</strong> ｜ 寫入進場單價：<strong style="color:var(--accent-blue);">${effPrice}</strong>`
            : `試算：總成本 <strong>${fmtDec(rawTotal)}</strong>（手續費 0）｜ 寫入進場單價：<strong style="color:var(--accent-blue);">${p}</strong>`;
        } else {
          previewEl.textContent = '輸入成交單價、股數與手續費後，將即時預覽折算後之含手續費進場價';
        }
      };

      [priceInp, sharesInp, feeInp].forEach((inp) => {
        if (inp) inp.addEventListener('input', updateFeePreview);
      });

      addTradeForm.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const fd = new FormData(addTradeForm);
          const rec = StockCore.addTrade(store.getState(), Object.fromEntries(fd.entries()), store);
          const feeMsg = rec.fee > 0 ? ` (含手續費 ${rec.fee}，折算進場價 ${rec['進場價']})` : '';
          showToast(`已新增買進 ${rec['代號']}：${rec['進場股數']} 股 @ ${rec['進場價']}${feeMsg}`);
          this.showAddForm = false;
          this.showBuyForSelected = false;
          this.selectedSymbol = rec['代號'];
          this.render(container, store.getState(), store, showToast);
        } catch (err) {
          showToast(`錯誤：${err.message}`);
        }
      });
    }

    const wlForm = container.querySelector('#form-watchlist');
    if (wlForm) {
      wlForm.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const fd = new FormData(wlForm);
          const rec = StockCore.upsertWatchlist(store.getState(), Object.fromEntries(fd.entries()), store);
          showToast(`已更新觀察清單：${rec['代號']} 公允價 ${rec['公允價格']}`);
          this.render(container, store.getState(), store, showToast);
        } catch (err) {
          showToast(`錯誤：${err.message}`);
        }
      });
    }

    const saveInlineWatchlist = (symbol, market, rawVal) => {
      try {
        const rec = StockCore.upsertWatchlist(store.getState(), { symbol, market, fairPrice: Number(rawVal) }, store);
        showToast(`✅ 已更新 ${rec['代號']} 公允價格為 ${rec['公允價格']}（已排入雲端同步）`);
        this.render(container, store.getState(), store, showToast);
      } catch (err) {
        showToast(`⚠️ 更新失敗：${err.message}`);
      }
    };
    container.querySelectorAll('[data-wl-fair-save]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sym = btn.getAttribute('data-wl-fair-save');
        const mkt = btn.getAttribute('data-wl-market') || 'US';
        const inp = container.querySelector(`[data-wl-fair-input="${sym}"]`);
        if (inp) saveInlineWatchlist(sym, mkt, inp.value);
      });
    });
    container.querySelectorAll('[data-wl-fair-input]').forEach((inp) => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveInlineWatchlist(inp.getAttribute('data-wl-fair-input'), inp.getAttribute('data-wl-market') || 'US', inp.value);
        }
      });
    });

    container.querySelectorAll('[data-open-gs]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sym = btn.getAttribute('data-open-gs');
        if (sym && window.NIC_OpenGoodStock) window.NIC_OpenGoodStock(sym, 'all');
      });
    });

    container.querySelectorAll('[data-wl-open-gs]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sym = btn.getAttribute('data-wl-open-gs');
        if (window.NIC_OpenGoodStock) window.NIC_OpenGoodStock(sym, 'all');
      });
    });

    container.querySelectorAll('[data-select-pool]').forEach((el) => {
      el.addEventListener('click', () => {
        this.rebalancePool = el.getAttribute('data-select-pool');
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('[data-calc-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.rebalanceCalcMode = btn.getAttribute('data-calc-mode');
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('[data-type-weight]').forEach((input) => {
      input.addEventListener('change', (e) => {
        const type = input.getAttribute('data-type-weight');
        const targetPct = e.target.value;
        StockCore.setTypeTargetWeight(store.getState(), { type, targetPct }, store);
        showToast(`已更新【${type}】第一層目標比例為 ${targetPct || 0}%`);
        this._updateRebalanceNumbersInPlace(container, store);
      });
    });

    container.querySelectorAll('[data-stock-weight]').forEach((input) => {
      input.addEventListener('change', (e) => {
        const symbol = input.getAttribute('data-stock-weight');
        const targetPct = e.target.value;
        StockCore.setStockTargetWeight(store.getState(), { symbol, targetPct }, store);
        this._updateRebalanceNumbersInPlace(container, store);
      });
    });

    const autoCostBtn = container.querySelector('#btn-autofill-pool-cost');
    if (autoCostBtn) {
      autoCostBtn.addEventListener('click', () => {
        StockCore.autoFillPoolWeights(store.getState(), { poolType: this.rebalancePool, basis: 'cost' }, store);
        showToast(`已依【${this.rebalancePool}】目前成本佔比帶入目標%`);
        this.render(container, store.getState(), store, showToast);
      });
    }

    const autoMktBtn = container.querySelector('#btn-autofill-pool-mkt');
    if (autoMktBtn) {
      autoMktBtn.addEventListener('click', () => {
        StockCore.autoFillPoolWeights(store.getState(), { poolType: this.rebalancePool, basis: 'market' }, store);
        showToast(`已依【${this.rebalancePool}】目前現值佔比帶入目標%`);
        this.render(container, store.getState(), store, showToast);
      });
    }

    const clearPoolBtn = container.querySelector('#btn-clear-pool-weights');
    if (clearPoolBtn) {
      clearPoolBtn.addEventListener('click', () => {
        StockCore.autoFillPoolWeights(store.getState(), { poolType: this.rebalancePool, basis: 'clear' }, store);
        showToast(`已清空【${this.rebalancePool}】池內目標%`);
        this.render(container, store.getState(), store, showToast);
      });
    }

    const rebQ = container.querySelector('#rebalance-query');
    if (rebQ) {
      let isComposingReb = false;
      const updateRebalanceTable = () => {
        const tableContainer = container.querySelector('#rebalance-table-container');
        if (!tableContainer) return;
        const curState = store.getState();
        const reb = StockCore.getRebalanceComparison(curState, {
          activePool: this.rebalancePool,
          calcMode: this.rebalanceCalcMode,
          query: this.rebalanceQuery
        });
        const sortedTier2 = this._sortTier2Rows(reb.tier2Rows);
        tableContainer.innerHTML = this._renderRebalanceTable(sortedTier2);
        this._bindRebalanceRowEvents(container, curState, store, showToast);
      };

      rebQ.addEventListener('compositionstart', () => { isComposingReb = true; });
      rebQ.addEventListener('compositionend', (e) => {
        isComposingReb = false;
        this.rebalanceQuery = e.target.value;
        updateRebalanceTable();
      });
      rebQ.addEventListener('input', (e) => {
        this.rebalanceQuery = e.target.value;
        if (!isComposingReb) {
          updateRebalanceTable();
        }
      });
    }

    const refreshPriceBtn = container.querySelector('#btn-force-refresh-prices');
    if (refreshPriceBtn) {
      refreshPriceBtn.addEventListener('click', async () => {
        refreshPriceBtn.disabled = true;
        refreshPriceBtn.textContent = '⏳ 正在抓取最新收盤價...';
        try {
          await store.syncWithCloud({ forceRefresh: true, pushFirst: true, silent: true });
          const res = await StockCore.refreshLivePrices(store.getState(), store);
          if (res.updatedCount > 0) {
            const failNote = res.failedSymbols.length ? `（${res.failedSymbols.length} 檔維持原價）` : '';
            const sheetNote = res.sheetSynced
              ? '，並已同步寫回 Google Sheets (N_BD_C)！'
              : (res.sheetError ? `（N_BD_C 未寫回：${res.sheetError}）` : '');
            showToast(`✅ 已更新 ${res.updatedCount}/${res.totalCount} 檔最新市價${failNote}${sheetNote}`);
          } else {
            showToast('⚠️ 無法從行情 API 取得新價格，請稍後再試或檢查網路');
          }
          this.render(container, store.getState(), store, showToast);
        } catch (err) {
          showToast(`⚠️ 刷新失敗：${err?.message || err}`);
          refreshPriceBtn.disabled = false;
          refreshPriceBtn.textContent = '🔄 強制刷新現價';
        }
      });
    }

    container.querySelectorAll('[data-filter-market-card]').forEach((card) => {
      card.addEventListener('click', () => {
        const mkt = card.getAttribute('data-filter-market-card');
        this.filterMarket = this.filterMarket === mkt ? 'ALL' : mkt;
        this.activeTab = 'holdings';
        this.render(container, store.getState(), store, showToast);
      });
    });

    container.querySelectorAll('[data-jump-symbol]').forEach((cell) => {
      cell.addEventListener('click', () => {
        const sym = cell.getAttribute('data-jump-symbol');
        if (window.NIC_Nav?.pushIntraView) {
          window.NIC_Nav.pushIntraView('stock-tracker', '權重再平衡', this.getViewSnapshot().state);
        }
        this.activeTab = 'holdings';
        this.selectedSymbol = sym;
        this.selectedLotId = null;
        this.render(container, store.getState(), store, showToast);
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
      });
    });
  }
}
