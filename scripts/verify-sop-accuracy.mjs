#!/usr/bin/env node
/**
 * GoodStock SOP Accuracy & AI Calibration CLI (TW / US separated)
 * Dual-track: Human-readable report + Agent/Headless JSON mode.
 * Strictly read-only: never modifies source universe data files.
 *
 * Exit codes:
 *   0 - Success
 *   1 - Data/runtime error
 *   2 - Invalid CLI arguments or JSON syntax
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HORIZON_OPTIONS,
  getSopCalibrationSchema,
  normalizeSopParams,
  evaluateSopAccuracy,
  evaluateMarketSopAccuracy,
  compareSopParams,
  buildSopCalibrationPrompt,
  previewSopFilteredStocks
} from '../tools/goodstock/time-machine.js';
import { GoodStockCore } from '../tools/goodstock/core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    market: 'TW',
    horizon: 'T60',
    paramsRaw: null,
    baselineRaw: null,
    code: null,
    schema: false,
    prompt: false,
    preview: false,
    limit: 20,
    dryRun: false,
    json: false,
    headless: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--headless' || a === '--non-interactive') {
      opts.headless = true;
      opts.json = true;
    } else if (a === '--schema') opts.schema = true;
    else if (a === '--prompt') opts.prompt = true;
    else if (a === '--preview') opts.preview = true;
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 20);
    else if (a.startsWith('--limit=')) opts.limit = Math.max(1, Number(a.slice('--limit='.length)) || 20);
    else if (a === '--market' && argv[i + 1]) opts.market = String(argv[++i]).toUpperCase();
    else if (a.startsWith('--market=')) opts.market = a.slice('--market='.length).toUpperCase();
    else if (a === '--horizon' && argv[i + 1]) opts.horizon = String(argv[++i]).toUpperCase();
    else if (a.startsWith('--horizon=')) opts.horizon = a.slice('--horizon='.length).toUpperCase();
    else if (a === '--params' && argv[i + 1]) opts.paramsRaw = argv[++i];
    else if (a.startsWith('--params=')) opts.paramsRaw = a.slice('--params='.length);
    else if (a === '--baseline' && argv[i + 1]) opts.baselineRaw = argv[++i];
    else if (a.startsWith('--baseline=')) opts.baselineRaw = a.slice('--baseline='.length);
    else if (a === '--code' && argv[i + 1]) opts.code = String(argv[++i]).toUpperCase();
    else if (a.startsWith('--code=')) opts.code = a.slice('--code='.length).toUpperCase();
    else {
      return { error: `Unknown argument: ${a}`, exitCode: 2 };
    }
  }

  if (opts.market !== 'TW' && opts.market !== 'US') {
    return { error: `Invalid --market "${opts.market}". Expected TW or US.`, exitCode: 2 };
  }
  if (!HORIZON_OPTIONS.some((h) => h.key === opts.horizon)) {
    return { error: `Invalid --horizon "${opts.horizon}". Expected T60, T20, or T5.`, exitCode: 2 };
  }
  return { opts };
}

function parseJsonParam(raw, flagName) {
  if (!raw) return { value: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: `${flagName} must be a JSON object.` };
    }
    return { value: parsed };
  } catch (err) {
    return { error: `Invalid JSON for ${flagName}: ${err.message}` };
  }
}

function loadMarketStocks(market) {
  const relPath = market === 'US'
    ? path.join('tools', 'goodstock', 'us-universe-index.json')
    : path.join('tools', 'goodstock', 'tw-universe-index.json');
  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Universe file not found: ${relPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const stocks = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.stocks) ? parsed.stocks : []);
  return { relPath, fullPath, stocks };
}

function formatPct(v, signed = false) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${signed && n > 0 ? '+' : ''}${n.toFixed(1)}%`;
}

function printHumanSummary(payload) {
  if (payload.mode === 'schema') {
    console.log(`[SOP Calibration Schema - ${payload.market}]`);
    console.log(JSON.stringify(payload.schema, null, 2));
    return;
  }
  if (payload.mode === 'prompt') {
    console.log(payload.prompt);
    return;
  }
  if (payload.mode === 'preview') {
    const p = payload.result;
    console.log(`=== ${p.market} 套用 AI 參數後的標的清單預覽 ===`);
    console.log(`掃描: ${p.counts.scanned} 檔 (可評估 ${p.counts.evaluated} 檔) | 偏多入選: ${p.counts.bullishCount} 檔 (＋新增 ${p.counts.addedBullishCount} / －排除 ${p.counts.removedBullishCount}) | 偏空警戒: ${p.counts.bearishCount} 檔`);
    if (p.bullishList.length) {
      console.log('--- 🟢 偏多入選清單 (前幾檔) ---');
      for (const r of p.bullishList) {
        const tag = r.diffTag === 'added' ? '[+新增]' : '[維持]';
        console.log(`  ${tag} ${r.code} ${r.name} | ${r.period} | 分數=${r.currScore ?? '—'} (Δ=${r.scoreDelta ?? '—'})${r.healthColor ? ` [${r.healthColor}]` : ''}`);
      }
    }
    if (p.removedFromBullish.length) {
      console.log('--- ➖ 相較預設被排除 (前幾檔) ---');
      for (const r of p.removedFromBullish) {
        console.log(`  [-排除] ${r.code} ${r.name} | ${r.period} | 分數=${r.currScore ?? '—'} (Δ=${r.scoreDelta ?? '—'})`);
      }
    }
    return;
  }
  if (payload.mode === 'dry-run') {
    console.log(`[DRY-RUN] Market=${payload.market} Horizon=${payload.horizon}`);
    console.log(`Data: ${payload.dataFile} (${payload.stocksTotal} stocks, ${payload.stocksWithBacktest} with eventBacktest)`);
    console.log(`Normalized Params: ${JSON.stringify(payload.normalizedParams.params)}`);
    if (payload.normalizedParams.clampedFields.length > 0) {
      console.log(`Clamped Guardrails: ${JSON.stringify(payload.normalizedParams.clampedFields)}`);
    }
    return;
  }
  if (payload.mode === 'single') {
    const r = payload.result;
    console.log(`=== ${r.market} 個股 SOP 準確度驗證: ${payload.code} (${r.horizon.short}) ===`);
    console.log(`信心狀態: ${r.confidenceLabel} | 方向命中率: ${formatPct(r.directional.accuracyPct)} (${r.directional.hitCount}/${r.directional.count})`);
    console.log(`偏多訊號: ${r.bullish.count} 筆 | 勝率 ${formatPct(r.bullish.winRatePct)} | 均報酬 ${formatPct(r.bullish.avgRetPct, true)} | 超額 ${formatPct(r.bullish.avgExcessPct, true)}`);
    console.log(`偏空警戒: ${r.bearish.count} 筆 | 避險 ${formatPct(r.bearish.avoidRatePct)} | 均報酬 ${formatPct(r.bearish.avgRetPct, true)}`);
    console.log(`中性對照: ${r.neutral.count} 筆 | 均報酬 ${formatPct(r.neutral.avgRetPct, true)}`);
    return;
  }
  if (payload.mode === 'compare') {
    const c = payload.result;
    console.log(`=== ${c.market} SOP 參數校準 A/B 對照 (${c.horizon.short}) ===`);
    console.log(`判定結果: ${c.verdict.toUpperCase()} | 校準分變化: ${formatPct(c.delta.calibrationScoreDelta, true).replace('%', ' 分')}`);
    console.log(`Baseline : 方向命中 ${formatPct(c.baseline.directional.accuracyPct)} | 偏多勝率 ${formatPct(c.baseline.bullish.winRatePct)} (均報 ${formatPct(c.baseline.bullish.avgRetPct, true)}) | 避險 ${formatPct(c.baseline.bearish.avoidRatePct)} | 覆蓋 ${formatPct(c.baseline.signalCoveragePct)} | 校準分 ${c.baseline.calibrationScore ?? '—'}`);
    console.log(`Candidate: 方向命中 ${formatPct(c.candidate.directional.accuracyPct)} | 偏多勝率 ${formatPct(c.candidate.bullish.winRatePct)} (均報 ${formatPct(c.candidate.bullish.avgRetPct, true)}) | 避險 ${formatPct(c.candidate.bearish.avoidRatePct)} | 覆蓋 ${formatPct(c.candidate.signalCoveragePct)} | 校準分 ${c.candidate.calibrationScore ?? '—'}`);
    return;
  }

  const r = payload.result;
  console.log(`=== ${r.market} 全市場 SOP 準確度基準 (${r.horizon.short}) ===`);
  console.log(`掃描標的: ${r.stocksScanned} 檔 (含有效事件 ${r.stocksWithEvents} 檔 / 共 ${r.totalEvents} 筆事件)`);
  console.log(`多空總命中率: ${formatPct(r.directional.accuracyPct)} (${r.directional.hitCount}/${r.directional.count}) | 訊號覆蓋率: ${formatPct(r.signalCoveragePct)} | 校準分: ${r.calibrationScore ?? '—'}`);
  console.log(`🟢 偏多訊號: ${r.bullish.count} 筆 | 勝率 ${formatPct(r.bullish.winRatePct)} | 均報酬 ${formatPct(r.bullish.avgRetPct, true)} | 平均超額 ${formatPct(r.bullish.avgExcessPct, true)}`);
  console.log(`🔴 偏空警戒: ${r.bearish.count} 筆 | 避險 ${formatPct(r.bearish.avoidRatePct)} | 均報酬 ${formatPct(r.bearish.avgRetPct, true)} | 平均超額 ${formatPct(r.bearish.avgExcessPct, true)}`);
  console.log(`⚪ 中性對照: ${r.neutral.count} 筆 | 均報酬 ${formatPct(r.neutral.avgRetPct, true)}`);
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(JSON.stringify({ ok: false, error: parsed.error }));
    process.exit(parsed.exitCode || 2);
  }
  const { opts } = parsed;

  if (opts.help) {
    console.log([
      'Usage: node scripts/verify-sop-accuracy.mjs [options]',
      '  --market <TW|US>        Target market (default: TW)',
      '  --horizon <T60|T20|T5>  Evaluation horizon (default: T60)',
      '  --code <TICKER>         Evaluate single stock instead of full market',
      '  --params <JSON>         Candidate SOP params JSON (triggers A/B comparison vs defaults)',
      '  --baseline <JSON>       Optional baseline SOP params JSON (used with --params)',
      '  --schema                Print AI calibration parameter schema & bounds',
      '  --prompt                Generate ready-to-paste AI calibration prompt with live benchmarks',
      '  --preview               Preview stocks qualifying under --params (with added/removed diffs)',
      '  --limit <N>             Max rows in --preview lists (default: 20)',
      '  --dry-run               Validate inputs, guardrails, and data availability without running backtest',
      '  --json / --headless     Emit structured JSON to stdout'
    ].join('\n'));
    process.exit(0);
  }

  if (opts.schema) {
    const payload = { ok: true, mode: 'schema', market: opts.market, schema: getSopCalibrationSchema(opts.market) };
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else printHumanSummary(payload);
    process.exit(0);
  }

  const candParsed = parseJsonParam(opts.paramsRaw, '--params');
  if (candParsed.error) {
    console.error(JSON.stringify({ ok: false, error: candParsed.error }));
    process.exit(2);
  }
  const baseParsed = parseJsonParam(opts.baselineRaw, '--baseline');
  if (baseParsed.error) {
    console.error(JSON.stringify({ ok: false, error: baseParsed.error }));
    process.exit(2);
  }

  try {
    const { relPath, stocks } = loadMarketStocks(opts.market);
    const normalizedParams = normalizeSopParams(opts.market, candParsed.value || {});

    if (opts.dryRun) {
      const stocksWithBacktest = stocks.filter((s) => Array.isArray(s?.eventBacktest) && s.eventBacktest.length > 0).length;
      const payload = {
        ok: true,
        mode: 'dry-run',
        market: opts.market,
        horizon: opts.horizon,
        dataFile: relPath,
        stocksTotal: stocks.length,
        stocksWithBacktest,
        normalizedParams
      };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else printHumanSummary(payload);
      process.exit(0);
    }

    const twScoreGetter = opts.market === 'TW'
      ? (s) => GoodStockCore.buildTwScoreSeries(s)
      : undefined;

    if (opts.prompt) {
      const benchT60 = evaluateMarketSopAccuracy(stocks, {
        market: opts.market,
        horizon: 'T60',
        sopParams: candParsed.value || {},
        getScoreSeries: twScoreGetter
      });
      const benchT20 = evaluateMarketSopAccuracy(stocks, {
        market: opts.market,
        horizon: 'T20',
        sopParams: candParsed.value || {},
        getScoreSeries: twScoreGetter
      });
      const prompt = buildSopCalibrationPrompt({
        market: opts.market,
        benchmarkT60: benchT60,
        benchmarkT20: benchT20,
        activeParams: candParsed.value || {}
      });
      const payload = { ok: true, mode: 'prompt', market: opts.market, prompt };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else printHumanSummary(payload);
      process.exit(0);
    }

    if (opts.preview) {
      const result = previewSopFilteredStocks(stocks, candParsed.value || {}, {
        market: opts.market,
        baselineParams: baseParsed.value || {},
        getScoreSeries: twScoreGetter,
        limit: opts.limit
      });
      const payload = { ok: true, mode: 'preview', market: opts.market, result };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else printHumanSummary(payload);
      process.exit(0);
    }

    if (opts.code) {
      const stock = stocks.find((s) => String(s?.code || '').toUpperCase() === opts.code);
      if (!stock) {
        console.error(JSON.stringify({ ok: false, error: `Stock ${opts.code} not found in ${opts.market} universe.` }));
        process.exit(1);
      }
      const result = evaluateSopAccuracy(stock, {
        market: opts.market,
        horizon: opts.horizon,
        sopParams: candParsed.value || {},
        twScoreSeries: twScoreGetter ? twScoreGetter(stock) : undefined
      });
      const payload = { ok: true, mode: 'single', market: opts.market, code: opts.code, result };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else printHumanSummary(payload);
      process.exit(0);
    }

    if (candParsed.value) {
      const result = compareSopParams(stocks, baseParsed.value || {}, candParsed.value, {
        market: opts.market,
        horizon: opts.horizon,
        getScoreSeries: twScoreGetter
      });
      const payload = { ok: true, mode: 'compare', market: opts.market, result };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else printHumanSummary(payload);
      process.exit(0);
    }

    const result = evaluateMarketSopAccuracy(stocks, {
      market: opts.market,
      horizon: opts.horizon,
      getScoreSeries: twScoreGetter
    });
    const payload = { ok: true, mode: 'market', market: opts.market, result };
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else printHumanSummary(payload);
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    process.exit(1);
  }
}

main();
