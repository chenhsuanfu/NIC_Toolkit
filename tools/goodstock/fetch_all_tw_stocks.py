"""
fetch_all_tw_stocks.py
雙引擎全市場台股 (TWSE + TPEx) 財報與行情更新器：
1. 免費官方 OpenAPI：每日快速更新全部 ~1,981 檔上市櫃收盤價、PE / PB / 殖利率、產業別（零 FinMind 額度）。
2. 漸進式輪巡補齊：每次最多從 FinMind 補抓 BATCH_SIZE (預設 100) 檔最久未更新個股的完整 8~10 季財報
   （損益表、資產負債表、現金流量表）與 18 個月營收，累積保存於 tools/goodstock/tw-universe-index.json。
   若遇 FinMind 額度上限 (HTTP 402/429) 會安全提早存檔退出，絕不影響其他工具額度。
"""
import argparse
import bisect
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
import requests

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) NICToolkit/1.0",
    "Accept": "application/json"
}
FINMIND_URL = "https://api.finmindtrade.com/api/v4/data"
FINMIND_TOKEN = os.environ.get("FINMIND_TOKEN", "").strip()
BATCH_SIZE = int(os.environ.get("GOODSTOCK_BATCH_SIZE", "100"))
OUT_PATH = Path(__file__).resolve().parent / "tw-universe-index.json"


class RateLimitError(Exception):
    pass


def fetch_json(url: str) -> list:
    resp = requests.get(url, headers=HEADERS, timeout=45)
    resp.raise_for_status()
    data = resp.json()
    return data if isinstance(data, list) else []


def to_float(val, default=None):
    if val is None:
        return default
    s = str(val).replace(",", "").replace("%", "").strip()
    if not s or s in ("-", "--", "N/A", "NaN"):
        return default
    try:
        return float(s)
    except ValueError:
        return default


def fetch_finmind(dataset: str, data_id: str, start_date: str) -> list:
    params = {"dataset": dataset, "data_id": data_id, "start_date": start_date}
    if FINMIND_TOKEN:
        params["token"] = FINMIND_TOKEN
    resp = requests.get(FINMIND_URL, params=params, timeout=30)
    if resp.status_code in (402, 429):
        raise RateLimitError(f"FinMind rate limit (HTTP {resp.status_code})")
    resp.raise_for_status()
    payload = resp.json()
    status = payload.get("status")
    if status in (402, 429):
        raise RateLimitError(f"FinMind rate limit ({payload.get('msg')})")
    if status != 200:
        return []
    return payload.get("data", []) or []


def date_to_q(d_str: str) -> str:
    if not d_str or len(d_str) < 7:
        return ""
    y = int(d_str[:4])
    m = int(d_str[5:7])
    q = (m - 1) // 3 + 1
    return f"{y}Q{q}"


def tw_quarter_announce_date(q_str: str) -> str:
    """Taiwan statutory latest disclosure dates: Q1 5/15, Q2 8/14, Q3 11/14, Q4 next-year 3/31."""
    m = re.match(r"^(\d{4})Q([1-4])$", str(q_str or "").strip().upper())
    if not m:
        return ""
    y, q = int(m.group(1)), int(m.group(2))
    if q == 1:
        return f"{y}-05-15"
    if q == 2:
        return f"{y}-08-14"
    if q == 3:
        return f"{y}-11-14"
    return f"{y + 1}-03-31"


def build_tw_event_backtest(quarters: list, price_rows: list) -> list:
    """Compute compact T0 / T+5 / T+20 / T+60 price snapshots for up to 8 recent quarters in memory."""
    if not quarters or not price_rows:
        return []
    series = []
    for r in sorted(price_rows, key=lambda x: str(x.get("date") or "")):
        dt_str = str(r.get("date") or "")[:10]
        close = to_float(r.get("close"), 0.0) or 0.0
        if len(dt_str) == 10 and close > 0:
            series.append((dt_str, close))
    if not series:
        return []

    dates = [d for d, _ in series]
    closes = [p for _, p in series]
    out = []
    for q_obj in quarters[-8:]:
        q_key = str(q_obj.get("q") or "")
        ann = tw_quarter_announce_date(q_key)
        if not ann:
            continue
        idx = bisect.bisect_left(dates, ann)
        if idx >= len(dates):
            continue
        p0 = closes[idx]
        if p0 <= 0:
            continue
        rec = {
            "period": q_key,
            "announceDate": dates[idx],
            "priceAtT0": round(p0, 2),
        }
        for label, offset in (("T5", 5), ("T20", 20), ("T60", 60)):
            t_idx = idx + offset
            if t_idx < len(closes) and closes[t_idx] > 0:
                p_n = closes[t_idx]
                rec[f"price{label}"] = round(p_n, 2)
                rec[f"ret{label}"] = round(((p_n - p0) / p0) * 100.0, 2)
        out.append(rec)
    return out


def compute_tw_dual_engine_technicals(p_rows_sorted: list, quarters: list, current_pe=None) -> dict:
    """Compute compact Dual-Engine technical & historical PE percentile indicators in memory (zero extra API calls)."""
    if not p_rows_sorted:
        return {}
    closes = []
    highs = []
    lows = []
    vols = []
    dates = []
    for r in p_rows_sorted:
        c = to_float(r.get("close"), 0.0) or 0.0
        if c <= 0:
            continue
        h = to_float(r.get("max"), c) or c
        l = to_float(r.get("min"), c) or c
        v = to_float(r.get("Trading_Volume"), 0.0) or 0.0
        dt_str = str(r.get("date") or "")[:10]
        closes.append(c)
        highs.append(max(h, c))
        lows.append(min(l, c))
        vols.append(v)
        dates.append(dt_str)

    n = len(closes)
    if n == 0:
        return {}
    price = closes[-1]
    out = {}

    if n >= 20:
        ma20 = sum(closes[-20:]) / 20.0
        out["ma20"] = round(ma20, 2)
        var20 = sum((x - ma20) ** 2 for x in closes[-20:]) / 20.0
        out["bbLower20"] = round(ma20 - 2.0 * math.sqrt(var20), 2)
        prev20_h = highs[-21:-1] if n >= 21 else highs[-20:]
        if prev20_h:
            out["high20d"] = round(max(prev20_h), 2)
        if n >= 21:
            avg_v20 = sum(vols[-21:-1]) / 20.0
            if avg_v20 > 0:
                out["volRatio20d"] = round(vols[-1] / avg_v20, 2)
    if n >= 50:
        out["ma50"] = round(sum(closes[-50:]) / 50.0, 2)
    if n >= 55:
        prev55_h = highs[-56:-1] if n >= 56 else highs[-55:]
        if prev55_h:
            out["high55d"] = round(max(prev55_h), 2)
    if n >= 60:
        ma60 = sum(closes[-60:]) / 60.0
        out["ma60"] = round(ma60, 2)
        if ma60 > 0:
            out["bias60dPct"] = round(((price - ma60) / ma60) * 100.0, 2)
    if n >= 150:
        out["ma150"] = round(sum(closes[-150:]) / 150.0, 2)
    if n >= 200:
        ma200 = sum(closes[-200:]) / 200.0
        out["ma200"] = round(ma200, 2)
        if n >= 220:
            ma200_prev = sum(closes[-220:-20]) / 200.0
            if ma200_prev > 0:
                out["ma200Slope20d"] = round(((ma200 - ma200_prev) / ma200_prev) * 100.0, 2)

    if n >= 20:
        win_h = highs[-252:]
        win_l = lows[-252:]
        h52 = max(win_h)
        l52 = min(win_l)
        out["high52w"] = round(h52, 2)
        out["low52w"] = round(l52, 2)
        if h52 > 0:
            out["drawdown52wPct"] = round(((price - h52) / h52) * 100.0, 2)
        if l52 > 0:
            out["above52wLowPct"] = round(((price - l52) / l52) * 100.0, 2)

    # RSI(14)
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
        out["rsi14"] = 100.0 if (avg_l == 0 and avg_g > 0) else (50.0 if avg_l == 0 else round(100.0 - 100.0 / (1.0 + avg_g / avg_l), 1))

    # ATR(14) & ATR convergence ratio vs 60-day TR baseline
    if n >= 15:
        trs = []
        start_tr = max(1, n - 60)
        for i in range(start_tr, n):
            tr = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
            trs.append(tr)
        if len(trs) >= 14:
            atr14 = sum(trs[-14:]) / 14.0
            out["atr14"] = round(atr14, 2)
            base_tr = sum(trs) / len(trs)
            if base_tr > 0:
                out["atrRatio"] = round(atr14 / base_tr, 2)

    # Historical PE percentile (using rolling 4Q TTM EPS vs historical prices at quarter announcement dates)
    cur_pe = to_float(current_pe)
    if cur_pe is not None and cur_pe > 0 and quarters and len(quarters) >= 5:
        hist_pes = []
        for idx_q in range(3, len(quarters)):
            ttm_eps = sum(to_float(quarters[j].get("eps"), 0.0) or 0.0 for j in range(idx_q - 3, idx_q + 1))
            if ttm_eps <= 0:
                continue
            ann = tw_quarter_announce_date(quarters[idx_q].get("q"))
            if not ann:
                continue
            p_idx = bisect.bisect_left(dates, ann)
            if p_idx < n and closes[p_idx] > 0:
                # Sample up to 3 checkpoints around the quarter to build distribution
                for off in (0, 20, 40):
                    if p_idx + off < n and closes[p_idx + off] > 0:
                        hist_pes.append(closes[p_idx + off] / ttm_eps)
        if len(hist_pes) >= 6:
            below = sum(1 for x in hist_pes if x <= cur_pe)
            out["pe5yPct"] = round((below / len(hist_pes)) * 100.0, 1)

    return out


def fetch_stock_full_financials(code: str, start_q: str, start_m: str) -> tuple:
    # 1. Monthly revenues (18+ months for YoY & MoM)
    rev_rows = fetch_finmind("TaiwanStockMonthRevenue", code, start_m)
    ym_map = {}
    for r in rev_rows:
        y = r.get("revenue_year")
        m = r.get("revenue_month")
        if not y or not m:
            continue
        ym = f"{int(y)}-{int(m):02d}"
        ym_map[ym] = round(float(r.get("revenue", 0) or 0) / 1e6, 2)

    sorted_yms = sorted(ym_map.keys())
    monthly_revs = []
    for ym in sorted_yms[-15:]:
        y, m = int(ym[:4]), int(ym[5:7])
        cur = ym_map[ym]
        prev_y_ym = f"{y - 1}-{m:02d}"
        prev_m_y, prev_m = (y - 1, 12) if m == 1 else (y, m - 1)
        prev_m_ym = f"{prev_m_y}-{prev_m:02d}"
        py = ym_map.get(prev_y_ym, 0)
        pm = ym_map.get(prev_m_ym, 0)
        yoy = round(((cur - py) / py) * 100, 2) if py > 0 else 0.0
        mom = round(((cur - pm) / pm) * 100, 2) if pm > 0 else 0.0
        # Compute true YTD cumulative revenue YoY (1..m of year y vs 1..m of year y-1)
        cur_ytd_keys = [f"{y}-{mm:02d}" for mm in range(1, m + 1)]
        prev_ytd_keys = [f"{y - 1}-{mm:02d}" for mm in range(1, m + 1)]
        if all(k in ym_map for k in cur_ytd_keys) and all(k in ym_map for k in prev_ytd_keys):
            cur_ytd = sum(ym_map[k] for k in cur_ytd_keys)
            prev_ytd = sum(ym_map[k] for k in prev_ytd_keys)
            cum_yoy = round(((cur_ytd - prev_ytd) / prev_ytd) * 100, 2) if prev_ytd > 0 else yoy
        else:
            cum_yoy = yoy
        monthly_revs.append({"ym": ym, "month": ym, "revM": cur, "mom": mom, "yoy": yoy, "cumYoY": cum_yoy})

    # 2. Quarterly income statements
    fin_rows = fetch_finmind("TaiwanStockFinancialStatements", code, start_q)
    q_data = {}
    for r in fin_rows:
        q = date_to_q(str(r.get("date", "")))
        if not q:
            continue
        b = q_data.setdefault(q, {})
        t = str(r.get("type", ""))
        v = to_float(r.get("value"), 0.0) or 0.0
        if t in ("Revenue", "TotalOperatingRevenue"):
            b["rev"] = v
        elif t in ("OperatingIncome", "OperatingProfit"):
            b["op"] = v
        elif t in ("IncomeAfterTaxes", "EquityAttributableToOwnersOfParent", "NetIncome"):
            b["net"] = v
        elif t == "EPS":
            b["eps"] = v

    # 3. Cash flow statements (FCF = Operating CF - CapEx)
    cf_rows = fetch_finmind("TaiwanStockCashFlowsStatement", code, start_q)
    for r in cf_rows:
        q = date_to_q(str(r.get("date", "")))
        if not q:
            continue
        b = q_data.setdefault(q, {})
        t = str(r.get("type", ""))
        v = to_float(r.get("value"), 0.0) or 0.0
        if t == "CashFlowsFromOperatingActivities":
            b["ocf"] = v
        elif t in ("PropertyAndPlantAndEquipment", "AcquisitionOfPropertyPlantAndEquipment"):
            b["capex"] = v

    # 4. Balance sheet (Inventory for turnover)
    bs_rows = fetch_finmind("TaiwanStockBalanceSheet", code, start_q)
    for r in bs_rows:
        q = date_to_q(str(r.get("date", "")))
        if not q:
            continue
        b = q_data.setdefault(q, {})
        t = str(r.get("type", ""))
        v = to_float(r.get("value"), 0.0) or 0.0
        if t in ("Inventories", "Inventory"):
            b["inv"] = v

    sorted_qs = sorted(q_data.keys())
    quarters = []
    for q in sorted_qs[-10:]:
        b = q_data[q]
        rev = b.get("rev", 0.0)
        op = b.get("op", 0.0)
        net = b.get("net", 0.0)
        eps = b.get("eps", 0.0)
        ocf = b.get("ocf", 0.0)
        capex = b.get("capex", 0.0)
        inv = b.get("inv", 0.0)
        fcf_m = round((ocf + capex) / 1e6, 2) if capex < 0 else round((ocf - capex) / 1e6, 2)
        op_margin = round((op / rev) * 100, 2) if rev > 0 else 0.0
        net_margin = round((net / rev) * 100, 2) if rev > 0 else 0.0
        inv_turn = round((rev * 0.7) / inv, 2) if inv > 0 and rev > 0 else 0.0

        prev_y_q = f"{int(q[:4]) - 1}{q[4:]}"
        prev_b = q_data.get(prev_y_q, {})
        prev_rev = prev_b.get("rev", 0.0)
        prev_net = prev_b.get("net", 0.0)
        rev_yoy = round(((rev - prev_rev) / prev_rev) * 100, 2) if prev_rev > 0 else 0.0
        net_yoy = round(((net - prev_net) / abs(prev_net)) * 100, 2) if prev_net != 0 else 0.0

        quarters.append({
            "q": q,
            "revM": round(rev / 1e6, 2),
            "opMargin": op_margin,
            "netMargin": net_margin,
            "eps": round(eps, 2),
            "revYoY": rev_yoy,
            "netProfitYoY": net_yoy,
            "invTurnover": inv_turn,
            "fcfM": fcf_m
        })

    return monthly_revs, quarters


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Dual-engine TW stock universe & Time Machine eventBacktest updater.")
    p.add_argument("--headless", action="store_true", help="Run non-interactively without prompts.")
    p.add_argument("--dry-run", action="store_true", help="Validate config and output path without network or disk writes.")
    p.add_argument("--json", action="store_true", help="Emit structured JSON summary to stdout.")
    p.add_argument("--batch-size", type=int, default=BATCH_SIZE, help="Max FinMind financial/backtest stocks per run.")
    p.add_argument("--output", type=str, default=str(OUT_PATH), help="Output JSON file path.")
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    out_path = Path(args.output).resolve()
    log_fn = (lambda msg: None) if args.json else (lambda msg: print(msg, file=sys.stderr))

    if args.dry_run:
        summary = {
            "status": "dry_run",
            "outputPath": str(out_path),
            "batchSize": args.batch_size,
            "timeMachineWindow": "3Y TaiwanStockPrice -> compact 8Q eventBacktest (T+5/T+20/T+60)",
            "note": "Dry-run verified CLI parameters without network or disk writes."
        }
        print(json.dumps(summary, ensure_ascii=False) if args.json else f"[TW Fetch] Dry-run: {json.dumps(summary, ensure_ascii=False)}")
        return 0

    # Load existing universe index to preserve accumulated 8-quarter financials
    prev_map = {}
    if out_path.exists():
        try:
            old = json.loads(out_path.read_text(encoding="utf-8"))
            for s in old.get("stocks", []):
                if s.get("code"):
                    prev_map[s["code"]] = s
        except Exception as exc:
            log_fn(f"[Warn] Could not load existing index: {exc}")

    stocks_map = {}
    today_date_str = datetime.now().strftime("%Y-%m-%d")

    def append_daily_pv(prev_obj: dict, price_val: float, vol_lots: int) -> dict:
        prices = list(prev_obj.get("recentPrices") or [])
        vols = list(prev_obj.get("recentVolumes") or [])
        last_dt = str(prev_obj.get("lastPriceDate") or "")
        if last_dt == today_date_str and prices:
            prices[-1] = round(price_val, 2)
            if vols:
                vols[-1] = vol_lots
            else:
                vols.append(vol_lots)
        else:
            prices.append(round(price_val, 2))
            vols.append(vol_lots)
        prices = prices[-65:]
        vols = vols[-65:]
        out = {
            "recentPrices": prices,
            "recentVolumes": vols,
            "volumeLots": vol_lots,
            "lastPriceDate": today_date_str
        }
        if len(prices) >= 10:
            out["ma10"] = round(sum(prices[-10:]) / 10.0, 2)
        if len(prices) >= 20:
            ma20 = sum(prices[-20:]) / 20.0
            out["ma20"] = round(ma20, 2)
            var20 = sum((x - ma20) ** 2 for x in prices[-20:]) / 20.0
            out["bbLower20"] = round(ma20 - 2.0 * math.sqrt(var20), 2)
            prev20 = prices[-21:-1] if len(prices) >= 21 else prices[-20:]
            if prev20:
                out["high20d"] = round(max(prev20), 2)
            if len(vols) >= 21:
                avg_v20 = sum(vols[-21:-1]) / 20.0
                if avg_v20 > 0:
                    out["volRatio20d"] = round(vols[-1] / avg_v20, 2)
        if len(prices) >= 15:
            gains = sum(max(0.0, prices[i] - prices[i - 1]) for i in range(len(prices) - 14, len(prices)))
            losses = sum(max(0.0, prices[i - 1] - prices[i]) for i in range(len(prices) - 14, len(prices)))
            avg_g, avg_l = gains / 14.0, losses / 14.0
            out["rsi14"] = 100.0 if (avg_l == 0 and avg_g > 0) else (50.0 if avg_l == 0 else round(100.0 - 100.0 / (1.0 + avg_g / avg_l), 1))
        if len(prices) >= 60:
            ma60 = sum(prices[-60:]) / 60.0
            out["ma60"] = round(ma60, 2)
            if ma60 > 0:
                out["bias60dPct"] = round(((prices[-1] - ma60) / ma60) * 100.0, 2)
        return out

    # 1. Refresh all TWSE + TPEx prices & valuation via free official OpenAPIs
    for r in fetch_json("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"):
        code = str(r.get("Code", "")).strip()
        price = to_float(r.get("ClosingPrice"), 0)
        if not re.match(r"^\d{4}$", code) or not price or price <= 0:
            continue
        vol_shares = to_float(r.get("TradeVolume"), 0) or 0
        vol_lots = int(round(vol_shares / 1000.0))
        prev = prev_map.get(code, {})
        stocks_map[code] = {
            **prev,
            **append_daily_pv(prev, price, vol_lots),
            "code": code,
            "name": str(r.get("Name", "")).strip(),
            "market": "TWSE",
            "industry": prev.get("industry") or "上市",
            "price": round(price, 2)
        }

    try:
        for r in fetch_json("https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL"):
            code = str(r.get("Code", "")).strip()
            if code in stocks_map:
                stocks_map[code]["pe"] = to_float(r.get("PEratio"))
                stocks_map[code]["pb"] = to_float(r.get("PBratio"))
                stocks_map[code]["yield"] = to_float(r.get("DividendYield"))
    except Exception:
        pass

    try:
        for r in fetch_json("https://openapi.twse.com.tw/v1/opendata/t187ap05_L"):
            code = str(r.get("公司代號", "")).strip()
            if code in stocks_map and r.get("產業別"):
                stocks_map[code]["industry"] = str(r.get("產業別")).strip()
    except Exception:
        pass

    try:
        for r in fetch_json("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes"):
            code = str(r.get("SecuritiesCompanyCode", "")).strip()
            price = to_float(r.get("Close"), 0)
            if not re.match(r"^\d{4}$", code) or not price or price <= 0:
                continue
            vol_shares = to_float(r.get("TradingShares"), 0) or 0
            vol_lots = int(round(vol_shares / 1000.0))
            prev = prev_map.get(code, {})
            stocks_map[code] = {
                **prev,
                **append_daily_pv(prev, price, vol_lots),
                "code": code,
                "name": str(r.get("CompanyName", "")).strip(),
                "market": "TPEx",
                "industry": prev.get("industry") or "上櫃",
                "price": round(price, 2)
            }
    except Exception:
        pass

    try:
        for r in fetch_json("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis"):
            code = str(r.get("SecuritiesCompanyCode", "")).strip()
            if code in stocks_map:
                stocks_map[code]["pe"] = to_float(r.get("PriceEarningRatio"))
                stocks_map[code]["pb"] = to_float(r.get("PriceBookRatio"))
                stocks_map[code]["yield"] = to_float(r.get("YieldRatio"))
    except Exception:
        pass

    try:
        for r in fetch_json("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O"):
            code = str(r.get("公司代號", "")).strip()
            if code in stocks_map and r.get("產業別"):
                stocks_map[code]["industry"] = str(r.get("產業別")).strip()
    except Exception:
        pass

    # 1b. Fetch paid-in capital (實收資本額) to compute Market Cap (億元) for large-cap-first sorting
    for cap_url in (
        "https://openapi.twse.com.tw/v1/opendata/t187ap03_L",
        "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O"
    ):
        try:
            for r in fetch_json(cap_url):
                code = str(r.get("公司代號", "")).strip()
                if code not in stocks_map:
                    continue
                cap = to_float(r.get("實收資本額"), 0) or 0
                price = stocks_map[code].get("price", 0) or 0
                if cap > 0 and price > 0:
                    # 股數 = 實收資本額 / 10 (面額10元)；市值(億) = 股數 * 股價 / 1e8
                    stocks_map[code]["marketCap"] = round((cap / 10.0) * price / 1e8, 2)
        except Exception:
            pass

    # 2. Incremental FinMind 8-quarter financial + 3Y eventBacktest backfill (largest market cap first)
    today_str = datetime.now().strftime("%Y-%m-%d")
    start_q = (datetime.now() - timedelta(days=365 * 3)).strftime("%Y-%m-%d")
    start_m = (datetime.now() - timedelta(days=365 * 2 + 90)).strftime("%Y-%m-01")
    start_p_3y = (datetime.now() - timedelta(days=365 * 3 + 30)).strftime("%Y-%m-%d")
    start_inst = (datetime.now() - timedelta(days=20)).strftime("%Y-%m-%d")

    candidates = sorted(
        stocks_map.values(),
        key=lambda s: (s.get("finSyncedAt") or "", -(s.get("marketCap") or 0), s["code"])
    )[:args.batch_size]

    synced_now = 0
    for s in candidates:
        code = s["code"]
        try:
            m_revs, q_list = fetch_stock_full_financials(code, start_q, start_m)
            if m_revs:
                s["monthlyRevenues"] = m_revs
            if q_list:
                s["quarters"] = q_list
            # Fetch 3Y daily prices in memory when needed for recentPrices, eventBacktest, or Dual-Engine long MAs
            if len(s.get("recentPrices") or []) < 60 or not s.get("eventBacktest") or s.get("ma200") is None:
                p_rows = fetch_finmind("TaiwanStockPrice", code, start_p_3y)
                if p_rows:
                    p_rows_sorted = sorted(p_rows, key=lambda r: str(r.get("date") or ""))
                    if q_list or s.get("quarters"):
                        eb = build_tw_event_backtest(q_list or s.get("quarters") or [], p_rows_sorted)
                        if eb:
                            s["eventBacktest"] = eb
                    de_tech = compute_tw_dual_engine_technicals(
                        p_rows_sorted,
                        q_list or s.get("quarters") or [],
                        current_pe=s.get("pe")
                    )
                    if de_tech:
                        s.update(de_tech)
                    recent_rows = p_rows_sorted[-65:]
                    rp = [round(float(r.get("close") or 0), 2) for r in recent_rows if float(r.get("close") or 0) > 0]
                    rv = [int(round(float(r.get("Trading_Volume") or 0) / 1000.0)) for r in recent_rows if float(r.get("close") or 0) > 0]
                    if rp:
                        s["recentPrices"] = rp
                        s["recentVolumes"] = rv
                        s["volumeLots"] = rv[-1] if rv else s.get("volumeLots", 0)
                        s["lastPriceDate"] = str(recent_rows[-1].get("date") or today_str)
                        if len(rp) >= 10:
                            s["ma10"] = round(sum(rp[-10:]) / 10.0, 2)
                        if len(rp) >= 20:
                            s["ma20"] = round(sum(rp[-20:]) / 20.0, 2)
                        if len(rp) >= 60:
                            s["ma60"] = round(sum(rp[-60:]) / 60.0, 2)
            # Fetch recent 5 trading days institutional net buy/sell (lots)
            try:
                inst_rows = fetch_finmind("TaiwanStockInstitutionalInvestorsBuySell", code, start_inst)
                if inst_rows:
                    by_date = {}
                    for r in inst_rows:
                        dt = str(r.get("date") or "")
                        nm = str(r.get("name") or "")
                        net_lots = (float(r.get("buy") or 0) - float(r.get("sell") or 0)) / 1000.0
                        if not dt:
                            continue
                        b = by_date.setdefault(dt, {"trust": 0.0, "foreign": 0.0})
                        if nm == "Investment_Trust":
                            b["trust"] += net_lots
                        elif nm in ("Foreign_Investor", "Foreign_Dealer_Self"):
                            b["foreign"] += net_lots
                    recent_dates = sorted(by_date.keys())[-5:]
                    s["trustNet5d"] = int(round(sum(by_date[d]["trust"] for d in recent_dates)))
                    s["foreignNet5d"] = int(round(sum(by_date[d]["foreign"] for d in recent_dates)))
            except Exception:
                pass
            s["finSyncedAt"] = today_str
            synced_now += 1
            if synced_now % 20 == 0:
                log_fn(f"[FinMind] Progress: {synced_now}/{len(candidates)} stocks synced...")
            time.sleep(0.15)
        except RateLimitError as rl:
            log_fn(f"[FinMind] Rate limit reached after {synced_now} stocks: {rl}. Saving progress safely.")
            break
        except Exception as exc:
            log_fn(f"[Warn] Failed {code}: {exc}")

    final_list = [stocks_map[k] for k in sorted(stocks_map.keys())]
    fin_synced_total = sum(1 for s in final_list if s.get("finSyncedAt"))
    eb_total = sum(1 for s in final_list if s.get("eventBacktest"))
    out_payload = {
        "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "count": len(final_list),
        "finSyncedCount": fin_synced_total,
        "eventBacktestCount": eb_total,
        "stocks": final_list
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
    tmp_path.write_text(json.dumps(out_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp_path, out_path)
    summary = {
        "status": "ok",
        "outputPath": str(out_path),
        "count": len(final_list),
        "finSyncedCount": fin_synced_total,
        "eventBacktestCount": eb_total,
        "syncedNow": synced_now
    }
    if args.json:
        print(json.dumps(summary, ensure_ascii=False))
    else:
        print(f"Done! {len(final_list)} stocks total, {fin_synced_total} with full 8Q financials (+{synced_now} today), {eb_total} with eventBacktest.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
