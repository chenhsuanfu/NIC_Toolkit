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
import bisect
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


def _extract_ohlcv_series(df: Any, symbol: str, multi: bool) -> List[Tuple[str, float, float, float, float]]:
    """Extract sorted (YYYY-MM-DD, high, low, close, volume) tuples from a yfinance DataFrame."""
    try:
        if df is None or getattr(df, "empty", True):
            return []
        if multi:
            if symbol not in df.columns.get_level_values(0):
                return []
            sub = df[symbol]
        else:
            sub = df
        c_col = "Close" if "Close" in sub.columns else ("Adj Close" if "Adj Close" in sub.columns else None)
        if c_col is None:
            return []
        closes = sub[c_col].dropna()
        has_h = "High" in sub.columns
        has_l = "Low" in sub.columns
        has_v = "Volume" in sub.columns
        out: List[Tuple[str, float, float, float, float]] = []
        for idx, val in closes.items():
            c = _to_float(val)
            if c is None or c <= 0:
                continue
            h = _to_float(sub.at[idx, "High"]) if has_h else c
            l = _to_float(sub.at[idx, "Low"]) if has_l else c
            v = _to_float(sub.at[idx, "Volume"]) if has_v else 0.0
            d_str = idx.strftime("%Y-%m-%d") if hasattr(idx, "strftime") else str(idx)[:10]
            out.append((d_str, max(h or c, c), min(l or c, c), c, max(v or 0.0, 0.0)))
        return out
    except Exception:
        return []


def compute_price_technicals(
    series: List[Tuple[str, float]],
    ohlcv_series: Optional[List[Tuple[str, float, float, float, float]]] = None,
) -> Dict[str, Any]:
    if not series:
        return {}
    closes = [p for _, p in series]
    last_date, price = series[-1]
    n = len(closes)

    ma20 = sum(closes[-20:]) / 20.0 if n >= 20 else None
    ma50 = sum(closes[-50:]) / 50.0 if n >= 50 else None
    ma60 = sum(closes[-60:]) / 60.0 if n >= 60 else None
    ma150 = sum(closes[-150:]) / 150.0 if n >= 150 else None
    ma200 = sum(closes[-200:]) / 200.0 if n >= 200 else None
    ma200_slope_20d = None
    if n >= 220 and ma200 is not None:
        ma200_prev = sum(closes[-220:-20]) / 200.0
        if ma200_prev > 0:
            ma200_slope_20d = ((ma200 - ma200_prev) / ma200_prev) * 100.0

    dist_ma50 = ((price - ma50) / ma50 * 100.0) if (ma50 and ma50 > 0) else None
    dist_ma200 = ((price - ma200) / ma200 * 100.0) if (ma200 and ma200 > 0) else None
    bias_60d = ((price - ma60) / ma60 * 100.0) if (ma60 and ma60 > 0) else None

    bb_lower_20 = None
    if n >= 20 and ma20 is not None:
        var20 = sum((x - ma20) ** 2 for x in closes[-20:]) / 20.0
        bb_lower_20 = ma20 - 2.0 * math.sqrt(var20)

    # RSI(14)
    rsi14 = None
    if n >= 15:
        gains = 0.0
        losses = 0.0
        for i in range(n - 14, n):
            diff = closes[i] - closes[i - 1]
            if diff > 0:
                gains += diff
            else:
                losses += abs(diff)
        avg_g = gains / 14.0
        avg_l = losses / 14.0
        rsi14 = 100.0 if (avg_l == 0 and avg_g > 0) else (50.0 if avg_l == 0 else (100.0 - 100.0 / (1.0 + avg_g / avg_l)))

    # OHLCV-based highs, lows, ATR, volume ratio (gracefully falls back to closes if ohlcv_series omitted)
    highs = [x[1] for x in ohlcv_series] if ohlcv_series and len(ohlcv_series) == n else closes
    lows = [x[2] for x in ohlcv_series] if ohlcv_series and len(ohlcv_series) == n else closes
    vols = [x[4] for x in ohlcv_series] if ohlcv_series and len(ohlcv_series) == n else []

    high_52w = max(highs[-252:]) if n >= 20 else None
    low_52w = min(lows[-252:]) if n >= 20 else None
    drawdown_52w = ((price - high_52w) / high_52w * 100.0) if (high_52w and high_52w > 0) else None
    above_52w_low = ((price - low_52w) / low_52w * 100.0) if (low_52w and low_52w > 0) else None

    high_20d = max(highs[-21:-1]) if n >= 21 else (max(highs[-20:]) if n >= 20 else None)
    high_55d = max(highs[-56:-1]) if n >= 56 else (max(highs[-55:]) if n >= 55 else None)

    vol_ratio_20d = None
    if len(vols) >= 21:
        avg_v20 = sum(vols[-21:-1]) / 20.0
        if avg_v20 > 0:
            vol_ratio_20d = vols[-1] / avg_v20

    atr14 = None
    atr_ratio = None
    if n >= 15:
        trs = []
        start_tr = max(1, n - 60)
        for i in range(start_tr, n):
            tr = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
            trs.append(tr)
        if len(trs) >= 14:
            atr14 = sum(trs[-14:]) / 14.0
            base_tr = sum(trs) / len(trs)
            if base_tr > 0:
                atr_ratio = atr14 / base_tr

    ret_3m = ((price / closes[-64]) - 1.0) * 100.0 if n >= 64 and closes[-64] > 0 else None
    ret_6m = ((price / closes[-127]) - 1.0) * 100.0 if n >= 127 and closes[-127] > 0 else None
    ret_1d = ((price / closes[-2]) - 1.0) * 100.0 if n >= 2 and closes[-2] > 0 else None

    return {
        "asOfDate": last_date,
        "price": _round_opt(price, 2),
        "change1dPct": _round_opt(ret_1d, 2),
        "ma20": _round_opt(ma20, 2),
        "ma50": _round_opt(ma50, 2),
        "ma60": _round_opt(ma60, 2),
        "ma150": _round_opt(ma150, 2),
        "ma200": _round_opt(ma200, 2),
        "ma200Slope20d": _round_opt(ma200_slope_20d, 2),
        "distMa50Pct": _round_opt(dist_ma50, 2),
        "distMa200Pct": _round_opt(dist_ma200, 2),
        "bias60dPct": _round_opt(bias_60d, 2),
        "high52w": _round_opt(high_52w, 2),
        "low52w": _round_opt(low_52w, 2),
        "drawdown52wPct": _round_opt(drawdown_52w, 2),
        "above52wLowPct": _round_opt(above_52w_low, 2),
        "rsi14": _round_opt(rsi14, 1),
        "bbLower20": _round_opt(bb_lower_20, 2),
        "atr14": _round_opt(atr14, 2),
        "atrRatio": _round_opt(atr_ratio, 2),
        "high20d": _round_opt(high_20d, 2),
        "high55d": _round_opt(high_55d, 2),
        "volRatio20d": _round_opt(vol_ratio_20d, 2),
        "ret3mPct": _round_opt(ret_3m, 2),
        "ret6mPct": _round_opt(ret_6m, 2),
        "aboveMa50": bool(ma50 is not None and price > ma50),
        "aboveMa200": bool(ma200 is not None and price > ma200),
        "maBullishAligned": bool(ma50 is not None and ma200 is not None and price > ma50 > ma200),
        "recentPrices": [round(p, 2) for p in closes[-60:]],
    }


def compute_event_window_returns(
    series: List[Tuple[str, float]],
    announce_date: str,
    bench_series: Optional[List[Tuple[str, float]]] = None,
) -> Optional[Dict[str, Any]]:
    """Compute T0, T+5, T+20, T+60 prices, returns, and excess returns vs benchmark using O(log N) bisect."""
    if not series or not announce_date:
        return None
    dates = [d for d, _ in series]
    closes = [p for _, p in series]
    idx = bisect.bisect_left(dates, announce_date)
    if idx >= len(dates):
        return None
    p0 = closes[idx]
    if p0 is None or p0 <= 0:
        return None

    t0_date = dates[idx]
    b_dates = [d for d, _ in bench_series] if bench_series else []
    b_closes = [p for _, p in bench_series] if bench_series else []
    b_idx = bisect.bisect_left(b_dates, t0_date) if b_dates else -1
    b_p0 = b_closes[b_idx] if (0 <= b_idx < len(b_closes) and b_closes[b_idx] > 0) else None

    out: Dict[str, Any] = {
        "announceDate": t0_date,
        "priceAtT0": _round_opt(p0, 2),
    }
    for label, offset in (("T5", 5), ("T20", 20), ("T60", 60)):
        t_idx = idx + offset
        if t_idx < len(closes) and closes[t_idx] > 0:
            p_n = closes[t_idx]
            ret_n = ((p_n - p0) / p0) * 100.0
            out[f"price{label}"] = _round_opt(p_n, 2)
            out[f"ret{label}"] = _round_opt(ret_n, 2)
            if b_p0 is not None and (b_idx + offset) < len(b_closes) and b_closes[b_idx + offset] > 0:
                b_ret = ((b_closes[b_idx + offset] - b_p0) / b_p0) * 100.0
                out[f"excess{label}"] = _round_opt(ret_n - b_ret, 2)
    return out


def build_us_event_backtest(
    fin_health: Optional[Dict[str, Any]],
    series: List[Tuple[str, float]],
    spy_series: Optional[List[Tuple[str, float]]] = None,
) -> List[Dict[str, Any]]:
    """Build compact annual 10-K / FY eventBacktest records for Time Machine verification."""
    if not fin_health or not series:
        return []
    history = fin_health.get("yearlyHistory") or []
    if not isinstance(history, list) or not history:
        return []

    asc = sorted(
        [r for r in history if isinstance(r, dict) and r.get("fy") is not None],
        key=lambda r: int(r["fy"]),
    )
    rows: List[Dict[str, Any]] = []
    for i, yr in enumerate(asc):
        fy = int(yr["fy"])
        # Anchor at typical 10-K / FY reporting window (next year Feb 28) to avoid look-ahead bias
        approx_announce = f"{fy + 1}-02-28"
        win = compute_event_window_returns(series, approx_announce, spy_series)
        if not win:
            continue
        prev_score = _to_float(asc[i - 1].get("avgScore")) if i > 0 else None
        curr_score = _to_float(yr.get("avgScore"))
        delta = _round_opt(curr_score - prev_score, 2) if (curr_score is not None and prev_score is not None) else None
        rows.append({
            "period": f"FY{fy}",
            "currScore": curr_score,
            "prevScore": prev_score,
            "scoreDelta": delta,
            **win,
        })
    return rows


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


def _df_row_val(df: Any, names: Tuple[str, ...], col: Any) -> Optional[float]:
    if df is None or getattr(df, "empty", True):
        return None
    for name in names:
        if name in df.index:
            try:
                v = _to_float(df.at[name, col])
                if v is not None:
                    return v
            except Exception:
                continue
    return None


def _score_profitability(op_margin_pct: Optional[float]) -> Optional[float]:
    if op_margin_pct is None:
        return None
    if op_margin_pct < 0:
        return 0.5
    if op_margin_pct < 5:
        return 1.5
    if op_margin_pct < 12:
        return 2.5
    if op_margin_pct < 20:
        return 3.5
    if op_margin_pct < 30:
        return 4.5
    return 5.0


def _score_growth(rev_yoy_pct: Optional[float]) -> Optional[float]:
    if rev_yoy_pct is None:
        return None
    if rev_yoy_pct < 0:
        return 0.5
    if rev_yoy_pct < 3:
        return 1.5
    if rev_yoy_pct < 8:
        return 2.5
    if rev_yoy_pct < 15:
        return 3.5
    if rev_yoy_pct < 25:
        return 4.5
    return 5.0


def _score_dividend(yield_pct: Optional[float], div_paid_pos: bool, div_growing: bool, payout_over_100: bool) -> Optional[float]:
    if yield_pct is None and not div_paid_pos:
        return 0.0
    y = yield_pct if yield_pct is not None else 0.0
    if y <= 0 and not div_paid_pos:
        return 0.0
    score = 0.0
    for th in (0.5, 1.0, 2.0, 3.0, 4.0):
        if y >= th:
            score += 1.0
    if div_growing and y >= 0.5:
        score = min(5.0, score + 1.0)
    if payout_over_100:
        score = min(2.0, score)
    return round(score, 1)


def _compute_annual_fin_health(tk: Any, info: Dict[str, Any], sector: str) -> Optional[Dict[str, Any]]:
    """
    Compute 4-year annual 5-dimension financial health scores (0..5, None for missing - never 0),
    health color (GREEN / YELLOW / RED / GRAY), YoY deltas, and revenue vs share count comparison.
    """
    try:
        inc = tk.financials
        bs = tk.balance_sheet
        cf = tk.cashflow
    except Exception:
        return None

    if inc is None or getattr(inc, "empty", True):
        return None

    # Sort fiscal year columns descending (newest first), keep up to 5 years
    cols = sorted(list(inc.columns), reverse=True)[:5]
    if not cols:
        return None

    is_financial = bool(re.search(r"financial", sector or "", re.I))
    div_yield_raw = _to_float(info.get("dividendYield"))
    # yfinance dividendYield may be percentage (e.g. 1.5) or decimal (0.015)
    div_yield_pct = (div_yield_raw * 100.0) if (div_yield_raw is not None and div_yield_raw < 0.25) else div_yield_raw

    # Helper to match balance sheet / cashflow column by same year
    def _match_col(df: Any, target_col: Any) -> Any:
        if df is None or getattr(df, "empty", True):
            return None
        if target_col in df.columns:
            return target_col
        t_year = getattr(target_col, "year", None) or str(target_col)[:4]
        for c in df.columns:
            c_year = getattr(c, "year", None) or str(c)[:4]
            if str(c_year) == str(t_year):
                return c
        return None

    raw_years: List[Dict[str, Any]] = []
    for col in cols:
        fy = str(getattr(col, "year", None) or str(col)[:4])
        bs_col = _match_col(bs, col)
        cf_col = _match_col(cf, col)

        rev = _df_row_val(inc, ("Total Revenue", "Operating Revenue"), col)
        op_inc = _df_row_val(inc, ("Operating Income", "EBIT", "Operating Income Loss"), col)
        int_exp = _df_row_val(inc, ("Interest Expense", "Interest Expense Non Operating"), col)
        net_inc = _df_row_val(inc, ("Net Income", "Net Income Common Stockholders"), col)
        shares = _df_row_val(inc, ("Diluted Average Shares", "Basic Average Shares"), col)

        total_debt = _df_row_val(bs, ("Total Debt", "Long Term Debt And Capital Lease Obligation", "Long Term Debt"), bs_col) if bs_col is not None else None
        cash = _df_row_val(bs, ("Cash And Cash Equivalents", "Cash Cash Equivalents And Short Term Investments"), bs_col) if bs_col is not None else None
        cur_assets = _df_row_val(bs, ("Current Assets", "Total Current Assets"), bs_col) if bs_col is not None else None
        cur_liab = _df_row_val(bs, ("Current Liabilities", "Total Current Liabilities"), bs_col) if bs_col is not None else None
        equity = _df_row_val(bs, ("Stockholders Equity", "Total Equity Gross Minority Interest", "Common Stock Equity"), bs_col) if bs_col is not None else None
        inv_cap = _df_row_val(bs, ("Invested Capital",), bs_col) if bs_col is not None else None

        fcf = _df_row_val(cf, ("Free Cash Flow",), cf_col) if cf_col is not None else None
        if fcf is None and cf_col is not None:
            ocf = _df_row_val(cf, ("Operating Cash Flow", "Total Cash From Operating Activities"), cf_col)
            capex = _df_row_val(cf, ("Capital Expenditure", "Capital Expenditures"), cf_col)
            if ocf is not None and capex is not None:
                fcf = ocf - abs(capex)
        div_paid = _df_row_val(cf, ("Cash Dividends Paid", "Common Stock Dividend Paid"), cf_col) if cf_col is not None else None
        div_abs = abs(div_paid) if div_paid is not None else 0.0

        op_margin_pct = (op_inc / rev * 100.0) if (op_inc is not None and rev and rev > 0) else None
        fcf_margin_pct = (fcf / rev * 100.0) if (fcf is not None and rev and rev > 0) else None
        d2e = (total_debt / equity) if (total_debt is not None and equity and equity > 0) else None
        net_debt = (total_debt - (cash or 0.0)) if total_debt is not None else None
        net_d2e = (net_debt / equity) if (net_debt is not None and equity and equity > 0) else None
        cur_ratio = (cur_assets / cur_liab) if (cur_assets is not None and cur_liab and cur_liab > 0) else None

        int_cov = None
        if op_inc is not None:
            if int_exp is None or abs(int_exp) < 1.0:
                int_cov = 99.0 if op_inc > 0 else 0.0
            else:
                int_cov = op_inc / abs(int_exp)

        # ROIC = NOPAT / Invested Capital (approx 21% tax)
        roic_pct = None
        if op_inc is not None:
            denom = inv_cap if (inv_cap and inv_cap > 0) else ((equity or 0.0) + (total_debt or 0.0) - (cash or 0.0))
            if denom and denom > 0:
                roic_pct = (op_inc * 0.79 / denom) * 100.0

        raw_years.append({
            "fy": fy,
            "rev": rev,
            "opInc": op_inc,
            "netInc": net_inc,
            "shares": shares,
            "fcf": fcf,
            "divAbs": div_abs,
            "opMarginPct": op_margin_pct,
            "fcfMarginPct": fcf_margin_pct,
            "d2e": d2e,
            "netD2e": net_d2e,
            "curRatio": cur_ratio,
            "intCov": int_cov,
            "roicPct": roic_pct,
        })

    # Compute YoY metrics & 5-dim scores for each year (newest first, up to 4 years)
    yearly_history: List[Dict[str, Any]] = []
    for i in range(min(4, len(raw_years))):
        cur = raw_years[i]
        prev = raw_years[i + 1] if (i + 1) < len(raw_years) else None

        rev_yoy = ((cur["rev"] / prev["rev"]) - 1.0) * 100.0 if (prev and cur["rev"] and prev["rev"] and prev["rev"] > 0) else None
        shares_yoy = ((cur["shares"] / prev["shares"]) - 1.0) * 100.0 if (prev and cur["shares"] and prev["shares"] and prev["shares"] > 0) else None

        # 1. Profitability
        s_prof = _score_profitability(cur["opMarginPct"])
        # 2. Growth (strictly total revenue YoY)
        s_grow = _score_growth(rev_yoy)
        # 3. Dividend
        div_growing = bool(prev and cur["divAbs"] > 0 and prev["divAbs"] > 0 and cur["divAbs"] >= prev["divAbs"] * 0.99)
        payout_over_100 = bool(cur["divAbs"] > 0 and (cur["netInc"] is None or cur["netInc"] <= 0 or cur["divAbs"] > cur["netInc"]))
        s_div = _score_dividend(div_yield_pct if i == 0 else (div_yield_pct if cur["divAbs"] > 0 else 0.0), cur["divAbs"] > 0, div_growing, payout_over_100)

        # 4. Financial Stability -> Health Color (RED / GREEN / YELLOW / GRAY)
        red_flags = []
        if not is_financial and cur["netD2e"] is not None and cur["netD2e"] > 2.5:
            red_flags.append("淨負債過重")
        elif not is_financial and cur["d2e"] is not None and cur["d2e"] > 3.5:
            red_flags.append("負債比過高")
        if cur["intCov"] is not None and cur["intCov"] < 2.0:
            red_flags.append("付息吃力")
        if cur["fcf"] is not None and cur["fcf"] < 0 and prev and prev["fcf"] is not None and prev["fcf"] < 0:
            red_flags.append("連兩年自由現金流為負")

        has_stab_data = any(x is not None for x in (cur["d2e"], cur["intCov"], cur["fcf"], cur["curRatio"]))
        if not has_stab_data:
            health_color = "GRAY"
            s_stab = None
        elif red_flags:
            health_color = "RED"
            s_stab = 1.0
        else:
            ok_debt = is_financial or (cur["netD2e"] is not None and cur["netD2e"] <= 1.0) or (cur["d2e"] is not None and cur["d2e"] <= 1.2)
            ok_int = cur["intCov"] is None or cur["intCov"] >= 5.0
            ok_fcf = cur["fcf"] is not None and cur["fcf"] > 0 and (prev is None or prev["fcf"] is None or prev["fcf"] > 0)
            ok_liq = is_financial or cur["curRatio"] is None or cur["curRatio"] >= 1.0
            if ok_debt and ok_int and ok_fcf and ok_liq:
                health_color = "GREEN"
                s_stab = 5.0
            else:
                health_color = "YELLOW"
                s_stab = 3.0

        # 5. Capital Allocation (ROIC + FCF Margin + Share count change)
        s_cap = None
        if cur["roicPct"] is not None or cur["fcfMarginPct"] is not None:
            cap_pts = 0.0
            if cur["roicPct"] is not None:
                if cur["roicPct"] >= 15:
                    cap_pts += 2.0
                elif cur["roicPct"] >= 10:
                    cap_pts += 1.2
                elif cur["roicPct"] >= 5:
                    cap_pts += 0.6
            if cur["fcfMarginPct"] is not None:
                if cur["fcfMarginPct"] >= 15:
                    cap_pts += 2.0
                elif cur["fcfMarginPct"] >= 8:
                    cap_pts += 1.2
                elif cur["fcfMarginPct"] > 0:
                    cap_pts += 0.6
            if shares_yoy is not None:
                if shares_yoy <= -1.0:
                    cap_pts += 1.0
                elif shares_yoy <= 2.0:
                    cap_pts += 0.5
                elif shares_yoy > 3.0:
                    cap_pts -= 0.5
            else:
                cap_pts += 0.5
            s_cap = round(max(0.0, min(5.0, cap_pts)), 1)

        dims = {
            "profitability": s_prof,
            "growth": s_grow,
            "dividend": s_div,
            "stability": s_stab,
            "capitalAlloc": s_cap,
        }
        valid_vals = [v for v in dims.values() if v is not None]
        avg_score = round(sum(valid_vals) / len(valid_vals), 2) if valid_vals else None

        yearly_history.append({
            "fy": cur["fy"],
            "avgScore": avg_score,
            "healthColor": health_color,
            "redFlags": red_flags,
            "dims": dims,
            "revYoYPct": _round_opt(rev_yoy, 1),
            "sharesYoYPct": _round_opt(shares_yoy, 1),
            "opMarginPct": _round_opt(cur["opMarginPct"], 1),
            "fcfMarginPct": _round_opt(cur["fcfMarginPct"], 1),
            "roicPct": _round_opt(cur["roicPct"], 1),
        })

    if not yearly_history:
        return None

    latest = yearly_history[0]
    prev_yr = yearly_history[1] if len(yearly_history) > 1 else None
    delta_yoy = (
        round(latest["avgScore"] - prev_yr["avgScore"], 2)
        if (prev_yr and latest["avgScore"] is not None and prev_yr["avgScore"] is not None)
        else None
    )

    # Build plain-language change summary (highlight dimension changes + rev vs share count)
    notes = []
    if prev_yr:
        dim_labels = [
            ("profitability", "獲利"),
            ("growth", "成長"),
            ("dividend", "股息"),
            ("stability", "穩健"),
            ("capitalAlloc", "資本配置"),
        ]
        movers = []
        for k, lbl in dim_labels:
            a, b = latest["dims"].get(k), prev_yr["dims"].get(k)
            if a is not None and b is not None and abs(a - b) >= 0.5:
                movers.append(f"{lbl}{'+' if a > b else ''}{a - b:.1f}")
        if movers:
            notes.append("年度變化：" + "、".join(movers[:3]))
        if prev_yr["healthColor"] != latest["healthColor"]:
            notes.append(f"健康色 {prev_yr['healthColor']}→{latest['healthColor']}")

    if latest["revYoYPct"] is not None:
        share_note = ""
        if latest["sharesYoYPct"] is not None:
            if latest["sharesYoYPct"] <= -1.5:
                share_note = f"（股數 {latest['sharesYoYPct']:+.1f}% 回購助攻）"
            elif latest["sharesYoYPct"] >= 3.0:
                share_note = f"（股數 {latest['sharesYoYPct']:+.1f}% 增資稀釋）"
            else:
                share_note = f"（股數 {latest['sharesYoYPct']:+.1f}% 穩定）"
        notes.append(f"年總營收 {latest['revYoYPct']:+.1f}%{share_note}")

    if latest["redFlags"]:
        notes.append("紅線警訊：" + "、".join(latest["redFlags"]))

    return {
        "latestFy": latest["fy"],
        "avgScore": latest["avgScore"],
        "prevAvgScore": prev_yr["avgScore"] if prev_yr else None,
        "deltaYoY": delta_yoy,
        "healthColor": latest["healthColor"],
        "prevHealthColor": prev_yr["healthColor"] if prev_yr else None,
        "redFlags": latest["redFlags"],
        "dims": latest["dims"],
        "prevDims": prev_yr["dims"] if prev_yr else None,
        "roicPct": latest["roicPct"],
        "sharesYoYPct": latest["sharesYoYPct"],
        "changeSummary": "；".join(notes) if notes else "近年度財報數據追蹤中",
        "yearlyHistory": yearly_history,
    }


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
            pb_ratio = _to_float(info.get("priceToBook"))
            peg = _to_float(info.get("pegRatio"))
            if peg is None:
                peg = _to_float(info.get("trailingPegRatio"))

            # Yahoo debtToEquity is usually reported in percentage (e.g. 120 = 1.20x)
            d2e_raw = _to_float(info.get("debtToEquity"))
            d2e_ratio = (d2e_raw / 100.0) if d2e_raw is not None else None

            sector_str = str(info.get("sector") or "Unknown").strip()
            fin_health = _compute_annual_fin_health(tk, info, sector_str)

            return {
                "code": symbol,
                "name": str(info.get("shortName") or info.get("longName") or symbol).strip(),
                "sector": sector_str,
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
                "pb": _round_opt(pb_ratio, 2),
                "pegRatio": _round_opt(peg, 2),
                "debtToEquity": _round_opt(d2e_ratio, 2),
                "nextEarningsDate": _parse_next_earnings_date(info, today),
                "finHealth": fin_health,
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

    log_fn(f"[US Fetch] Downloading 3Y adjusted price history for benchmarks + {len(tickers)} stocks...")

    # 1) Benchmarks batch (3Y for Time Machine excess returns vs SPY)
    benchmarks = ["SPY", "QQQ", "^VIX", "^TNX"]
    bench_df = yf.download(
        benchmarks,
        period="3y",
        group_by="ticker",
        auto_adjust=True,
        progress=False,
        threads=True,
    )
    bench_tech: Dict[str, Dict[str, Any]] = {}
    spy_series: List[Tuple[str, float]] = []
    for b in benchmarks:
        b_ser = _extract_close_series(bench_df, b, multi=True)
        if b == "SPY":
            spy_series = b_ser
        bench_tech[b] = compute_price_technicals(b_ser)
    market_regime = build_market_regime(bench_tech)
    spy_ret3m = _to_float(bench_tech.get("SPY", {}).get("ret3mPct"))
    spy_ret6m = _to_float(bench_tech.get("SPY", {}).get("ret6mPct"))

    # 2) Stock prices in chunks of 100 (3Y kept in memory only for eventBacktest, never written raw to JSON)
    price_map: Dict[str, Dict[str, Any]] = {}
    series_map: Dict[str, List[Tuple[str, float]]] = {}
    chunk_size = 100
    for i in range(0, len(tickers), chunk_size):
        batch = tickers[i : i + chunk_size]
        log_fn(f"[US Fetch] Price batch {i + 1}-{min(i + len(batch), len(tickers))}/{len(tickers)}")
        try:
            df = yf.download(
                batch,
                period="3y",
                group_by="ticker",
                auto_adjust=True,
                progress=False,
                threads=True,
            )
            multi = len(batch) > 1
            for sym in batch:
                ohlcv = _extract_ohlcv_series(df, sym, multi=multi)
                ser = [(d, c) for d, _, _, c, _ in ohlcv] if ohlcv else _extract_close_series(df, sym, multi=multi)
                tech = compute_price_technicals(ser, ohlcv_series=ohlcv)
                if tech.get("price") is not None:
                    price_map[sym] = tech
                    series_map[sym] = ser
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

    # 4) Merge, build Time Machine eventBacktest & compute RS Rating
    stocks: List[Dict[str, Any]] = []
    for sym in valid_tickers:
        fund = fund_map.get(sym, {"code": sym, "name": sym})
        eb = build_us_event_backtest(fund.get("finHealth"), series_map.get(sym, []), spy_series)
        merged = {**fund, **price_map[sym]}
        if eb:
            merged["eventBacktest"] = eb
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
            "fundamentalBasis": "4Y Annual 5-Dim Health Score (0-5, missing=null) + Latest Quarterly YoY / TTM",
            "timeMachineBasis": "3Y Adjusted Close eventBacktest anchored at FY+1 02-28 (T+5 / T+20 / T+60 vs SPY)",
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
