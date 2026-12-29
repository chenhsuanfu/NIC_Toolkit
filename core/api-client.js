import { store } from './store.js';

/**
 * Cloud Sync Client for Google Apps Script (GAS) Unified JSON API
 * Strictly adheres to Zero-Secret & Token-Verified Append-Only architecture.
 */
export class GasApiClient {
  static getCredentials() {
    const cfg = store.getConfig();
    return {
      gasUrl: (cfg.gasUrl || '').trim(),
      apiToken: (cfg.apiToken || '').trim(),
      mode: cfg.mode || 'sandbox'
    };
  }

  static isConfigured() {
    const { gasUrl, apiToken } = this.getCredentials();
    return Boolean(gasUrl && apiToken);
  }

  /**
   * Generate a 1-click pairing URL for iPhone / secondary devices
   */
  static generatePairingUrl() {
    const { gasUrl, apiToken, mode } = this.getCredentials();
    const obj = { gasUrl, apiToken, mode };
    try {
      const raw = localStorage.getItem('nic_twse_radar_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        const radarFrag = {};
        if (parsed?.finmindToken) radarFrag.t = parsed.finmindToken;
        if (parsed?.params) radarFrag.p = parsed.params;
        if (Object.keys(radarFrag).length) obj.radar = radarFrag;
      }
    } catch (_) {}
    const payload = btoa(JSON.stringify(obj));
    const base = window.location.origin + window.location.pathname;
    return `${base}?pair=${encodeURIComponent(payload)}`;
  }

  /**
   * Pull latest snapshot from Google Sheets (via GAS CacheService / SpreadsheetApp)
   */
  static async pullSnapshot(forceRefresh = false) {
    const { gasUrl, apiToken, mode } = this.getCredentials();
    if (!gasUrl || !apiToken) {
      throw new Error('尚未設定 Google Apps Script API 網址或通行金鑰 (API Token)');
    }

    if (mode === 'cloud' && store.getSyncQueue().length > 0) {
      await store.pushPendingQueue({ silent: false });
    }

    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'snapshot',
        token: apiToken,
        refresh: Boolean(forceRefresh)
      })
    });

    if (!res.ok) {
      throw new Error(`雲端回應錯誤 (HTTP ${res.status})`);
    }

    const json = await res.json();
    if (!json.ok) {
      throw new Error(json.error || '驗證失敗或試算表讀取錯誤');
    }

    store.replaceStateFromCloud(json.data);
    return json.data;
  }

  /**
   * Push queued local mutations to Google Sheets (Append-Only to protect formulas)
   */
  static async pushPendingQueue() {
    return store.pushPendingQueue({ silent: false });
  }

  /**
   * Pure proxy call to GAS: fetch any US stock (including off-index small/mid-cap tickers)
   * without touching Google Sheets.
   */
  static async fetchUsStockHealth(symbol, { refresh = false } = {}) {
    const { gasUrl, apiToken } = this.getCredentials();
    if (!gasUrl || !apiToken) {
      throw new Error('尚未設定 GAS 雲端連線，無法即時抓取索引外冷門美股（請至「設定」完成配對）');
    }
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'fetchUsStockHealth',
        token: apiToken,
        symbol: String(symbol || '').trim().toUpperCase(),
        refresh: Boolean(refresh)
      })
    });
    if (!res.ok) {
      throw new Error(`GAS 代理回應錯誤 (HTTP ${res.status})`);
    }
    const json = await res.json();
    if (!json.ok) {
      throw new Error(json.error || '無法抓取該美股資料（若尚未更新 GAS，請將新版 Code.gs 重新部署）');
    }
    return json.data;
  }

  /**
   * Optional Gemini API Valuation Calibration via GAS proxy.
   */
  static async analyzeStockValuation(payload, { refresh = false } = {}) {
    const { gasUrl, apiToken } = this.getCredentials();
    if (!gasUrl || !apiToken) {
      throw new Error('尚未設定 GAS 雲端連線，請先完成配對，或使用「📋 複製 AI 估值 Prompt」貼至 Google AI Pro');
    }
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'analyzeStockValuation',
        token: apiToken,
        payload,
        refresh: Boolean(refresh)
      })
    });
    if (!res.ok) {
      throw new Error(`GAS AI 代理回應錯誤 (HTTP ${res.status})`);
    }
    const json = await res.json();
    if (!json.ok) {
      throw new Error(json.error || 'AI 估值診斷失敗（請確認已重新部署新版 Code.gs）');
    }
    return json.data;
  }
}
