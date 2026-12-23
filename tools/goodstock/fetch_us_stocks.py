#!/usr/bin/env python3
"""
US Stock Universe Fetcher (S&P 500 + Nasdaq 100) for GoodStock US SOP
- Completely isolated from Taiwan stock data (outputs tools/goodstock/us-universe-index.json)
- Free Yahoo Finance data via yfinance (no API key required)
- Dual-Track CLI: supports --headless, --dry-run, --json, --limit, --tickers, --output
- Non-destructive atomic write (.tmp -> replace); --dry-run never touches disk.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import html
import json
import math
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_OUTPUT = SCRIPT_DIR / "us-universe-index.json"

WIKI_SP500_URL = "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies"
WIKI_NDX100_URL = "https://en.wikipedia.org/wiki/Nasdaq-100"
USER_AGENT = "Mozilla/5.0 (compatible; NIC_Toolkit/1.0; +https://github.com/chenhsuanfu/NIC_Toolkit)"


def _to_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = float(val)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def _round_opt(val: Optional[float], digits: int = 2) -> Optional[float]:
    if val is None or not math.isfinite(val):
        return None
    return round(val, digits)


def _normalize_yf_ticker(raw: str) -> str:
    s = re.sub(r"\s+", "", str(raw or "")).upper()
    s = re.sub(r"[^A-Z0-9.\-]", "", s)
    # Yahoo Finance uses '-' for class shares like BRK-B, BF-B
    return s.replace(".", "-")


def _strip_html(raw: str) -> str:
    text = re.sub(r"<[^>]+>", "", raw)
    return html.unescape(text).strip()


def _parse_wiki_tables_for_tickers(page_html: str) -> List[str]:
    """Lightweight stdlib HTML table parser (no lxml/bs4 required)."""
    tickers: List[str] = []
    tables = re.findall(r"<table[^>]*class=\"[^\"]*wikitable[^\"]*\"[^>]*>(.*?)</table>", page_html, flags=re.S | re.I)
    for tbl in tables:
        rows = re.findall(r"<tr[^>]*>(.*?)</tr>", tbl, flags=re.S | re.I)
        if not rows:
            continue
        headers = [_strip_html(h).lower() for h in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", rows[0], flags=re.S | re.I)]
        sym_idx = None
        for i, h in enumerate(headers):
            if "symbol" in h or "ticker" in h:
                sym_idx = i
                break
        if sym_idx is None:
            continue
        for r in rows[1:]:
            cells = re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", r, flags=re.S | re.I)
            if len(cells) <= sym_idx:
                continue
            cand = _normalize_yf_ticker(_strip_html(cells[sym_idx]))
            if 1 <= len(cand) <= 6 and re.match(r"^[A-Z][A-Z0-9\-]*$", cand):
                tickers.append(cand)
        if len(tickers) >= 80:
            break
    return tickers


def fetch_universe_tickers(existing_output: Path, log_fn) -> Tuple[List[str], str]:
    """Fetch deduplicated S&P 500 + Nasdaq 100 tickers from Wikipedia, falling back to existing index tickers if offline."""
    import requests

    combined: List[str] = []
    seen = set()
    sources = []

    for label, url in [("S&P 500", WIKI_SP500_URL), ("Nasdaq 100", WIKI_NDX100_URL)]:
        try:
            resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=20)
            resp.raise_for_status()
            parsed = _parse_wiki_tables_for_tickers(resp.text)
            added = 0
            for sym in parsed:
                if sym not in seen:
                    seen.add(sym)
                    combined.append(sym)
                    added += 1
            if added > 0:
                sources.append(label)
                log_fn(f"[Universe] {label}: +{added} tickers (total {len(combined)})")
        except Exception as exc:
            log_fn(f"[Universe] Warning: failed to fetch {label}: {exc}")

    if combined:
        return combined, " + ".join(sources)

    if existing_output.exists():
        try:
            prev = json.loads(existing_output.read_text(encoding="utf-8"))
            prev_tickers = [s["code"] for s in prev.get("stocks", []) if s.get("code")]
            if prev_tickers:
                log_fn(f"[Universe] Fallback to existing index ({len(prev_tickers)} tickers)")
                return prev_tickers, prev.get("universeSource", "Existing US Index")
        except Exception as exc:
            log_fn(f"[Universe] Failed reading existing index fallback: {exc}")

    raise RuntimeError("Unable to retrieve S&P 500 / Nasdaq 100 ticker list and no existing index available.")


def _extract_close_series(df: Any, symbol: str, multi: bool) -> List[Tuple[str, float]]:
    """Extract sorted (YYYY-MM-DD, close) pairs from a yfinance DataFrame."""
    try:
        if df is None or getattr(df, "empty", True):
            return []
        if multi:
            if symbol not in df.columns.get_level_values(0):
                return []
            sub = df[symbol]
        else:
            sub = df
        col = "Close" if "Close" in sub.columns else ("Adj Close" if "Adj Close" in sub.columns else None)
        if col is None:
            return []
        series = sub[col].dropna()
        out: List[Tuple[str, float]] = []
        for idx, val in series.items():
            v = _to_float(val)
            if v is not None and v > 0:
                d_str = idx.strftime("%Y-%m-%d") if hasattr(idx, "strftime") else str(idx)[:10]
                out.append((d_str, v))
        return out
    except Exception:
        return []


def compute_price_technicals(series: List[Tuple[str, float]]) -> Dict[str, Any]:
    if not series:
        return {}
    closes = [p for _, p in series]
    last_date, price = series[-1]
    n = len(closes)

    ma50 = sum(closes[-50:]) / 50.0 if n >= 50 else None
    ma200 = sum(closes[-200:]) / 200.0 if n >= 200 else None
    dist_ma50 = ((price - ma50) / ma50 * 100.0) if (ma50 and ma50 > 0) else None
    dist_ma200 = ((price - ma200) / ma200 * 100.0) if (ma200 and ma200 > 0) else None

    high_52w = max(closes[-252:]) if n >= 20 else None
    drawdown_52w = ((price - high_52w) / high_52w * 100.0) if (high_52w and high_52w > 0) else None

    ret_3m = ((price / closes[-64]) - 1.0) * 100.0 if n >= 64 and closes[-64] > 0 else None
    ret_6m = ((price / closes[-127]) - 1.0) * 100.0 if n >= 127 and closes[-127] > 0 else None
    ret_1d = ((price / closes[-2]) - 1.0) * 100.0 if n >= 2 and closes[-2] > 0 else None

    return {
        "asOfDate": last_date,
        "price": _round_opt(price, 2),
        "change1dPct": _round_opt(ret_1d, 2),
        "ma50": _round_opt(ma50, 2),
        "ma200": _round_opt(ma200, 2),
        "distMa50Pct": _round_opt(dist_ma50, 2),
        "distMa200Pct": _round_opt(dist_ma200, 2),
        "high52w": _round_opt(high_52w, 2),
        "drawdown52wPct": _round_opt(drawdown_52w, 2),
        "ret3mPct": _round_opt(ret_3m, 2),
        "ret6mPct": _round_opt(ret_6m, 2),
        "aboveMa50": bool(ma50 is not None and price > ma50),
        "aboveMa200": bool(ma200 is not None and price > ma200),
        "maBullishAligned": bool(ma50 is not None and ma200 is not None and price > ma50 > ma200),
    }


def build_market_regime(bench_tech: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    spy = bench_tech.get("SPY", {})
    qqq = bench_tech.get("QQQ", {})
    vix = bench_tech.get("^VIX", {})
    tnx = bench_tech.get("^TNX", {})

    # Yahoo ^TNX is quoted as 10x yield (e.g. 42.5 => 4.25%) or directly as 4.25 depending on feed
    raw_tnx = _to_float(tnx.get("price"))
    us10y_pct = (raw_tnx / 10.0) if (raw_tnx is not None and raw_tnx > 20.0) else raw_tnx
    vix_val = _to_float(vix.get("price"))

    # Scoring 0..4 points for bull/caution/bear determination
    bull_signals = 0
    bear_flags = 0
    if spy.get("aboveMa200"):
        bull_signals += 1
    else:
        bear_flags += 1
    if spy.get("aboveMa50"):
        bull_signals += 1
    if qqq.get("aboveMa200"):
        bull_signals += 1
    else:
        bear_flags += 1
    if vix_val is not None:
        if vix_val < 20:
            bull_signals += 1
        elif vix_val >= 28:
            bear_flags += 2
        elif vix_val >= 22:
            bear_flags += 1

    if bear_flags >= 2 or (not spy.get("aboveMa200") and not qqq.get("aboveMa200")):
        status = "BEAR"
        label = "🔴 逆風保守"
        advice = "大盤跌破長期均線或恐慌偏高，建議提高現金、以下清單僅供觀察，暫緩追高。"
    elif bull_signals >= 3 and bear_flags == 0:
        status = "BULL"
        label = "🟢 順風多頭"
        advice = "SPY 與 QQQ 維持多頭排列且 VIX 溫和，適合依 SOP 積極佈局強勢成長與高品質標的。"
    else:
        status = "CAUTION"
        label = "🟡 震盪警戒"
        advice = "大盤處於整理或波動加劇階段，建議嚴選高 RS 且接近 50MA 回測區標的，分批控管部位。"

    return {
        "asOfDate": spy.get("asOfDate") or qqq.get("asOfDate") or dt.date.today().isoformat(),
        "status": status,
        "label": label,
        "advice": advice,
        "spy": {
            "price": spy.get("price"),
            "ma50": spy.get("ma50"),
            "ma200": spy.get("ma200"),
            "distMa50Pct": spy.get("distMa50Pct"),
            "ret3mPct": spy.get("ret3mPct"),
            "ret6mPct": spy.get("ret6mPct"),
            "aboveMa50": spy.get("aboveMa50"),
            "aboveMa200": spy.get("aboveMa200"),
        },
        "qqq": {
            "price": qqq.get("price"),
            "ma50": qqq.get("ma50"),
            "ma200": qqq.get("ma200"),
            "distMa50Pct": qqq.get("distMa50Pct"),
            "aboveMa50": qqq.get("aboveMa50"),
            "aboveMa200": qqq.get("aboveMa200"),
        },
        "vix": {
            "price": _round_opt(vix_val, 2),
            "level": "HIGH" if (vix_val is not None and vix_val >= 28) else ("ELEVATED" if (vix_val is not None and vix_val >= 20) else "CALM"),
        },
        "us10y": {
            "yieldPct": _round_opt(us10y_pct, 2),
        },
    }


def _parse_next_earnings_date(info: Dict[str, Any], today: dt.date) -> Optional[str]:
    for key in ("earningsTimestampStart", "earningsTimestamp", "earningsTimestampEnd"):
        ts = _to_float(info.get(key))
        if ts and ts > 1_000_000_000:
            try:
                d = dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).date()
                if d >= today - dt.timedelta(days=1):
                    return d.isoformat()
            except Exception:
                pass
    return None


def _fetch_single_fundamentals(symbol: str, today: dt.date) -> Dict[str, Any]:
    import yfinance as yf

    for attempt in range(2):
        try:
            tk = yf.Ticker(symbol)
            info = tk.info or {}
            if not info:
                raise ValueError("empty info")

            mcap = _to_float(info.get("marketCap"))
            mcap_b = (mcap / 1e9) if mcap is not None else None
            rev = _to_float(info.get("totalRevenue"))
            fcf = _to_float(info.get("freeCashflow"))
            fcf_b = (fcf / 1e9) if fcf is not None else None
            fcf_margin_pct = (fcf / rev * 100.0) if (fcf is not None and rev and rev > 0) else None

            rev_growth = _to_float(info.get("revenueGrowth"))
            rev_growth_pct = rev_growth * 100.0 if rev_growth is not None else None

            eps_growth = _to_float(info.get("earningsGrowth"))
            if eps_growth is None:
                eps_growth = _to_float(info.get("earningsQuarterlyGrowth"))
            eps_growth_pct = eps_growth * 100.0 if eps_growth is not None else None

            roe = _to_float(info.get("returnOnEquity"))
            roe_pct = roe * 100.0 if roe is not None else None

            op_margin = _to_float(info.get("operatingMargins"))
            op_margin_pct = op_margin * 100.0 if op_margin is not None else None

            gross_margin = _to_float(info.get("grossMargins"))
            gross_margin_pct = gross_margin * 100.0 if gross_margin is not None else None

            rule_of_40 = (
                rev_growth_pct + fcf_margin_pct
                if (rev_growth_pct is not None and fcf_margin_pct is not None)
                else None
            )

            fwd_pe = _to_float(info.get("forwardPE"))
            trail_pe = _to_float(info.get("trailingPE"))
            peg = _to_float(info.get("pegRatio"))
            if peg is None:
                peg = _to_float(info.get("trailingPegRatio"))

            # Yahoo debtToEquity is usually reported in percentage (e.g. 120 = 1.20x)
            d2e_raw = _to_float(info.get("debtToEquity"))
            d2e_ratio = (d2e_raw / 100.0) if d2e_raw is not None else None

            return {
                "code": symbol,
                "name": str(info.get("shortName") or info.get("longName") or symbol).strip(),
                "sector": str(info.get("sector") or "Unknown").strip(),
                "industry": str(info.get("industry") or "Unknown").strip(),
                "marketCapB": _round_opt(mcap_b, 2),
                "revenueGrowthPct": _round_opt(rev_growth_pct, 2),
                "earningsGrowthPct": _round_opt(eps_growth_pct, 2),
                "roePct": _round_opt(roe_pct, 2),
                "operatingMarginPct": _round_opt(op_margin_pct, 2),
                "grossMarginPct": _round_opt(gross_margin_pct, 2),
                "freeCashflowB": _round_opt(fcf_b, 2),
                "fcfMarginPct": _round_opt(fcf_margin_pct, 2),
                "ruleOf40": _round_opt(rule_of_40, 2),
                "forwardPe": _round_opt(fwd_pe, 2),
                "trailingPe": _round_opt(trail_pe, 2),
                "pegRatio": _round_opt(peg, 2),
                "debtToEquity": _round_opt(d2e_ratio, 2),
                "nextEarningsDate": _parse_next_earnings_date(info, today),
            }
        except Exception:
            if attempt == 0:
                time.sleep(0.4)
    return {"code": symbol, "name": symbol, "sector": "Unknown", "industry": "Unknown"}


def assign_rs_ratings(stocks: List[Dict[str, Any]], spy_ret3m: Optional[float], spy_ret6m: Optional[float]) -> None:
    """Compute excess return vs SPY (60% 3M + 40% 6M) and map to 1..99 percentile RS Rating."""
    scored_indices: List[Tuple[int, float]] = []
    for idx, s in enumerate(stocks):
        r3 = _to_float(s.get("ret3mPct"))
        r6 = _to_float(s.get("ret6mPct"))
        ex3 = (r3 - spy_ret3m) if (r3 is not None and spy_ret3m is not None) else None
        ex6 = (r6 - spy_ret6m) if (r6 is not None and spy_ret6m is not None) else None
        s["rs3mExcessPct"] = _round_opt(ex3, 2)
        s["rs6mExcessPct"] = _round_opt(ex6, 2)

        if ex3 is not None and ex6 is not None:
            comp = 0.6 * ex3 + 0.4 * ex6
        elif ex3 is not None:
            comp = ex3
        elif ex6 is not None:
            comp = ex6
        else:
            comp = None

        if comp is not None:
            scored_indices.append((idx, comp))
        else:
            s["rsRating"] = None

    if not scored_indices:
        return

    scored_indices.sort(key=lambda x: x[1])
    total = len(scored_indices)
    for rank_i, (stock_idx, _) in enumerate(scored_indices):
        pct = 99 if total == 1 else int(round(1 + (rank_i / (total - 1)) * 98))
        stocks[stock_idx]["rsRating"] = max(1, min(99, pct))


def run_fetch(args: argparse.Namespace) -> Dict[str, Any]:
    log_fn = (lambda msg: None) if args.json else (lambda msg: print(msg, file=sys.stderr))
    output_path = Path(args.output).resolve()

    if args.dry_run:
        return {
            "status": "dry_run",
            "outputPath": str(output_path),
            "universeSource": "S&P 500 + Nasdaq 100 (Yahoo Finance via yfinance)",
            "benchmark": "SPY",
            "limit": args.limit,
            "tickersOverride": args.tickers or None,
            "benchmarks": ["SPY", "QQQ", "^VIX", "^TNX"],
            "note": "Dry-run verified CLI parameters and target path without network or disk writes.",
        }

    import yfinance as yf

    if args.tickers:
        tickers = [_normalize_yf_ticker(t) for t in args.tickers.split(",") if t.strip()]
        universe_source = "Custom Tickers"
    else:
        tickers, universe_source = fetch_universe_tickers(output_path, log_fn)

    if args.limit and args.limit > 0:
        tickers = tickers[: args.limit]

    log_fn(f"[US Fetch] Downloading 1Y adjusted price history for benchmarks + {len(tickers)} stocks...")

    # 1) Benchmarks batch
    benchmarks = ["SPY", "QQQ", "^VIX", "^TNX"]
    bench_df = yf.download(
        benchmarks,
        period="1y",
        group_by="ticker",
        auto_adjust=True,
        progress=False,
        threads=True,
    )
    bench_tech: Dict[str, Dict[str, Any]] = {}
    for b in benchmarks:
        bench_tech[b] = compute_price_technicals(_extract_close_series(bench_df, b, multi=True))
    market_regime = build_market_regime(bench_tech)
    spy_ret3m = _to_float(bench_tech.get("SPY", {}).get("ret3mPct"))
    spy_ret6m = _to_float(bench_tech.get("SPY", {}).get("ret6mPct"))

    # 2) Stock prices in chunks of 100
    price_map: Dict[str, Dict[str, Any]] = {}
    chunk_size = 100
    for i in range(0, len(tickers), chunk_size):
        batch = tickers[i : i + chunk_size]
        log_fn(f"[US Fetch] Price batch {i + 1}-{min(i + len(batch), len(tickers))}/{len(tickers)}")
        try:
            df = yf.download(
                batch,
                period="1y",
                group_by="ticker",
                auto_adjust=True,
                progress=False,
                threads=True,
            )
            multi = len(batch) > 1
            for sym in batch:
                tech = compute_price_technicals(_extract_close_series(df, sym, multi=multi))
                if tech.get("price") is not None:
                    price_map[sym] = tech
        except Exception as exc:
            log_fn(f"[US Fetch] Warning: price batch failed: {exc}")

    # 3) Fundamentals & earnings date in parallel
    valid_tickers = [t for t in tickers if t in price_map]
    log_fn(f"[US Fetch] Fetching fundamentals for {len(valid_tickers)} priced stocks...")
    today = dt.datetime.now(tz=dt.timezone.utc).date()
    fund_map: Dict[str, Dict[str, Any]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        fut_to_sym = {pool.submit(_fetch_single_fundamentals, sym, today): sym for sym in valid_tickers}
        done_cnt = 0
        for fut in concurrent.futures.as_completed(fut_to_sym):
            sym = fut_to_sym[fut]
            try:
                fund_map[sym] = fut.result()
            except Exception:
                fund_map[sym] = {"code": sym, "name": sym, "sector": "Unknown", "industry": "Unknown"}
            done_cnt += 1
            if done_cnt % 100 == 0 or done_cnt == len(valid_tickers):
                log_fn(f"[US Fetch] Fundamentals progress: {done_cnt}/{len(valid_tickers)}")

    # 4) Merge & compute RS Rating
    stocks: List[Dict[str, Any]] = []
    for sym in valid_tickers:
        merged = {**fund_map.get(sym, {"code": sym, "name": sym}), **price_map[sym]}
        stocks.append(merged)

    assign_rs_ratings(stocks, spy_ret3m, spy_ret6m)
    stocks.sort(key=lambda x: -(x.get("marketCapB") or 0))

    now_utc = dt.datetime.now(tz=dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    payload = {
        "schemaVersion": "1.0",
        "asOfDate": market_regime.get("asOfDate"),
        "generatedAt": now_utc,
        "benchmark": "SPY",
        "universeSource": universe_source,
        "count": len(stocks),
        "baselines": {
            "priceBasis": "Adjusted Close (Yahoo Finance)",
            "maBasis": "50D / 200D Simple Moving Average",
            "rsBasis": "60% 3M (63D) + 40% 6M (126D) excess return vs SPY, universe percentile 1-99",
            "fundamentalBasis": "Latest Quarterly YoY / TTM (Yahoo Finance info)",
        },
        "marketRegime": market_regime,
        "stocks": stocks,
    }

    # Atomic write
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_suffix(output_path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp_path, output_path)

    return {
        "status": "ok",
        "outputPath": str(output_path),
        "asOfDate": payload["asOfDate"],
        "generatedAt": payload["generatedAt"],
        "count": len(stocks),
        "marketRegime": market_regime["status"],
    }


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Fetch S&P 500 + Nasdaq 100 US stock universe for GoodStock US SOP.")
    p.add_argument("--headless", action="store_true", help="Run non-interactively without prompts.")
    p.add_argument("--dry-run", action="store_true", help="Validate configuration and print plan without network/disk writes.")
    p.add_argument("--json", action="store_true", help="Emit structured JSON summary to stdout.")
    p.add_argument("--limit", type=int, default=0, help="Optional cap on number of tickers to fetch (0 = all).")
    p.add_argument("--workers", type=int, default=8, help="Concurrent workers for fundamentals fetch (default 8).")
    p.add_argument("--tickers", type=str, default="", help="Comma-separated custom tickers override (e.g. NVDA,MSFT,AAPL).")
    p.add_argument("--output", type=str, default=str(DEFAULT_OUTPUT), help="Output JSON file path.")
    return p.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    try:
        summary = run_fetch(args)
        if args.json:
            print(json.dumps(summary, ensure_ascii=False))
        else:
            print(f"[US Fetch] Done: {json.dumps(summary, ensure_ascii=False)}")
        return 0
    except Exception as exc:
        err = {"status": "error", "error": str(exc)}
        if args.json:
            print(json.dumps(err, ensure_ascii=False))
        else:
            print(f"[US Fetch] ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
