#!/usr/bin/env node
/**
 * NIC_Toolkit AI Portfolio & Household Asset Advisor CLI
 * Dual-track: Human-readable output + Agent/Headless JSON mode.
 * Strictly read-only on data/local-snapshot.json.
 *
 * Exit codes:
 *   0 - Success
 *   1 - Data/runtime error
 *   2 - Invalid CLI arguments
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADVISOR_SCOPES,
  buildAiAdvisorPrompt,
  parseAiAdvisorResponse
} from '../core/ai-advisor.js';
import { analyzePortfolioIntel } from '../tools/stock-tracker/portfolio-intel.js';
import { summarizeDualEngineUniverse, buildDualEngineDiagnostics } from '../tools/goodstock/dual-engine.js';
import { DEFAULT_PARAMS, parseCsvText, runQuantEngine, buildLatestSummary, buildRadarKpiSummary, buildScoreBreakdown } from '../tools/twse-radar/core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    scope: 'cfo',
    maskAmounts: true,
    prompt: false,
    parseInput: null,
    snapshotPath: path.join('data', 'local-snapshot.json'),
    dryRun: false,
    json: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--mask') opts.maskAmounts = true;
    else if (a === '--no-mask') opts.maskAmounts = false;
    else if (a === '--prompt') opts.prompt = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json' || a === '--headless' || a === '--non-interactive') opts.json = true;
    else if (a === '--scope' && argv[i + 1]) opts.scope = String(argv[++i]).toLowerCase();
    else if (a.startsWith('--scope=')) opts.scope = a.slice('--scope='.length).toLowerCase();
    else if (a === '--parse' && argv[i + 1]) opts.parseInput = argv[++i];
    else if (a.startsWith('--parse=')) opts.parseInput = a.slice('--parse='.length);
    else if (a === '--snapshot' && argv[i + 1]) opts.snapshotPath = argv[++i];
    else if (a.startsWith('--snapshot=')) opts.snapshotPath = a.slice('--snapshot='.length);
    else {
      return { error: `Unknown argument: ${a}`, exitCode: 2 };
    }
  }

  if (!ADVISOR_SCOPES[opts.scope]) {
    return { error: `Invalid --scope "${opts.scope}". Expected stock, asset, or cfo.`, exitCode: 2 };
  }
  return { opts };
}

function loadSnapshot(relOrAbsPath) {
  const fullPath = path.isAbsolute(relOrAbsPath) ? relOrAbsPath : path.join(ROOT_DIR, relOrAbsPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Snapshot file not found: ${relOrAbsPath}`);
  }
  const rawText = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
  const raw = JSON.parse(rawText);
  return { fullPath, state: raw?.state || raw };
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
      'Usage: node scripts/run-ai-advisor.mjs [options]',
      '  --scope <stock|asset|cfo>  Diagnosis scope (default: cfo)',
      '  --mask / --no-mask         Privacy masking for absolute amounts (default: --mask)',
      '  --prompt                   Print ready-to-paste AI diagnosis + tool-optimization prompt',
      '  --parse <JSON|FILE>        Validate and normalize an AI diagnosis JSON response',
      '  --snapshot <PATH>          Override local snapshot path (default: data/local-snapshot.json)',
      '  --dry-run                  Validate snapshot and options without outputting full prompt',
      '  --json / --headless        Emit structured JSON to stdout'
    ].join('\n'));
    process.exit(0);
  }

  if (opts.parseInput !== null) {
    let rawText = opts.parseInput;
    if (fs.existsSync(rawText) && fs.statSync(rawText).isFile()) {
      rawText = fs.readFileSync(rawText, 'utf8');
    }
    const res = parseAiAdvisorResponse(rawText, opts.scope);
    if (!res.ok) {
      console.error(JSON.stringify(res));
      process.exit(2);
    }
    const payload = { ok: true, mode: 'parse', scope: opts.scope, report: res.report };
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else {
      const r = res.report;
      console.log(`=== AI 健檢報告 (${r.scope}) ===`);
      console.log(`健康評分: ${r.healthScore ?? '—'} | 總評: ${r.summary}`);
      console.log(`風險警示: ${r.risks.length} 項 | 優先行動: ${r.actions.length} 項 | 工具優化建議: ${r.toolSuggestions.length} 項`);
    }
    process.exit(0);
  }

  try {
    const { state } = loadSnapshot(opts.snapshotPath);
    const twIdxPath = path.join(ROOT_DIR, 'tools', 'goodstock', 'tw-universe-index.json');
    const usIdxPath = path.join(ROOT_DIR, 'tools', 'goodstock', 'us-universe-index.json');
    const twStocks = fs.existsSync(twIdxPath) ? (JSON.parse(fs.readFileSync(twIdxPath, 'utf8')).stocks || []) : [];
    const usStocks = fs.existsSync(usIdxPath) ? (JSON.parse(fs.readFileSync(usIdxPath, 'utf8')).stocks || []) : [];
    const portfolioIntel = analyzePortfolioIntel(state, { twStocks, usStocks });
    let goodstockMetrics = null;
    if (opts.scope === 'goodstock') {
      goodstockMetrics = {
        twMarket: {
          universeCount: twStocks.length,
          dualEngine: summarizeDualEngineUniverse(twStocks, { market: 'TW' }),
          diagnostics: buildDualEngineDiagnostics(twStocks, { market: 'TW' })
        },
        usMarket: {
          universeCount: usStocks.length,
          dualEngine: summarizeDualEngineUniverse(usStocks, { market: 'US' }),
          diagnostics: buildDualEngineDiagnostics(usStocks, { market: 'US' })
        }
      };
    }
    let radarMetrics = null;
    if (opts.scope === 'radar') {
      const csvPath = path.join(ROOT_DIR, 'tools', 'twse-radar', 'real_twse_v4.csv');
      if (fs.existsSync(csvPath)) {
        const parsedCsv = parseCsvText(fs.readFileSync(csvPath, 'utf8'));
        if (parsedCsv && Array.isArray(parsedCsv.rawData)) {
          const { rawData, dataMeta } = parsedCsv;
          const res = runQuantEngine(rawData, DEFAULT_PARAMS, dataMeta);
          const latestSummary = buildLatestSummary(rawData, DEFAULT_PARAMS, dataMeta, res);
          radarMetrics = {
            asOfDate: latestSummary?.date || null,
            sampleDays: rawData.length,
            latestDirective: { score: latestSummary?.score, level: latestSummary?.level, targetPosPct: latestSummary?.targetPos },
            scoreBreakdown: buildScoreBreakdown(rawData, res, DEFAULT_PARAMS),
            backtestKpi: buildRadarKpiSummary(res),
            activeParams: DEFAULT_PARAMS
          };
        }
      }
    }
    const built = buildAiAdvisorPrompt(state, {
      scope: opts.scope,
      maskAmounts: opts.maskAmounts,
      portfolioIntel,
      goodstockMetrics,
      radarMetrics
    });

    if (opts.dryRun) {
      const payload = {
        ok: true,
        mode: 'dry-run',
        scope: opts.scope,
        maskAmounts: opts.maskAmounts,
        snapshotPath: opts.snapshotPath,
        holdingCount: built.stockMetrics?.holdingCount ?? null,
        accountCount: built.assetMetrics?.accountCount ?? null,
        promptLength: built.prompt.length
      };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else console.log(`[DRY-RUN] scope=${payload.scope} maskAmounts=${payload.maskAmounts} holdings=${payload.holdingCount} accounts=${payload.accountCount} promptChars=${payload.promptLength}`);
      process.exit(0);
    }

    if (opts.prompt) {
      const payload = { ok: true, mode: 'prompt', scope: opts.scope, maskAmounts: opts.maskAmounts, prompt: built.prompt };
      if (opts.json) console.log(JSON.stringify(payload, null, 2));
      else console.log(built.prompt);
      process.exit(0);
    }

    const payload = {
      ok: true,
      mode: 'metrics',
      scope: opts.scope,
      maskAmounts: opts.maskAmounts,
      stockMetrics: built.stockMetrics,
      assetMetrics: built.assetMetrics
    };
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`=== ${ADVISOR_SCOPES[opts.scope].label} (${opts.maskAmounts ? '🔒隱私脫敏' : '🔓含金額'}) ===`);
      if (built.stockMetrics) {
        const s = built.stockMetrics;
        console.log(`持股檔數: ${s.holdingCount} | 台股 ${s.twWeightPct}% / 美股 ${s.usWeightPct}% | 總報酬 ${s.overallReturnPct}% | Top1=${s.concentration.top1WeightPct}% Top3=${s.concentration.top3WeightPct}%`);
      }
      if (built.assetMetrics) {
        const a = built.assetMetrics;
        console.log(`帳戶數: ${a.accountCount} | 負債數: ${a.debtCount} | 目標進度 ${a.goalProgressPct}% | 負債/總資產 ${a.debtToGrossAssetPct}% | 緊急預備金 ${a.emergencyFundMonths ?? '—'} 個月`);
      }
    }
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    process.exit(1);
  }
}

main();
