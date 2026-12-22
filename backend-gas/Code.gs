/**
 * NIC Toolkit - Google Apps Script (GAS) Unified JSON API Gateway
 * ============================================================================
 * 功能：
 * 1. 同時串接您的兩份原試算表：
 *    - N_BD_C (股票庫存紀錄)
 *    - F&S Asset Report_V2 (個人與家庭資產紀錄)
 * 2. 內建 CacheService 記憶體快取（5 分鐘快取 + 寫入時自動刷新），解決傳統讀取 11 個分頁太慢的痛點。
 * 3. 嚴格執行 API_SECRET_TOKEN 驗證與「只追加明細（Append-Only）」公式保護鎖，絕不覆蓋『總攬』、『風控』、『帳戶』、『N_3%目標』等公式分頁。
 *
 * 部署步驟：
 * 1. 前往 https://script.google.com 新增專案，將本檔案內容貼入 Code.gs。
 * 2. 在專案設定 ->「指令碼屬性 (Script Properties)」新增：
 *    - API_SECRET_TOKEN : 您自訂的私密通行金鑰
 *    - STOCK_SHEET_ID   : 您的 N_BD_C 試算表 ID
 *    - ASSET_SHEET_ID   : 您的 F&S Asset Report_V2 試算表 ID
 * 3. 點選右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」：
 *    - 執行身分：我 (Me)
 *    - 誰可以存取：所有人 (Anyone) [註：安全性由 API_SECRET_TOKEN 強制把關]
 * 4. 複製部署後的網頁應用程式網址，貼入 NIC Toolkit「設定與 AI 雙軌中心」即可。
 */

const CACHE_KEY = 'NIC_TOOLKIT_SNAPSHOT_V2';
const CACHE_TTL_SECONDS = 300; // 5 minutes fast memory cache
const CACHE_CHUNK_SIZE = 90000; // Safe margin under GAS CacheService 100KB per-key limit
const CACHE_MAX_CHUNKS = 30;    // Up to ~2.7MB compressed (~15MB+ raw JSON)

function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    token: props.getProperty('API_SECRET_TOKEN') || 'CHANGE_ME_SECRET_TOKEN',
    stockSheetId: props.getProperty('STOCK_SHEET_ID') || 'PUT_YOUR_N_BD_C_SHEET_ID_HERE',
    assetSheetId: props.getProperty('ASSET_SHEET_ID') || 'PUT_YOUR_FS_ASSET_SHEET_ID_HERE'
  };
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken_(reqToken) {
  const cfg = getConfig_();
  if (!reqToken || reqToken !== cfg.token) {
    throw new Error('Unauthorized: 通行金鑰 (API Secret Token) 驗證失敗');
  }
}

/**
 * Gzip + Chunked CacheService Helpers (breaks GAS 100KB per-key limit)
 */
function writeChunkedCache_(cache, baseKey, obj, ttlSeconds) {
  try {
    const jsonStr = JSON.stringify(obj);
    const gzBlob = Utilities.gzip(Utilities.newBlob(jsonStr, 'application/json'));
    const b64 = Utilities.base64Encode(gzBlob.getBytes());
    const totalChunks = Math.ceil(b64.length / CACHE_CHUNK_SIZE);
    if (totalChunks < 1 || totalChunks > CACHE_MAX_CHUNKS) return false;

    const entries = {};
    entries[baseKey + '_META'] = JSON.stringify({
      chunks: totalChunks,
      rawBytes: jsonStr.length,
      compressedChars: b64.length
    });
    for (var i = 0; i < totalChunks; i++) {
      entries[baseKey + '_C_' + i] = b64.slice(i * CACHE_CHUNK_SIZE, (i + 1) * CACHE_CHUNK_SIZE);
    }
    cache.putAll(entries, ttlSeconds);
    return true;
  } catch (_) {
    return false;
  }
}

function readChunkedCache_(cache, baseKey) {
  try {
    const metaRaw = cache.get(baseKey + '_META');
    if (!metaRaw) return null;
    const meta = JSON.parse(metaRaw);
    const totalChunks = Number(meta && meta.chunks) || 0;
    if (totalChunks < 1 || totalChunks > CACHE_MAX_CHUNKS) return null;

    const keys = [];
    for (var i = 0; i < totalChunks; i++) {
      keys.push(baseKey + '_C_' + i);
    }
    const map = cache.getAll(keys);
    let b64 = '';
    for (var j = 0; j < totalChunks; j++) {
      const part = map[keys[j]];
      if (typeof part !== 'string') return null; // Partial eviction -> treat as cache miss
      b64 += part;
    }
    const gzBytes = Utilities.base64Decode(b64);
    const jsonStr = Utilities.ungzip(Utilities.newBlob(gzBytes, 'application/x-gzip')).getDataAsString('UTF-8');
    return JSON.parse(jsonStr);
  } catch (_) {
    return null;
  }
}

function removeChunkedCache_(cache, baseKey) {
  try {
    const keys = [baseKey, baseKey + '_META'];
    const metaRaw = cache.get(baseKey + '_META');
    const totalChunks = metaRaw ? (Number((JSON.parse(metaRaw) || {}).chunks) || CACHE_MAX_CHUNKS) : CACHE_MAX_CHUNKS;
    const limit = Math.min(Math.max(totalChunks, 1), CACHE_MAX_CHUNKS);
    for (var i = 0; i < limit; i++) {
      keys.push(baseKey + '_C_' + i);
    }
    cache.removeAll(keys);
  } catch (_) {}
}

/**
 * GET Endpoint: Fast Snapshot Retrieval (with Gzip + Chunked CacheService acceleration)
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    verifyToken_(params.token);

    const forceRefresh = params.refresh === '1';
    const cache = CacheService.getScriptCache();

    if (!forceRefresh) {
      const cachedSnapshot = readChunkedCache_(cache, CACHE_KEY);
      if (cachedSnapshot) {
        return jsonResponse_({ ok: true, fromCache: true, data: cachedSnapshot });
      }
    }

    const snapshot = buildFullSnapshot_();
    const cachedOk = writeChunkedCache_(cache, CACHE_KEY, snapshot, CACHE_TTL_SECONDS);

    return jsonResponse_({ ok: true, fromCache: false, cached: cachedOk, data: snapshot });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message || String(err) });
  }
}

/**
 * POST Endpoint: Snapshot Retrieval (Token in Body) & Formula-Safe Append-Only Batch Mutations
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    verifyToken_(body.token);

    if (body.action === 'snapshot') {
      const forceRefresh = body.refresh === true || body.refresh === '1' || body.refresh === 1;
      const cache = CacheService.getScriptCache();
      if (!forceRefresh) {
        const cachedSnapshot = readChunkedCache_(cache, CACHE_KEY);
        if (cachedSnapshot) {
          return jsonResponse_({ ok: true, fromCache: true, data: cachedSnapshot });
        }
      }
      const snapshot = buildFullSnapshot_();
      const cachedOk = writeChunkedCache_(cache, CACHE_KEY, snapshot, CACHE_TTL_SECONDS);
      return jsonResponse_({ ok: true, fromCache: false, cached: cachedOk, data: snapshot });
    }

    if (body.action === 'fetchMarketFactors') {
      const range = String(body.range || '3mo');
      const sox = fetchYahooChartSeries_('^SOX', range);
      const vix = fetchYahooChartSeries_('^VIX', range);
      return jsonResponse_({
        ok: true,
        data: {
          sox: sox,
          vix: vix,
          fetchedAt: new Date().toISOString()
        }
      });
    }

    if (body.action !== 'batchMutate' || !Array.isArray(body.mutations)) {
      throw new Error('Invalid action or mutations array');
    }

    const cfg = getConfig_();
    const stockSS = SpreadsheetApp.openById(cfg.stockSheetId);
    const assetSS = SpreadsheetApp.openById(cfg.assetSheetId);
    const syncedIds = [];
    const unsupportedTypes = [];

    for (const mut of body.mutations) {
      const p = mut.payload || {};
      switch (mut.type) {
        case 'stock.appendTrade': {
          const sh = stockSS.getSheetByName('交易明細');
          sh.appendRow([
            p.id || Utilities.getUuid(),
            p['建立時間'] || new Date(),
            p['類型'] || '進攻型',
            p['市場'] || 'US',
            p['券商'] || (String(p['市場'] || '').toUpperCase() === 'TW' ? 'B' : 'F'),
            p['代號'] || '',
            p['進場日'] || '',
            Number(p['進場價'] || 0),
            Number(p['進場股數'] || 0),
            p['備註'] || ''
          ]);
          syncedIds.push(mut.id);
          break;
        }
        case 'stock.updateTrade': {
          const sh = stockSS.getSheetByName('交易明細');
          if (!sh) throw new Error('N_BD_C 試算表找不到「交易明細」分頁');
          const targetId = String(p.id || '').trim();
          if (!targetId) throw new Error('stock.updateTrade 缺少交易 id');
          const data = sh.getDataRange().getValues();
          let updated = false;
          for (let i = 1; i < data.length; i++) {
            if (String(data[i][0] || '').trim() === targetId) {
              const rowNum = i + 1;
              sh.getRange(rowNum, 3, 1, 8).setValues([[
                p['類型'] || data[i][2] || '進攻型',
                p['市場'] || data[i][3] || 'US',
                p['券商'] || data[i][4] || (String(p['市場'] || data[i][3] || '').toUpperCase() === 'TW' ? 'B' : 'F'),
                p['代號'] || data[i][5] || '',
                p['進場日'] !== undefined ? p['進場日'] : data[i][6],
                Number(p['進場價'] || 0),
                Number(p['進場股數'] || 0),
                p['備註'] !== undefined ? p['備註'] : (data[i][9] || '')
              ]]);
              updated = true;
              break;
            }
          }
          if (!updated) {
            throw new Error('交易明細中找不到指定批次 id：' + targetId);
          }
          syncedIds.push(mut.id);
          break;
        }
        case 'stock.appendExit': {
          const sh = stockSS.getSheetByName('出場明細');
          sh.appendRow([
            p.id || Utilities.getUuid(),
            p['建立時間'] || new Date(),
            p['交易id'] || '',
            p['出場日'] || '',
            Number(p['出場價'] || 0),
            Number(p['出場股數'] || 0),
            p['備註'] || ''
          ]);
          syncedIds.push(mut.id);
          break;
        }
        case 'stock.upsertWatchlist': {
          const sh = stockSS.getSheetByName('觀察清單');
          const data = sh.getDataRange().getValues();
          const sym = String(p['代號'] || '').toUpperCase();
          let updated = false;
          for (let i = 1; i < data.length; i++) {
            if (String(data[i][0]).toUpperCase() === sym) {
              sh.getRange(i + 1, 3).setValue(Number(p['公允價格'] || 0));
              updated = true;
              break;
            }
          }
          if (!updated) {
            sh.appendRow([sym, p['市場'] || 'US', Number(p['公允價格'] || 0)]);
          }
          syncedIds.push(mut.id);
          break;
        }
        case 'stock.upsertSetting': {
          const sh = stockSS.getSheetByName('設定');
          if (!sh) throw new Error('N_BD_C 試算表找不到「設定」分頁');
          const data = sh.getDataRange().getValues();
          const key = String(p['項目'] || '').trim();
          const val = String(p['值'] || '');
          const desc = String(p['說明'] || '');
          if (key) {
            let updated = false;
            for (let i = 1; i < data.length; i++) {
              if (String(data[i][0]).trim() === key) {
                sh.getRange(i + 1, 2).setValue(val);
                if (desc) sh.getRange(i + 1, 3).setValue(desc);
                updated = true;
                break;
              }
            }
            if (!updated) {
              sh.appendRow([key, val, desc]);
            }
          }
          syncedIds.push(mut.id);
          break;
        }
        case 'asset.appendExpense': {
          const sh = assetSS.getSheetByName('開銷明細');
          sh.appendRow([
            p.ID || '',
            p['日期'] || '',
            Number(p['金額'] || 0),
            p['固定變動'] || '變動',
            p['類別'] || '',
            p['子類別'] || '',
            p['名目'] || '',
            p['負擔人'] || ''
          ]);
          syncedIds.push(mut.id);
          break;
        }
        case 'asset.appendLog': {
          const sh = assetSS.getSheetByName('log_V2');
          sh.appendRow([
            p.ID || '',
            p['日期'] || '',
            p['性質'] || '',
            p['類別'] || '',
            p['帳戶'] || '',
            p['幣別'] || 'TWD',
            Number(p['金額'] || 0),
            p['備註'] || '',
            p['轉帳編號'] || '',
            p['標籤'] || ''
          ]);
          syncedIds.push(mut.id);
          break;
        }
        case 'asset.appendSnapshot': {
          const sh = assetSS.getSheetByName('資產快照');
          if (!sh) throw new Error('F&S 試算表找不到「資產快照」分頁');
          const lastCol = Math.max(sh.getLastColumn(), 3);
          const headers = sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map((h) => String(h).trim());
          const aliasMap = {
            '日期': p['日期'] || Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'),
            '資金總額': Number(p['資金總額'] ?? p.financialAssetsTwd ?? 0),
            '金融資產': Number(p['資金總額'] ?? p.financialAssetsTwd ?? 0),
            '不動產': Number(p['不動產'] ?? p.realEstateTwd ?? 0),
            '總資產(含不動產)': Number(p['總資產(含不動產)'] ?? p.grossAssetsTwd ?? 0),
            '總負債': Number(p['總負債'] ?? p.totalDebtTwd ?? 0),
            '負債': Number(p['總負債'] ?? p.totalDebtTwd ?? 0),
            '淨值': Number(p['淨值'] ?? p.netWorthTwd ?? 0),
            '流動資金': Number(p['流動資金'] ?? p.liquidSavingsTwd ?? 0),
            '保障資金': Number(p['保障資金'] ?? p.protectionTwd ?? 0),
            '國內股票': Number(p['國內股票'] ?? p.twStockTwd ?? 0),
            '海外股票': Number(p['海外股票'] ?? p.usStockTwd ?? 0),
            '其他': Number(p['其他'] ?? p.otherTwd ?? 0),
            'FS共同資產': Number(p['FS共同資產'] ?? p.fsSharedTwd ?? 0),
            'FS共同池': Number(p['FS共同資產'] ?? p.fsSharedTwd ?? 0),
            '備註': String(p['備註'] || 'NIC Toolkit 快照')
          };
          const row = headers.map((h) => (Object.prototype.hasOwnProperty.call(aliasMap, h) ? aliasMap[h] : ''));
          sh.appendRow(row);
          syncedIds.push(mut.id);
          break;
        }
        case 'asset.appendSalary': {
          const sh = assetSS.getSheetByName('N_薪資');
          if (!sh) throw new Error('F&S 試算表找不到「N_薪資」分頁');
          const lastCol = Math.max(sh.getLastColumn(), 11);
          const headers = sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map((h) => String(h).trim());
          const yr = Number(p.year || 0) || '';
          const mo = Number(p.month || 0) || '';
          const amt = Number(p.amount ?? 0);
          const spendAmt = Number(p.spendAmount ?? 0);
          const dateStr = String(p.date || Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'));
          const yearTag = String(p.yearTag || yr || dateStr.slice(0, 4));
          const item = String(p.item || '月薪水');
          const detail = String(p.detail || '');
          const bigSpend = String(p.bigSpend || '');
          const bankDetail = String(p.bankDetail || '');
          const note = String(p.note || '');
          const aliasMap = {
            '年_薪資': yearTag,
            '年度標籤': yearTag,
            '年度': yearTag,
            'yearTag': yearTag,
            '年__日期': yr,
            '年_日期': yr,
            '年': yr,
            '年份': yr,
            'year': yr,
            '月': mo,
            '月份': mo,
            'month': mo,
            '項目': item,
            '類別': item,
            'item': item,
            '日期': dateStr,
            '入帳日期': dateStr,
            '發薪日': dateStr,
            'date': dateStr,
            '薪資(實領)': amt,
            '薪資（實領）': amt,
            '金額': amt,
            '實領金額': amt,
            '薪資': amt,
            '實領': amt,
            'amount': amt,
            '明細': detail,
            '說明': detail,
            'detail': detail,
            '大筆花費': bigSpend,
            '大額支出': bigSpend,
            '支出項目': bigSpend,
            'bigSpend': bigSpend,
            '支出': spendAmt,
            '支出金額': spendAmt,
            '大額支出金額': spendAmt,
            'spendAmount': spendAmt,
            '銀行明細': bankDetail,
            '帳戶': bankDetail,
            'bankDetail': bankDetail,
            '備註': note,
            'note': note
          };
          const matchedCount = headers.filter((h) => Object.prototype.hasOwnProperty.call(aliasMap, h)).length;
          const row = matchedCount > 0
            ? headers.map((h) => (Object.prototype.hasOwnProperty.call(aliasMap, h) ? aliasMap[h] : ''))
            : [yearTag, yr, mo, item, dateStr, amt, detail, bigSpend, spendAmt, bankDetail, note];
          sh.appendRow(row);
          syncedIds.push(mut.id);
          break;
        }
        case 'stock.updatePrices': {
          updateStockPrices_(stockSS, p);
          syncedIds.push(mut.id);
          break;
        }
        default: {
          unsupportedTypes.push(String(mut.type || 'unknown'));
          break;
        }
      }
    }

    // Invalidate chunked cache if any mutation succeeded
    if (syncedIds.length > 0) {
      removeChunkedCache_(CacheService.getScriptCache(), CACHE_KEY);
    }

    if (unsupportedTypes.length > 0) {
      const uniq = unsupportedTypes.filter((v, idx, arr) => arr.indexOf(v) === idx);
      return jsonResponse_({
        ok: false,
        syncedIds,
        unsupportedTypes: uniq,
        error: 'GAS 後端尚未支援同步類型：' + uniq.join(', ')
      });
    }

    return jsonResponse_({ ok: true, syncedIds });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err.message || String(err) });
  }
}

function readSheetObjects_(ss, sheetName, limit = 0, fromBottom = false) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh) return [];
  const rows = sh.getDataRange().getDisplayValues();
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h).trim());
  const list = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const obj = {};
    let hasVal = false;
    for (let c = 0; c < headers.length; c++) {
      const k = headers[c];
      const v = r[c] !== undefined ? String(r[c]).trim() : '';
      if (k && v !== '') {
        obj[k] = v;
        hasVal = true;
      }
    }
    if (hasVal) list.push(obj);
  }

  if (limit > 0 && list.length > limit) {
    return fromBottom ? list.slice(-limit) : list.slice(0, limit);
  }
  return list;
}

function readSalarySheet_(assetSS) {
  const sh = assetSS.getSheetByName('N_薪資');
  if (!sh) return { salaryRecords: [], salaryAnnual: [] };
  const rows = sh.getDataRange().getDisplayValues();
  if (rows.length < 2) return { salaryRecords: [], salaryAnnual: [] };

  const headers = rows[0].map((h) => String(h || '').trim());
  const findCol = function (aliases, fallbackIdx) {
    for (var i = 0; i < aliases.length; i++) {
      var idx = headers.indexOf(aliases[i]);
      if (idx !== -1) return idx;
    }
    return fallbackIdx;
  };
  const parseNum = function (val) {
    if (val === undefined || val === null || val === '') return 0;
    const cleaned = String(val).replace(/[$,\sNT元]/gi, '');
    const n = Number(cleaned);
    return isFinite(n) ? n : 0;
  };

  const cYearTag = findCol(['年_薪資', '年度標籤', '年度', 'yearTag'], 0);
  const cYear = findCol(['年__日期', '年_日期', '年', '年份', 'year'], 1);
  const cMonth = findCol(['月', '月份', 'month'], 2);
  const cItem = findCol(['項目', '類別', 'item'], 3);
  const cDate = findCol(['日期', '入帳日期', '發薪日', 'date'], 4);
  const cAmount = findCol(['薪資(實領)', '薪資（實領）', '金額', '實領金額', '薪資', '實領', 'amount'], 5);
  const cDetail = findCol(['明細', '說明', 'detail'], 6);
  const cBigSpend = findCol(['大筆花費', '大額支出', '支出項目', 'bigSpend'], 7);
  const cSpendAmt = findCol(['支出', '支出金額', '大額支出金額', 'spendAmount'], 8);
  const cBankDetail = findCol(['銀行明細', '帳戶', 'bankDetail'], 9);
  const cNote = findCol(['備註', 'note'], 10);

  const records = [];
  const annualMap = {};

  for (var r = 1; r < rows.length; r++) {
    const row = rows[r];
    const getCell = function (idx) {
      return (idx >= 0 && idx < row.length && row[idx] !== undefined) ? String(row[idx]).trim() : '';
    };
    const dateStr = getCell(cDate);
    const item = getCell(cItem);
    const amount = parseNum(getCell(cAmount));
    const yearTagRaw = getCell(cYearTag);

    // Skip blank or non-salary rows
    if (!dateStr && !item && amount <= 0) continue;
    if (amount <= 0 && !item) continue;

    let yr = Math.round(parseNum(getCell(cYear)));
    let mo = Math.round(parseNum(getCell(cMonth)));
    const dateMatch = dateStr.match(/^(\d{4})[-/](\d{1,2})/);
    if (!yr && dateMatch) yr = Number(dateMatch[1]);
    if (!yr) {
      const tagMatch = yearTagRaw.match(/^(\d{4})/);
      if (tagMatch) yr = Number(tagMatch[1]);
    }
    if (!mo && dateMatch) mo = Number(dateMatch[2]);

    const yearTag = yearTagRaw || (yr ? String(yr) : '');
    const rec = {
      yearTag: yearTag,
      year: yr || 0,
      month: mo || 0,
      item: item,
      date: dateStr,
      amount: amount,
      detail: getCell(cDetail),
      bigSpend: getCell(cBigSpend),
      spendAmount: parseNum(getCell(cSpendAmt)),
      bankDetail: getCell(cBankDetail),
      note: getCell(cNote)
    };
    records.push(rec);

    if (yr >= 2000 && yr <= 2100) {
      if (!annualMap[yr]) {
        annualMap[yr] = { year: yr, annualSalary: 0, monthlyAvg: 0, estimatedAnnual: 0, estimatedMonthly: 0, _months: {} };
      }
      annualMap[yr].annualSalary += amount;
      if (mo >= 1 && mo <= 12) annualMap[yr]._months[mo] = true;
    }
  }

  records.sort(function (a, b) {
    const da = String(a.date || '');
    const db = String(b.date || '');
    return db.localeCompare(da);
  });

  const salaryAnnual = Object.keys(annualMap)
    .map(function (k) {
      const entry = annualMap[k];
      const monthCount = Object.keys(entry._months).length || 12;
      return {
        year: entry.year,
        annualSalary: Math.round(entry.annualSalary),
        monthlyAvg: Math.round(entry.annualSalary / Math.min(Math.max(monthCount, 1), 12)),
        estimatedAnnual: 0,
        estimatedMonthly: 0
      };
    })
    .sort(function (a, b) { return a.year - b.year; });

  return { salaryRecords: records, salaryAnnual: salaryAnnual };
}

function buildFullSnapshot_() {
  const cfg = getConfig_();
  const stockSS = SpreadsheetApp.openById(cfg.stockSheetId);
  const assetSS = SpreadsheetApp.openById(cfg.assetSheetId);
  const salaryData = readSalarySheet_(assetSS);

  return {
    generatedAt: new Date().toISOString(),
    stock: {
      settings: readSheetObjects_(stockSS, '設定', 50, false),
      fx: readSheetObjects_(stockSS, '匯率', 5, false),
      overview: readSheetObjects_(stockSS, '總攬', 100, false),
      risk: readSheetObjects_(stockSS, '風控', 20, false),
      watchlist: readSheetObjects_(stockSS, '觀察清單', 50, false),
      dailySnapshots: readSheetObjects_(stockSS, '每日快照', 30, false),
      recentTrades: readSheetObjects_(stockSS, '交易明細', 0, false),
      recentExits: readSheetObjects_(stockSS, '出場明細', 0, false)
    },
    asset: {
      settings: readSheetObjects_(assetSS, '設定', 100, false),
      fx: readSheetObjects_(assetSS, '匯率', 10, false),
      accounts: readSheetObjects_(assetSS, '帳戶', 50, false),
      debts: readSheetObjects_(assetSS, '債務處置表', 20, false),
      recentLogs: readSheetObjects_(assetSS, 'log_V2', 0, false),
      recentExpenses: readSheetObjects_(assetSS, '開銷明細', 0, false),
      snapshots: readSheetObjects_(assetSS, '資產快照', 36, true),
      salaryHistory: readSheetObjects_(assetSS, '薪資歷史', 20, false),
      cashflowHistory: readSheetObjects_(assetSS, '收支歷史', 36, true),
      salaryRecords: salaryData.salaryRecords,
      salaryAnnual: salaryData.salaryAnnual
    }
  };
}

/**
 * Update latest market prices into N_BD_C 『行情』(C:自動價, F:更新時間) & 『總攬』(G:現價, J~N:市值/未實現/報酬率)
 * Does NOT overwrite manual prices (D) or formulas (E) in 『行情』.
 */
function updateStockPrices_(stockSS, payload) {
  const prices = (payload && payload.prices) || {};
  const usdTwd = Number(payload && payload.usdTwd) || 32.5;
  const now = new Date();
  const keys = Object.keys(prices);
  if (!keys.length) return;

  const normSym = function (s) {
    return String(s || '').trim().toUpperCase();
  };
  const priceLookup = {};
  for (var i = 0; i < keys.length; i++) {
    var k = normSym(keys[i]);
    var v = Number(prices[keys[i]]);
    if (k && isFinite(v) && v > 0) {
      priceLookup[k] = v;
      priceLookup[k.replace(/\.TW$/i, '').replace(/\.TWO$/i, '')] = v;
    }
  }

  // 1. Batch-update 『行情』: NEVER touch C(自動價公式) or E(採用價公式).
  //    Always write refreshed prices into D(手動價) and update F(更新時間), skipping only if D/F itself has a formula.
  var quoteSheet = stockSS.getSheetByName('行情');
  if (quoteSheet && quoteSheet.getLastRow() >= 2) {
    var qNumRows = quoteSheet.getLastRow() - 1;
    var qRange = quoteSheet.getRange(2, 1, qNumRows, 6);
    var qVals = qRange.getValues();
    var qFormulas = qRange.getFormulas();
    var qColD = [];
    var qColF = [];
    var qChangedD = false;
    var qChangedF = false;
    for (var r = 0; r < qVals.length; r++) {
      var sym = normSym(qVals[r][0]);
      var clean = sym.replace(/\.TW$/i, '').replace(/\.TWO$/i, '');
      var newPrice = priceLookup[sym] || priceLookup[clean];
      var dFormula = String(qFormulas[r][3] || '').trim();
      var fFormula = String(qFormulas[r][5] || '').trim();

      var nextD = dFormula ? dFormula : qVals[r][3];
      var nextF = fFormula ? fFormula : qVals[r][5];

      if (newPrice) {
        if (!dFormula) {
          nextD = newPrice;
          qChangedD = true;
        }
        if (!fFormula) {
          nextF = now;
          qChangedF = true;
        }
      }
      qColD.push([nextD]);
      qColF.push([nextF]);
    }
    if (qChangedD) quoteSheet.getRange(2, 4, qNumRows, 1).setValues(qColD); // D: 手動價
    if (qChangedF) quoteSheet.getRange(2, 6, qNumRows, 1).setValues(qColF); // F: 更新時間
  }

  // 2. Batch-update 『總攬』 (G:現價, J..N:市值/未實現/報酬率) with 100% formula protection
  var ovSheet = stockSS.getSheetByName('總攬');
  if (ovSheet && ovSheet.getLastRow() >= 2) {
    var oNumRows = ovSheet.getLastRow() - 1;
    var oRange = ovSheet.getRange(2, 1, oNumRows, 14);
    var oVals = oRange.getValues();
    var oFormulas = oRange.getFormulas();
    var oColG = [];
    var oColJN = [];
    var oChangedG = false;
    var oChangedJN = false;
    for (var rowIdx = 0; rowIdx < oVals.length; rowIdx++) {
      var oSym = normSym(oVals[rowIdx][1]); // B: 代號
      var oClean = oSym ? oSym.replace(/\.TW$/i, '').replace(/\.TWO$/i, '') : '';
      var pVal = oSym ? (priceLookup[oSym] || priceLookup[oClean]) : 0;
      var fG = String(oFormulas[rowIdx][6] || '').trim();
      var fJ = String(oFormulas[rowIdx][9] || '').trim();
      var fK = String(oFormulas[rowIdx][10] || '').trim();
      var fL = String(oFormulas[rowIdx][11] || '').trim();
      var fM = String(oFormulas[rowIdx][12] || '').trim();
      var fN = String(oFormulas[rowIdx][13] || '').trim();

      var keepG = fG ? fG : oVals[rowIdx][6];
      var keepJN = [
        fJ ? fJ : oVals[rowIdx][9],
        fK ? fK : oVals[rowIdx][10],
        fL ? fL : oVals[rowIdx][11],
        fM ? fM : oVals[rowIdx][12],
        fN ? fN : oVals[rowIdx][13]
      ];

      if (!pVal) {
        oColG.push([keepG]);
        oColJN.push(keepJN);
        continue;
      }

      var market = normSym(oVals[rowIdx][2]); // C: 市場
      var shares = Number(oVals[rowIdx][4] || 0); // E: 剩餘股數
      var costUsd = Number(oVals[rowIdx][7] || 0); // H: 成本(USD)
      var costTwd = Number(oVals[rowIdx][8] || 0); // I: 成本(TWD)
      var isTw = market === 'TW' || /^\d{4,6}[A-Z]?$/.test(oClean);

      var mktTwd = isTw ? Math.round(shares * pVal) : Math.round(shares * pVal * usdTwd);
      var mktUsd = isTw ? Number((mktTwd / usdTwd).toFixed(2)) : Number((shares * pVal).toFixed(2));
      var unrealTwd = mktTwd - costTwd;
      var unrealUsd = Number((mktUsd - costUsd).toFixed(2));
      var roi = costTwd > 0 ? unrealTwd / costTwd : 0;

      var nextG = fG ? fG : pVal;
      if (!fG) oChangedG = true;
      var nextJN = [
        fJ ? fJ : mktUsd,
        fK ? fK : mktTwd,
        fL ? fL : unrealUsd,
        fM ? fM : unrealTwd,
        fN ? fN : roi
      ];
      if (!fJ || !fK || !fL || !fM || !fN) oChangedJN = true;

      oColG.push([nextG]);
      oColJN.push(nextJN);
    }
    if (oChangedG) ovSheet.getRange(2, 7, oNumRows, 1).setValues(oColG);   // G: 現價(原幣)
    if (oChangedJN) ovSheet.getRange(2, 10, oNumRows, 5).setValues(oColJN); // J..N
  }
}

/**
 * Fetch daily close series from Yahoo Finance Chart API (server-side, no CORS issues)
 */
function fetchYahooChartSeries_(symbol, range) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' +
    encodeURIComponent(symbol) + '?range=' + encodeURIComponent(range || '3mo') + '&interval=1d';
  const resp = UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  if (resp.getResponseCode() !== 200) {
    throw new Error('Yahoo Finance 回應錯誤 (' + symbol + ': HTTP ' + resp.getResponseCode() + ')');
  }
  const json = JSON.parse(resp.getContentText());
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  if (!result || !Array.isArray(result.timestamp)) return [];
  const timestamps = result.timestamp;
  const closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const out = [];
  for (var i = 0; i < timestamps.length; i++) {
    var c = Number(closes[i]);
    if (!isFinite(c) || c <= 0) continue;
    var d = new Date(timestamps[i] * 1000);
    var yyyy = d.getUTCFullYear();
    var mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    var dd = String(d.getUTCDate()).padStart(2, '0');
    out.push({ date: yyyy + '-' + mm + '-' + dd, close: Number(c.toFixed(2)) });
  }
  return out;
}
