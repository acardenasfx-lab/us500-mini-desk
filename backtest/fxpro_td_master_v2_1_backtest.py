#!/usr/bin/env python3
"""
Backtest 1:1 de TD Master v2.1 (S1 + S3) sobre velas M15 reales de FxPro MT5 (#USSPX500).
Archivos: USSPX500_M15_2026_parte1.csv + USSPX500_M15_2026_parte2.csv (2026-01-02 -> 2026-12-24).
Conversión exacta de horario servidor FxPro (Europe/Athens, EET/EEST) -> America/New_York.
Ejecución realista: process_orders_on_close=False (entradas market al open de la vela siguiente,
Buy/Sell Stop intravela en la vela siguiente, evaluación SL/TP intravela conservadora SL antes que TP).
"""

import csv
import datetime
import json
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

FXPRO_TZ = ZoneInfo("Europe/Athens")
NY_TZ = ZoneInfo("America/New_York")

FILES = [
    "/home/antigravity/upload/64968dad-dc94-426a-b0d6-469db031f469/USSPX500_M15_2026_parte1.csv",
    "/home/antigravity/upload/64968dad-dc94-426a-b0d6-469db031f469/USSPX500_M15_2026_parte2.csv",
]


@dataclass
class Bar:
    idx: int
    dt_fx: datetime.datetime
    dt_ny: datetime.datetime
    dt_ny_close: datetime.datetime
    open: float
    high: float
    low: float
    close: float
    tickvol: int
    spread_pts: float  # <SPREAD> / 100.0


@dataclass
class Trade:
    setup_num: int
    setup: str
    direction: str  # LONG / SHORT
    entry_dt_ny: datetime.datetime
    exit_dt_ny: datetime.datetime
    entry_px: float
    exit_px: float
    init_sl: float
    final_sl: float
    sl_pts: float
    lots: float
    pnl_pts_gross: float
    cost_pts: float
    pnl_pts_net: float
    pnl_usd: float
    r_mult: float
    trail_moves: int
    close_reason: str


def load_bars() -> List[Bar]:
    raw = []
    seen = set()
    for path in FILES:
        with open(path, encoding="utf-8-sig") as f:
            for row in csv.DictReader(f, delimiter="\t"):
                key = row["<DATE>"] + " " + row["<TIME>"]
                if key in seen:
                    continue
                seen.add(key)
                dt_naive = datetime.datetime.strptime(key, "%Y.%m.%d %H:%M:%S")
                dt_fx = dt_naive.replace(tzinfo=FXPRO_TZ)
                dt_ny = dt_fx.astimezone(NY_TZ)
                dt_ny_close = dt_ny + datetime.timedelta(minutes=15)
                raw.append(
                    (
                        dt_fx,
                        dt_ny,
                        dt_ny_close,
                        float(row["<OPEN>"]),
                        float(row["<HIGH>"]),
                        float(row["<LOW>"]),
                        float(row["<CLOSE>"]),
                        int(row["<TICKVOL>"]),
                        int(row["<SPREAD>"]) / 100.0,
                    )
                )
    raw.sort(key=lambda x: x[0])
    return [Bar(i, *r) for i, r in enumerate(raw)]


def compute_indicators(bars: List[Bar], sma_len=40, rsi_len=14, frac_l=2, frac_r=2):
    n = len(bars)
    closes = [b.close for b in bars]
    highs = [b.high for b in bars]
    lows = [b.low for b in bars]

    sma: List[Optional[float]] = [None] * n
    run_sum = 0.0
    for i in range(n):
        run_sum += closes[i]
        if i >= sma_len:
            run_sum -= closes[i - sma_len]
        if i >= sma_len - 1:
            sma[i] = run_sum / sma_len

    # Wilder RSI (exacto a ta.rsi en Pine)
    rsi: List[Optional[float]] = [None] * n
    avg_gain = 0.0
    avg_loss = 0.0
    for i in range(1, n):
        ch = closes[i] - closes[i - 1]
        g = ch if ch > 0 else 0.0
        l = -ch if ch < 0 else 0.0
        if i <= rsi_len:
            avg_gain += g
            avg_loss += l
            if i == rsi_len:
                avg_gain /= rsi_len
                avg_loss /= rsi_len
                rs = avg_gain / avg_loss if avg_loss > 0 else 1e9
                rsi[i] = 100.0 - (100.0 / (1.0 + rs)) if avg_loss > 0 else 100.0
        else:
            avg_gain = (avg_gain * (rsi_len - 1) + g) / rsi_len
            avg_loss = (avg_loss * (rsi_len - 1) + l) / rsi_len
            rs = avg_gain / avg_loss if avg_loss > 0 else 1e9
            rsi[i] = 100.0 - (100.0 / (1.0 + rs)) if avg_loss > 0 else 100.0

    # Pivots (exacto a ta.pivotlow / ta.pivothigh con confirmacion en idx = pivot + frac_r)
    piv_low: List[Optional[float]] = [None] * n
    piv_high: List[Optional[float]] = [None] * n
    for i in range(frac_l + frac_r, n):
        p = i - frac_r
        lv = lows[p]
        hv = highs[p]
        is_pl = True
        is_ph = True
        for k in range(p - frac_l, p + frac_r + 1):
            if k == p:
                continue
            if lows[k] < lv or (k > p and lows[k] <= lv):
                is_pl = False
            if highs[k] > hv or (k > p and highs[k] >= hv):
                is_ph = False
        if is_pl:
            piv_low[i] = lv
        if is_ph:
            piv_high[i] = hv

    return sma, rsi, piv_low, piv_high


def in_session_ny(dt_ny: datetime.datetime, start_hm: Tuple[int, int], end_hm: Tuple[int, int]) -> bool:
    hm = (dt_ny.hour, dt_ny.minute)
    if start_hm < end_hm:
        return start_hm <= hm < end_hm
    return hm >= start_hm or hm < end_hm


def run_backtest(
    bars: List[Bar],
    sma,
    rsi,
    piv_low,
    piv_high,
    *,
    enable_s1=True,
    enable_s2=False,
    enable_s3=True,
    use_real_spread=True,
    commission_per_side=0.25,
    extra_slippage_pts=0.25,
    initial_capital=10000.0,
    sizing_mode="FIXED",  # FIXED or RISK_PCT
    fixed_lots=1.0,
    risk_pct=1.0,
    min_sl_pts=8.0,
    max_sl_pts=50.0,
    min_rr_preny=0.0,
    s3_min_rr=1.0,
    s3_trail_only_be=True,
    trail_only_be_s12=False,
    frac_r=2,
) -> Dict:
    n = len(bars)
    equity = initial_capital
    peak_equity = initial_capital
    max_dd_usd = 0.0
    max_dd_pct = 0.0

    # Estado persistente (1:1 con Pine v6 TD Master v2.1)
    pre_ny_high = None
    pre_ny_low = None
    last_bull_low = None
    last_bull_broken = True
    last_bear_high = None
    last_bear_broken = True

    pre_base_dir = 0
    pre_base_sl = None
    pre_break_dir = 0
    pre_break_sl = None
    pre_s3_dir = 0
    pre_s3_sl = None
    pre_s3_kind = ""

    pend_long = False
    pend_long_sl = None
    pend_short = False
    pend_short_sl = None

    below_bull_cnt = 0
    prev_below_low = None
    prev_below_rsi = None
    min_below_low = None
    min_below_rsi = None
    has_bull_div_below = False

    above_bear_cnt = 0
    prev_above_high = None
    prev_above_rsi = None
    max_above_high = None
    max_above_rsi = None
    has_bear_div_above = False

    # Ordenes pendientes para la siguiente vela (process_orders_on_close=False)
    pend_mkt = None  # dict(dir, num, setup, sl, tp, risk_pts)
    pend_bs = None   # dict(level, num, setup, sl, tp, risk_pts)
    pend_ss = None   # dict(level, num, setup, sl, tp, risk_pts)
    pend_close_mkt = None  # reason string (para ejecutar al open de la siguiente vela)

    # Posición activa
    pos = None  # dict
    trades: List[Trade] = []

    def calc_lots(sl_pts: float) -> float:
        if sizing_mode == "FIXED":
            return fixed_lots
        risk_usd = max(50.0, equity) * (risk_pct / 100.0)
        return max(0.01, round(risk_usd / max(sl_pts, 0.5), 2))

    def close_position(exit_px: float, reason: str, bar: Bar):
        nonlocal pos, equity, peak_equity, max_dd_usd, max_dd_pct
        is_long = pos["dir"] == 1
        gross_pts = (exit_px - pos["entry_px"]) if is_long else (pos["entry_px"] - exit_px)
        cost_pts = (bar.spread_pts if use_real_spread else 0.0) + (0.0 if use_real_spread else commission_per_side * 2.0) + extra_slippage_pts
        net_pts = gross_pts - cost_pts
        pnl_usd = net_pts * pos["lots"]
        r_mult = net_pts / pos["risk_pts"] if pos["risk_pts"] > 0 else 0.0
        equity += pnl_usd
        if equity > peak_equity:
            peak_equity = equity
        dd_usd = peak_equity - equity
        dd_pct = (dd_usd / peak_equity) * 100.0 if peak_equity > 0 else 0.0
        if dd_usd > max_dd_usd:
            max_dd_usd = dd_usd
        if dd_pct > max_dd_pct:
            max_dd_pct = dd_pct

        trades.append(
            Trade(
                setup_num=pos["num"],
                setup=pos["setup"],
                direction="LONG" if is_long else "SHORT",
                entry_dt_ny=pos["entry_dt_ny"],
                exit_dt_ny=bar.dt_ny,
                entry_px=pos["entry_px"],
                exit_px=exit_px,
                init_sl=pos["init_sl"],
                final_sl=pos["cur_sl"],
                sl_pts=pos["risk_pts"],
                lots=pos["lots"],
                pnl_pts_gross=gross_pts,
                cost_pts=cost_pts,
                pnl_pts_net=net_pts,
                pnl_usd=pnl_usd,
                r_mult=r_mult,
                trail_moves=pos["trail_moves"],
                close_reason=reason,
            )
        )
        pos = None

    was_in_ny = False
    was_in_pre = False

    for i, b in enumerate(bars):
        sma_v = sma[i]
        sma_prev = sma[i - 1] if i > 0 else None
        sma_up = sma_v is not None and sma_prev is not None and sma_v > sma_prev
        sma_dn = sma_v is not None and sma_prev is not None and sma_v < sma_prev

        in_ny = in_session_ny(b.dt_ny, (9, 30), (16, 0))
        in_entry = in_session_ny(b.dt_ny, (9, 30), (12, 30))
        in_pre = in_session_ny(b.dt_ny, (16, 0), (9, 30))

        ny_end_next = (not in_ny) and was_in_ny
        pre_start = in_pre and (not was_in_pre)
        c_hr, c_mn = b.dt_ny_close.hour, b.dt_ny_close.minute
        is_last_ny_bar = in_ny and (c_hr > 16 or (c_hr == 16 and c_mn == 0))
        is_pre_close_bar = in_pre and (c_hr == 9 and c_mn == 30)

        # ── A) EJECUCIÓN DE ÓRDENES PENDIENTES EN LA VELA ACTUAL (process_orders_on_close=False) ──
        if pend_close_mkt is not None and pos is not None:
            close_position(b.open, pend_close_mkt, b)
            pend_close_mkt = None

        if pos is None and pend_mkt is not None:
            fill_px = b.open
            sl_pts_eff = abs(fill_px - pend_mkt["sl"])
            # Protección por si un gap en open supera el SL inmediatamente
            if (pend_mkt["dir"] == 1 and fill_px <= pend_mkt["sl"]) or (pend_mkt["dir"] == -1 and fill_px >= pend_mkt["sl"]):
                pass
            else:
                lots = calc_lots(pend_mkt["risk_pts"])
                pos = {
                    "dir": pend_mkt["dir"],
                    "num": pend_mkt["num"],
                    "setup": pend_mkt["setup"],
                    "entry_dt_ny": b.dt_ny,
                    "entry_bar": i,
                    "entry_px": fill_px,
                    "init_sl": pend_mkt["sl"],
                    "cur_sl": pend_mkt["sl"],
                    "tp": pend_mkt["tp"],
                    "risk_pts": max(sl_pts_eff, 0.5),
                    "lots": lots,
                    "trail_moves": 0,
                    "opp_cnt": 0,
                    "prev_opp_px": None,
                    "prev_opp_rsi": None,
                    "peak_opp_px": None,
                    "peak_opp_rsi": None,
                }
            pend_mkt = None

        if pos is None and in_ny and in_entry and not is_last_ny_bar:
            if pend_bs is not None and b.high >= pend_bs["level"]:
                fill_px = max(b.open, pend_bs["level"])
                lots = calc_lots(pend_bs["risk_pts"])
                pos = {
                    "dir": 1,
                    "num": pend_bs["num"],
                    "setup": pend_bs["setup"],
                    "entry_dt_ny": b.dt_ny,
                    "entry_bar": i,
                    "entry_px": fill_px,
                    "init_sl": pend_bs["sl"],
                    "cur_sl": pend_bs["sl"],
                    "tp": pend_bs["tp"],
                    "risk_pts": max(fill_px - pend_bs["sl"], 0.5),
                    "lots": lots,
                    "trail_moves": 0,
                    "opp_cnt": 0,
                    "prev_opp_px": None,
                    "prev_opp_rsi": None,
                    "peak_opp_px": None,
                    "peak_opp_rsi": None,
                }
            elif pend_ss is not None and b.low <= pend_ss["level"]:
                fill_px = min(b.open, pend_ss["level"])
                lots = calc_lots(pend_ss["risk_pts"])
                pos = {
                    "dir": -1,
                    "num": pend_ss["num"],
                    "setup": pend_ss["setup"],
                    "entry_dt_ny": b.dt_ny,
                    "entry_bar": i,
                    "entry_px": fill_px,
                    "init_sl": pend_ss["sl"],
                    "cur_sl": pend_ss["sl"],
                    "tp": pend_ss["tp"],
                    "risk_pts": max(pend_ss["sl"] - fill_px, 0.5),
                    "lots": lots,
                    "trail_moves": 0,
                    "opp_cnt": 0,
                    "prev_opp_px": None,
                    "prev_opp_rsi": None,
                    "peak_opp_px": None,
                    "peak_opp_rsi": None,
                }
        pend_bs = None
        pend_ss = None

        # ── B) EVALUACIÓN INTRAVELA DE SL / TP (conservadora: SL tiene prioridad si ambos tocan) ──
        if pos is not None:
            eff_tp = pos["tp"]
            if pos["num"] == 3 and sma_v is not None:
                eff_tp = sma_v if eff_tp is None else (min(eff_tp, sma_v) if pos["dir"] == 1 else max(eff_tp, sma_v))
            if pos["dir"] == 1:
                hit_sl = b.low <= pos["cur_sl"]
                hit_tp = (eff_tp is not None) and (b.high >= eff_tp)
                if hit_sl:
                    ex_px = min(b.open, pos["cur_sl"])
                    close_position(ex_px, "TRAILING_STOP" if pos["trail_moves"] > 0 else "STOP_LOSS", b)
                elif hit_tp:
                    ex_px = max(b.open, eff_tp)
                    close_position(ex_px, "TAKE_PROFIT", b)
            else:
                hit_sl = b.high >= pos["cur_sl"]
                hit_tp = (eff_tp is not None) and (b.low <= eff_tp)
                if hit_sl:
                    ex_px = max(b.open, pos["cur_sl"])
                    close_position(ex_px, "TRAILING_STOP" if pos["trail_moves"] > 0 else "STOP_LOSS", b)
                elif hit_tp:
                    ex_px = min(b.open, eff_tp)
                    close_position(ex_px, "TAKE_PROFIT", b)

        # ── C) LÓGICA AL CIERRE DE LA VELA 15M (1:1 con Pine v6) ──
        pl = piv_low[i]
        ph = piv_high[i]
        is_bull_f = pl is not None
        is_bear_f = ph is not None
        f_rsi = rsi[i - frac_r] if i >= frac_r else None

        if pre_start or ny_end_next:
            pre_ny_high = b.high
            pre_ny_low = b.low
            pre_base_dir = 0
            pre_base_sl = None
            pre_break_dir = 0
            pre_break_sl = None
            pre_s3_dir = 0
            pre_s3_sl = None
            pre_s3_kind = ""
            below_bull_cnt = 0
            prev_below_low = None
            prev_below_rsi = None
            min_below_low = None
            min_below_rsi = None
            has_bull_div_below = False
            above_bear_cnt = 0
            prev_above_high = None
            prev_above_rsi = None
            max_above_high = None
            max_above_rsi = None
            has_bear_div_above = False
        elif in_pre:
            pre_ny_high = b.high if pre_ny_high is None else max(pre_ny_high, b.high)
            pre_ny_low = b.low if pre_ny_low is None else min(pre_ny_low, b.low)

        if in_pre:
            if pre_break_dir == 1 and b.low <= pre_break_sl:
                pre_break_dir = 0
                pre_break_sl = None
            elif pre_break_dir == -1 and b.high >= pre_break_sl:
                pre_break_dir = 0
                pre_break_sl = None
            if pre_s3_dir == 1 and b.low <= pre_s3_sl:
                pre_s3_dir = 0
                pre_s3_sl = None
                pre_s3_kind = ""
            elif pre_s3_dir == -1 and b.high >= pre_s3_sl:
                pre_s3_dir = 0
                pre_s3_sl = None
                pre_s3_kind = ""

            if (not last_bear_broken) and (last_bear_high is not None) and b.high > last_bear_high:
                last_bear_broken = True
                if last_bull_low is not None:
                    pre_break_dir = 1
                    pre_break_sl = last_bull_low
                    if has_bull_div_below:
                        pre_s3_dir = 1
                        pre_s3_sl = last_bull_low
                        pre_s3_kind = "VIOLATION"
            if (not last_bull_broken) and (last_bull_low is not None) and b.low < last_bull_low:
                last_bull_broken = True
                if last_bear_high is not None:
                    pre_break_dir = -1
                    pre_break_sl = last_bear_high
                    if has_bear_div_above:
                        pre_s3_dir = -1
                        pre_s3_sl = last_bear_high
                        pre_s3_kind = "VIOLATION"

            if pre_base_dir == 1 and b.low <= pre_base_sl:
                pre_base_dir = 0
                pre_base_sl = None
            elif pre_base_dir == -1 and b.high >= pre_base_sl:
                pre_base_dir = 0
                pre_base_sl = None
            if is_bull_f and not is_bear_f:
                pre_base_dir = 1
                pre_base_sl = pl
            elif is_bear_f and not is_bull_f:
                pre_base_dir = -1
                pre_base_sl = ph
            elif is_bull_f and is_bear_f and sma_v is not None:
                if b.close >= sma_v:
                    pre_base_dir = 1
                    pre_base_sl = pl
                else:
                    pre_base_dir = -1
                    pre_base_sl = ph
        else:
            if (not last_bear_broken) and (last_bear_high is not None) and b.high > last_bear_high:
                last_bear_broken = True
            if (not last_bull_broken) and (last_bull_low is not None) and b.low < last_bull_low:
                last_bull_broken = True

        if not in_entry and not is_pre_close_bar:
            pend_long = False
            pend_long_sl = None
            pend_short = False
            pend_short_sl = None

        # ── D) GESTIÓN DE POSICIÓN ABIERTA AL CIERRE (Trailing + Div RSI + Cierre NY 16:00) ──
        if pos is not None:
            if pos["dir"] == 1:
                if is_bull_f and (i - frac_r) > pos["entry_bar"]:
                    be_ok = (not s3_trail_only_be or pl >= pos["entry_px"]) if pos["num"] == 3 else (not trail_only_be_s12 or pl >= pos["entry_px"])
                    if pl > pos["cur_sl"] and pl < b.close and be_ok:
                        pos["cur_sl"] = pl
                        pos["trail_moves"] += 1
                if pos["num"] != 3 and is_bear_f and (i - frac_r) >= pos["entry_bar"] and f_rsi is not None:
                    pos["opp_cnt"] += 1
                    d1 = pos["opp_cnt"] >= 2 and pos["prev_opp_px"] is not None and ph >= pos["prev_opp_px"] and f_rsi < pos["prev_opp_rsi"]
                    d2 = pos["opp_cnt"] >= 2 and pos["peak_opp_px"] is not None and ph >= pos["peak_opp_px"] and f_rsi < pos["peak_opp_rsi"]
                    if d1 or d2:
                        pend_close_mkt = "EXIT_DIV_RSI"
                    pos["prev_opp_px"] = ph
                    pos["prev_opp_rsi"] = f_rsi
                    if pos["peak_opp_px"] is None or ph >= pos["peak_opp_px"]:
                        pos["peak_opp_px"] = ph
                        pos["peak_opp_rsi"] = f_rsi
            else:
                if is_bear_f and (i - frac_r) > pos["entry_bar"]:
                    be_ok = (not s3_trail_only_be or ph <= pos["entry_px"]) if pos["num"] == 3 else (not trail_only_be_s12 or ph <= pos["entry_px"])
                    if ph < pos["cur_sl"] and ph > b.close and be_ok:
                        pos["cur_sl"] = ph
                        pos["trail_moves"] += 1
                if pos["num"] != 3 and is_bull_f and (i - frac_r) >= pos["entry_bar"] and f_rsi is not None:
                    pos["opp_cnt"] += 1
                    d1 = pos["opp_cnt"] >= 2 and pos["prev_opp_px"] is not None and pl <= pos["prev_opp_px"] and f_rsi > pos["prev_opp_rsi"]
                    d2 = pos["opp_cnt"] >= 2 and pos["peak_opp_px"] is not None and pl <= pos["peak_opp_px"] and f_rsi > pos["peak_opp_rsi"]
                    if d1 or d2:
                        pend_close_mkt = "EXIT_DIV_RSI"
                    pos["prev_opp_px"] = pl
                    pos["prev_opp_rsi"] = f_rsi
                    if pos["peak_opp_px"] is None or pl <= pos["peak_opp_px"]:
                        pos["peak_opp_px"] = pl
                        pos["peak_opp_rsi"] = f_rsi

            if (is_last_ny_bar or ny_end_next) and pend_close_mkt is None:
                pend_close_mkt = "EXIT_CIERRE_NY"

        # ── E) ACTUALIZAR CONTEO S3 Y ÚLTIMOS FRACTALES ──
        if sma_v is not None:
            if b.close >= sma_v:
                below_bull_cnt = 0
                prev_below_low = None
                prev_below_rsi = None
                min_below_low = None
                min_below_rsi = None
                has_bull_div_below = False
                if in_pre and pre_s3_dir == 1:
                    pre_s3_dir = 0
                    pre_s3_sl = None
                    pre_s3_kind = ""
            if b.close <= sma_v:
                above_bear_cnt = 0
                prev_above_high = None
                prev_above_rsi = None
                max_above_high = None
                max_above_rsi = None
                has_bear_div_above = False
                if in_pre and pre_s3_dir == -1:
                    pre_s3_dir = 0
                    pre_s3_sl = None
                    pre_s3_kind = ""

            if b.close < sma_v and is_bull_f and f_rsi is not None:
                below_bull_cnt += 1
                d1 = below_bull_cnt >= 2 and prev_below_low is not None and pl <= prev_below_low and f_rsi > prev_below_rsi
                d2 = below_bull_cnt >= 2 and min_below_low is not None and pl <= min_below_low and f_rsi > min_below_rsi
                if d1 or d2:
                    has_bull_div_below = True
                prev_below_low = pl
                prev_below_rsi = f_rsi
                if min_below_low is None or pl <= min_below_low:
                    min_below_low = pl
                    min_below_rsi = f_rsi
                if in_pre and below_bull_cnt >= 2 and has_bull_div_below:
                    pre_s3_dir = 1
                    pre_s3_sl = pl
                    pre_s3_kind = "DBL_FRAC"

            if b.close > sma_v and is_bear_f and f_rsi is not None:
                above_bear_cnt += 1
                d1 = above_bear_cnt >= 2 and prev_above_high is not None and ph >= prev_above_high and f_rsi < prev_above_rsi
                d2 = above_bear_cnt >= 2 and max_above_high is not None and ph >= max_above_high and f_rsi < max_above_rsi
                if d1 or d2:
                    has_bear_div_above = True
                prev_above_high = ph
                prev_above_rsi = f_rsi
                if max_above_high is None or ph >= max_above_high:
                    max_above_high = ph
                    max_above_rsi = f_rsi
                if in_pre and above_bear_cnt >= 2 and has_bear_div_above:
                    pre_s3_dir = -1
                    pre_s3_sl = ph
                    pre_s3_kind = "DBL_FRAC"

        if is_bull_f:
            last_bull_low = pl
            last_bull_broken = False
        if is_bear_f:
            last_bear_high = ph
            last_bear_broken = False

        # ── F) APERTURA NY (09:30 ET) ──
        if pos is None and pend_mkt is None and is_pre_close_bar and sma_v is not None:
            if enable_s2 and pre_break_dir != 0:
                d = pre_break_dir
                ok_d = (b.close > sma_v) if d == 1 else (b.close < sma_v)
                if ok_d:
                    sl_pts = abs(b.close - pre_break_sl)
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        has_lvl = (pre_ny_high is not None and pre_ny_high > b.close) if d == 1 else (pre_ny_low is not None and pre_ny_low < b.close)
                        tp_lvl = pre_ny_high if d == 1 else pre_ny_low
                        pend_mkt = {"dir": d, "num": 2, "setup": "S2_NY_OPEN_TP" if has_lvl else "S2_NY_OPEN_TRAIL", "sl": pre_break_sl, "tp": tp_lvl if has_lvl else None, "risk_pts": sl_pts}

            if pend_mkt is None and enable_s1 and pre_base_dir != 0:
                d = pre_base_dir
                ok_d = (b.close > sma_v and sma_up) if d == 1 else (b.close < sma_v and sma_dn)
                if ok_d:
                    sl_pts = abs(b.close - pre_base_sl)
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        has_lvl = (pre_ny_high is not None and pre_ny_high > b.close) if d == 1 else (pre_ny_low is not None and pre_ny_low < b.close)
                        tp_lvl = pre_ny_high if d == 1 else pre_ny_low
                        rr = abs(tp_lvl - b.close) / sl_pts if has_lvl else 999.0
                        if has_lvl and rr < min_rr_preny:
                            if d == 1:
                                pend_long, pend_long_sl = True, pre_base_sl
                            else:
                                pend_short, pend_short_sl = True, pre_base_sl
                        else:
                            pend_mkt = {"dir": d, "num": 1, "setup": "S1_NY_OPEN_TP" if has_lvl else "S1_NY_OPEN_TRAIL", "sl": pre_base_sl, "tp": tp_lvl if has_lvl else None, "risk_pts": sl_pts}

            if pend_mkt is None and enable_s3 and pre_s3_dir != 0:
                d = pre_s3_dir
                ok_d = (b.close < sma_v) if d == 1 else (b.close > sma_v)
                if ok_d:
                    sl_pts = abs(b.close - pre_s3_sl)
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        if abs(sma_v - b.close) / sl_pts >= s3_min_rr:
                            pend_mkt = {"dir": d, "num": 3, "setup": "S3_NY_OPEN_" + pre_s3_kind, "sl": pre_s3_sl, "tp": None, "risk_pts": sl_pts}

            pre_base_dir = 0
            pre_base_sl = None
            pre_break_dir = 0
            pre_break_sl = None
            pre_s3_dir = 0
            pre_s3_sl = None
            pre_s3_kind = ""

        # ── G) ENTRADAS DURANTE VENTANA NY 09:30–12:30 ET ──
        if pos is None and pend_mkt is None and in_ny and in_entry and not is_last_ny_bar and sma_v is not None:
            if pend_long and b.low <= pend_long_sl:
                pend_long, pend_long_sl = False, None
            if pend_short and b.high >= pend_short_sl:
                pend_short, pend_short_sl = False, None

            if enable_s1 and pend_long and pre_ny_high is not None and b.close > pre_ny_high and b.close > sma_v and sma_up:
                sl_pts = b.close - pend_long_sl
                if min_sl_pts <= sl_pts <= max_sl_pts:
                    pend_mkt = {"dir": 1, "num": 1, "setup": "S1_BREAKOUT_PRE_NY", "sl": pend_long_sl, "tp": None, "risk_pts": sl_pts}
                pend_long, pend_long_sl = False, None

            if pend_mkt is None and enable_s1 and pend_short and pre_ny_low is not None and b.close < pre_ny_low and b.close < sma_v and sma_dn:
                sl_pts = pend_short_sl - b.close
                if min_sl_pts <= sl_pts <= max_sl_pts:
                    pend_mkt = {"dir": -1, "num": 1, "setup": "S1_BREAKOUT_PRE_NY", "sl": pend_short_sl, "tp": None, "risk_pts": sl_pts}
                pend_short, pend_short_sl = False, None

            # S1 Base 5ta vela
            if pend_mkt is None and enable_s1:
                b_l = is_bull_f and b.close > sma_v and sma_up
                b_s = is_bear_f and b.close < sma_v and sma_dn
                d = 1 if b_l else (-1 if b_s else 0)
                if d != 0:
                    cand_sl = pl if d == 1 else ph
                    sl_pts = abs(b.close - cand_sl)
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        has_lvl = (pre_ny_high is not None and pre_ny_high > b.close) if d == 1 else (pre_ny_low is not None and pre_ny_low < b.close)
                        tp_lvl = pre_ny_high if d == 1 else pre_ny_low
                        rr = abs(tp_lvl - b.close) / sl_pts if has_lvl else 999.0
                        if has_lvl and rr < min_rr_preny:
                            if d == 1:
                                pend_long, pend_long_sl = True, cand_sl
                            else:
                                pend_short, pend_short_sl = True, cand_sl
                        else:
                            pend_mkt = {"dir": d, "num": 1, "setup": "S1_BASE_TP" if has_lvl else "S1_BASE_TRAIL", "sl": cand_sl, "tp": tp_lvl if has_lvl else None, "risk_pts": sl_pts}

            # S3 Doble Fractal + Div RSI
            if pend_mkt is None and enable_s3:
                s_l = is_bull_f and b.close < sma_v and below_bull_cnt >= 2 and has_bull_div_below
                s_s = is_bear_f and b.close > sma_v and above_bear_cnt >= 2 and has_bear_div_above
                d = 1 if s_l else (-1 if s_s else 0)
                if d != 0:
                    cand_sl = pl if d == 1 else ph
                    sl_pts = abs(b.close - cand_sl)
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        if abs(sma_v - b.close) / sl_pts >= s3_min_rr:
                            pend_mkt = {"dir": d, "num": 3, "setup": "S3_DBL_FRAC_DIV", "sl": cand_sl, "tp": None, "risk_pts": sl_pts}

            # S2 Rompimiento (solo si enable_s2=True para comparación)
            if pend_mkt is None and enable_s2:
                bs_lvl = last_bear_high if (not last_bear_broken and last_bear_high is not None) else None
                ss_lvl = last_bull_low if (not last_bull_broken and last_bull_low is not None) else None
                if bs_lvl is not None and last_bull_low is not None and bs_lvl > sma_v:
                    sl_pts = bs_lvl - last_bull_low
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        has_lvl = pre_ny_high is not None and pre_ny_high > bs_lvl
                        pend_bs = {"level": bs_lvl, "num": 2, "setup": "S2_BREAK_TP" if has_lvl else "S2_BREAK_TRAIL", "sl": last_bull_low, "tp": pre_ny_high if has_lvl else None, "risk_pts": sl_pts}
                if ss_lvl is not None and last_bear_high is not None and ss_lvl < sma_v:
                    sl_pts = last_bear_high - ss_lvl
                    if min_sl_pts <= sl_pts <= max_sl_pts:
                        has_lvl = pre_ny_low is not None and pre_ny_low < ss_lvl
                        pend_ss = {"level": ss_lvl, "num": 2, "setup": "S2_BREAK_TP" if has_lvl else "S2_BREAK_TRAIL", "sl": last_bear_high, "tp": pre_ny_low if has_lvl else None, "risk_pts": sl_pts}

            # S3 Violación Fractal (Buy/Sell Stop + Div RSI)
            if pend_mkt is None and enable_s3:
                bs_lvl = last_bear_high if (not last_bear_broken and last_bear_high is not None) else None
                ss_lvl = last_bull_low if (not last_bull_broken and last_bull_low is not None) else None
                if pend_bs is None and has_bull_div_below and bs_lvl is not None and last_bull_low is not None and bs_lvl < sma_v:
                    sl_pts = bs_lvl - last_bull_low
                    if min_sl_pts <= sl_pts <= max_sl_pts and ((sma_v - bs_lvl) / sl_pts) >= s3_min_rr:
                        pend_bs = {"level": bs_lvl, "num": 3, "setup": "S3_VIOLATION_BS", "sl": last_bull_low, "tp": None, "risk_pts": sl_pts}
                if pend_ss is None and has_bear_div_above and ss_lvl is not None and last_bear_high is not None and ss_lvl > sma_v:
                    sl_pts = last_bear_high - ss_lvl
                    if min_sl_pts <= sl_pts <= max_sl_pts and ((ss_lvl - sma_v) / sl_pts) >= s3_min_rr:
                        pend_ss = {"level": ss_lvl, "num": 3, "setup": "S3_VIOLATION_SS", "sl": last_bear_high, "tp": None, "risk_pts": sl_pts}

        was_in_ny = in_ny
        was_in_pre = in_pre

    # Métricas
    total = len(trades)
    wins = [t for t in trades if t.pnl_usd > 0]
    losses = [t for t in trades if t.pnl_usd <= 0]
    gross_win = sum(t.pnl_usd for t in wins)
    gross_loss = abs(sum(t.pnl_usd for t in losses))
    pf = gross_win / gross_loss if gross_loss > 0 else 9.99
    net_usd = sum(t.pnl_usd for t in trades)
    net_pts = sum(t.pnl_pts_net for t in trades)
    gross_pts = sum(t.pnl_pts_gross for t in trades)
    avg_r = sum(t.r_mult for t in trades) / total if total else 0.0
    ret_dd = net_usd / max_dd_usd if max_dd_usd > 0 else 0.0

    # Racha máxima
    best_s = worst_s = cw = cl = 0
    for t in trades:
        if t.pnl_usd > 0:
            cw += 1
            cl = 0
            best_s = max(best_s, cw)
        else:
            cl += 1
            cw = 0
            worst_s = max(worst_s, cl)

    return {
        "trades_list": trades,
        "total": total,
        "wins": len(wins),
        "losses": len(losses),
        "wr_pct": round((len(wins) / total) * 100.0, 2) if total else 0.0,
        "pf": round(pf, 3),
        "gross_pts": round(gross_pts, 2),
        "net_pts": round(net_pts, 2),
        "net_usd": round(net_usd, 2),
        "return_pct": round((net_usd / initial_capital) * 100.0, 2),
        "final_equity": round(equity, 2),
        "max_dd_usd": round(max_dd_usd, 2),
        "max_dd_pct": round(max_dd_pct, 2),
        "ret_over_dd": round(ret_dd, 2),
        "avg_r": round(avg_r, 3),
        "best_streak": best_s,
        "worst_streak": worst_s,
    }


def summarize_groups(trades: List[Trade], key_fn):
    groups = {}
    for t in trades:
        k = key_fn(t)
        groups.setdefault(k, []).append(t)
    rows = []
    for k, items in groups.items():
        n = len(items)
        w = sum(1 for t in items if t.pnl_usd > 0)
        gw = sum(t.pnl_usd for t in items if t.pnl_usd > 0)
        gl = abs(sum(t.pnl_usd for t in items if t.pnl_usd <= 0))
        pf = gw / gl if gl > 0 else 9.99
        rows.append((k, n, w, round(w / n * 100, 1), round(pf, 2), round(sum(t.pnl_pts_net for t in items), 1), round(sum(t.r_mult for t in items) / n, 2)))
    return sorted(rows, key=lambda x: x[0])


def main():
    bars = load_bars()
    sma, rsi, piv_low, piv_high = compute_indicators(bars)
    bh_pts = bars[-1].close - bars[0].open
    print(f"Loaded {len(bars)} M15 FxPro #USSPX500 bars: {bars[0].dt_ny:%Y-%m-%d %H:%M ET} -> {bars[-1].dt_ny:%Y-%m-%d %H:%M ET} | Buy&Hold: {bh_pts:+.1f} pts\n")

    scenarios = [
        ("A. TD Master v2.1 (S1+S3) · Ref TV ($0.50 RT + 0.25 slip)", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=False, commission_per_side=0.25, extra_slippage_pts=0.25, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("B. TD Master v2.1 (S1+S3) · FxPro REAL Spread + 0.25 slip", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("C. TD Master v2.1 (S1+S2+S3) · FxPro REAL Spread + 0.25 slip", dict(enable_s1=True, enable_s2=True, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("D. Cuenta Demo $950 · Riesgo 1% (1R) · FxPro REAL Spread", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=950.0, sizing_mode="RISK_PCT", risk_pct=1.0)),
        ("E. Cuenta Demo $950 · Lote Fijo 0.10L · FxPro REAL Spread", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=950.0, sizing_mode="FIXED", fixed_lots=0.10)),
    ]

    res_b = None
    for name, kwargs in scenarios:
        r = run_backtest(bars, sma, rsi, piv_low, piv_high, **kwargs)
        if name.startswith("B."):
            res_b = r
        print(f"=== {name} ===")
        print(f"  Trades: {r['total']} ({r['wins']}W/{r['losses']}L) | WR: {r['wr_pct']}% | PF: {r['pf']} | Net: {r['net_pts']:+.1f} pts ({r['net_usd']:+.2f} USD, {r['return_pct']:+.2f}%)")
        print(f"  MaxDD: ${r['max_dd_usd']:.2f} ({r['max_dd_pct']}%) | Ret/DD: {r['ret_over_dd']}x | Avg R: {r['avg_r']:+.3f}R | Rachas: +{r['best_streak']}W / -{r['worst_streak']}L | Equity Final: ${r['final_equity']:.2f}\n")

    # Desglose completo Head Quant sobre Escenario B (FxPro REAL Spread)
    tb = res_b["trades_list"]
    print("--- DESGLOSE MENSUAL 2026 (Escenario B · FxPro REAL Spread) ---")
    months = summarize_groups(tb, lambda t: t.entry_dt_ny.strftime("%Y-%m"))
    pos_months = sum(1 for m in months if m[5] > 0)
    for m in months:
        print(f"  {m[0]}: {m[1]:2d} tr | WR {m[3]:5.1f}% | PF {m[4]:4.2f} | Net {m[5]:+7.1f} pts | Avg {m[6]:+5.2f}R")
    print(f"  Meses positivos: {pos_months}/{len(months)}\n")

    print("--- POR MOTOR (S1 vs S3) ---")
    for row in summarize_groups(tb, lambda t: f"S{t.setup_num}"):
        print(f"  {row[0]}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n--- POR SUB-SETUP ---")
    for row in summarize_groups(tb, lambda t: t.setup):
        print(f"  {row[0]:22s}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n--- POR DIRECCIÓN ---")
    for row in summarize_groups(tb, lambda t: t.direction):
        print(f"  {row[0]:6s}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n--- POR FRANJA HORARIA NY ---")
    def hr_bucket(t: Trade):
        m = t.entry_dt_ny.hour * 60 + t.entry_dt_ny.minute
        if m < 10 * 60 + 30:
            return "1) 09:30-10:30 ET"
        if m < 11 * 60 + 30:
            return "2) 10:30-11:30 ET"
        return "3) 11:30-12:30 ET"
    for row in summarize_groups(tb, hr_bucket):
        print(f"  {row[0]}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n--- POR TAMAÑO DE STOP LOSS ---")
    def sl_bucket(t: Trade):
        if t.sl_pts < 15:
            return "1) SL 8-15 pts"
        if t.sl_pts < 30:
            return "2) SL 15-30 pts"
        return "3) SL 30-50 pts"
    for row in summarize_groups(tb, sl_bucket):
        print(f"  {row[0]}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n--- POR MOTIVO DE CIERRE ---")
    for row in summarize_groups(tb, lambda t: t.close_reason):
        print(f"  {row[0]:18s}: {row[1]:3d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+7.1f} pts | Avg {row[6]:+5.2f}R")


if __name__ == "__main__":
    main()
