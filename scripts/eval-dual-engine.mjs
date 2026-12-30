#!/usr/bin/env node
/**
 * Dual-Track CLI for GoodStock Dual-Engine Screening & Classification (TW + US)
 * - Human Mode: concise progress logs and formatted summary table
 * - Agent/Headless Mode: --headless / --non-interactive, --dry-run, --json, standard exit codes (0 ok, 1 error)
 * - Non-destructive: never overwrites universe index JSON files; optional --output writes atomically to target path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateDualEngine,
  summarizeDualEngineUniverse,
  buildDualEngineAiPrompt
} from '../tools/goodstock/dual-engine.js';
import { estimateMorningstarFairValue, inferEconomicMoat } from '../tools/goodstock/us-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const TW_INDEX_PATH = path.join(ROOT_DIR, 'tools', 'goodstock', 'tw-universe-index.json');
const US_INDEX_PATH = path.join(ROOT_DIR, 'tools', 'goodstock', 'us-universe-index.json');

function parseArgs(argv) {
  const opts = {
    market: 'ALL', // TW | US | ALL
    code: '',
    verdict: 'ALL', // ALL | ENGINE_A | ENGINE_B | WATCH_A | WATCH_B | WAIT
    limit: 20,
    headless: false,
    dryRun: false,
    json: false,
    prompt: false,
    output: ''
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--headless' || a === '--non-interactive') opts.headless = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--prompt') opts.prompt = true;
    else if (a === '--market' && argv[i + 1]) opts.market = String(argv[++i]).toUpperCase();
    else if (a === '--code' && argv[i + 1]) opts.code = String(argv[++i]).trim().toUpperCase().replace(/\.TW$/i, '');
    else if (a === '--verdict' && argv[i + 1]) opts.verdict = String(argv[++i]).toUpperCase();
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 20);
    else if (a === '--output' && argv[i + 1]) opts.output = String(argv[++i]).trim();
    else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function loadIndexSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, updatedAt: null, stocks: [] };
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    exists: true,
    updatedAt: raw.updatedAt || raw.asOfDate || null,
    stocks: Array.isArray(raw.stocks) ? raw.stocks : []
  };
}

function enrichUsStock(s) {
  return {
    ...s,
    fairValueEval: estimateMorningstarFairValue(s),
    moat: inferEconomicMoat(s)
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: node scripts/eval-dual-engine.mjs [options]',
      '  --market TW|US|ALL      Target market (default: ALL)',
      '  --code <symbol>         Evaluate a single stock (e.g. 2330 or NVDA)',
      '  --verdict <key>         Filter: ALL|ENGINE_A|ENGINE_B|WATCH_A|WATCH_B|WAIT',
      '  --limit <N>             Max items returned per market (default: 20)',
      '  --prompt                Include AI Qualitative Review Prompt (single --code)',
      '  --output <path>         Write JSON report to a new file (non-destructive)',
      '  --headless              Non-interactive mode',
      '  --dry-run               Validate inputs and index availability without writing files',
      '  --json                  Emit structured JSON to stdout'
    ].join('\n'));
    return 0;
  }

  const markets = opts.market === 'ALL' ? ['TW', 'US'] : [opts.market];
  if (!markets.every((m) => m === 'TW' || m === 'US')) {
    const err = { status: 'error', message: `Invalid --market value: ${opts.market}. Expected TW, US, or ALL.` };
    console.error(opts.json ? JSON.stringify(err) : err.message);
    return 1;
  }

  if (opts.dryRun) {
    const dryPayload = {
      status: 'dry_run',
      markets,
      code: opts.code || null,
      verdictFilter: opts.verdict,
      limit: opts.limit,
      indexes: {
        TW: { path: TW_INDEX_PATH, exists: fs.existsSync(TW_INDEX_PATH) },
        US: { path: US_INDEX_PATH, exists: fs.existsSync(US_INDEX_PATH) }
      },
      outputPath: opts.output ? path.resolve(opts.output) : null
    };
    console.log(opts.json ? JSON.stringify(dryPayload, null, 2) : `[Dry-Run] Dual-Engine CLI verified:\n${JSON.stringify(dryPayload, null, 2)}`);
    return 0;
  }

  const report = {
    status: 'ok',
    generatedAt: new Date().toISOString(),
    markets: {}
  };

  let foundSingle = false;

  for (const mkt of markets) {
    const idx = loadIndexSafe(mkt === 'TW' ? TW_INDEX_PATH : US_INDEX_PATH);
    if (!idx.exists) {
      report.markets[mkt] = { loaded: false, count: 0, summary: null, items: [] };
      continue;
    }

    if (opts.code) {
      const target = idx.stocks.find((s) => String(s.code || '').toUpperCase() === opts.code);
      if (target) {
        foundSingle = true;
        const enriched = mkt === 'US' ? enrichUsStock(target) : target;
        const evaluation = evaluateDualEngine(enriched, { market: mkt });
        report.markets[mkt] = {
          loaded: true,
          updatedAt: idx.updatedAt,
          evaluation,
          ...(opts.prompt ? { aiPrompt: buildDualEngineAiPrompt(enriched, evaluation, { market: mkt }) } : {})
        };
      }
      continue;
    }

    const evaluated = [];
    for (let i = 0; i < idx.stocks.length; i++) {
      const raw = idx.stocks[i];
      const enriched = mkt === 'US' ? enrichUsStock(raw) : raw;
      const de = evaluateDualEngine(enriched, { market: mkt });
      evaluated.push({
        code: de.code,
        name: de.name,
        price: de.metrics.price,
        verdict: de.verdict,
        badge: de.meta.badge,
        positionRole: de.meta.positionRole,
        cyclicalTrapWarning: de.cyclicalTrapWarning,
        engineAPass: de.engineA.passCount,
        engineBPass: de.engineB.passCount,
        dualEngine: de
      });
    }

    const summary = summarizeDualEngineUniverse(evaluated, { market: mkt });
    const filtered = opts.verdict === 'ALL'
      ? evaluated.filter((x) => x.verdict !== 'WAIT')
      : evaluated.filter((x) => x.verdict === opts.verdict);

    report.markets[mkt] = {
      loaded: true,
      updatedAt: idx.updatedAt,
      summary,
      matchedCount: filtered.length,
      items: filtered.slice(0, opts.limit).map(({ dualEngine, ...rest }) => ({
        ...rest,
        metrics: dualEngine.metrics
      }))
    };
  }

  if (opts.code && !foundSingle) {
    const err = { status: 'not_found', code: opts.code, markets, message: `Stock ${opts.code} not found in ${markets.join('/')}` };
    console.error(opts.json ? JSON.stringify(err) : err.message);
    return 1;
  }

  if (opts.output) {
    const outPath = path.resolve(opts.output);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpPath = `${outPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2), 'utf8');
    fs.renameSync(tmpPath, outPath);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (opts.code) {
    for (const [mkt, data] of Object.entries(report.markets)) {
      if (!data.evaluation) continue;
      const ev = data.evaluation;
      console.log(`\n=== [${mkt}] ${ev.code} ${ev.name} ===`);
      console.log(`策略判定：${ev.meta.badge}`);
      console.log(`部位屬性：${ev.meta.positionRole}`);
      console.log(`紀律禁忌：${ev.meta.taboo}`);
      console.log('\n[引擎 A：逆勢左側]');
      for (const c of ev.engineA.checks) console.log(`  - ${c.layer}: [${c.label}] ${c.detail}`);
      console.log('\n[引擎 B：順勢右側]');
      for (const c of ev.engineB.checks) console.log(`  - ${c.layer}: [${c.label}] ${c.detail}`);
      if (opts.prompt && data.aiPrompt) {
        console.log('\n--- AI 雙引擎複核 Prompt ---\n' + data.aiPrompt);
      }
    }
  } else {
    for (const [mkt, data] of Object.entries(report.markets)) {
      if (!data.loaded) {
        console.log(`[${mkt}] Index not found.`);
        continue;
      }
      const s = data.summary;
      console.log(`\n=== [${mkt}] Dual-Engine Summary (Total: ${s.total}, Updated: ${data.updatedAt || 'N/A'}) ===`);
      console.log(`  ENGINE_A (逆勢左側): ${s.ENGINE_A} | WATCH_A (準左側): ${s.WATCH_A}`);
      console.log(`  ENGINE_B (順勢右側): ${s.ENGINE_B} | WATCH_B (準右側): ${s.WATCH_B}`);
      console.log(`  WAIT (觀望): ${s.WAIT} | 景氣陷阱預警: ${s.cyclicalTrapCount} | 長均線待補: ${s.dataIncompleteCount}`);
      if (data.items.length > 0) {
        console.log(`  Top ${data.items.length} actionable/watch items:`);
        for (const it of data.items.slice(0, 10)) {
          console.log(`    - ${it.code} ${it.name} | $${it.price ?? 'N/A'} | ${it.badge}`);
        }
      }
    }
  }

  return 0;
}

process.exitCode = main();
