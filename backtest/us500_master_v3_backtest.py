#!/usr/bin/env python3
"""
US500 Master Desk v3.0 · Validador Python 1:1 + Estudio de Ablación por Motor
-----------------------------------------------------------------------------
Replica 1:1 la lógica de 02_us500_master_desk_v3_strategy.pine con:
  - Ejecución realista (process_orders_on_close=False):
      · Órdenes al cierre ejecutan en el OPEN de la siguiente vela.
      · Órdenes pendientes Buy Stop / Sell Stop (S2A / S3B) ejecutan al precio
        exacto de ruptura intravela (o al open si hay gap a través del nivel).
  - Costos reales de ejecución (spread + slippage = 0.4 pts ida y vuelta).
  - Regla conservadora: si SL y TP tocan en la misma vela, SL primero.
  - Riesgo constante 1% compuesto (1R) igual que TradingView Strategy Tester.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Dict, Any

import sys
sys.path.insert(0, str(Path(__file__).parent))
from us500_ny_backtest import Bar, load_csv, compute_indicators, StrategyConfig as BaseCfg


@dataclass
class MasterV3Config:
    name: str = "Master v3 (Setup Usuario)"
    enable_open_preny: bool = True
    enable_s1_base: bool = True
    enable_s2_frac_bs: bool = True
    enable_s2_sess_run: bool = True
    enable_s3_mean_rev: bool = True
    ny_start: int = 930
    ny_end: int = 1230
    entry_end: int = 1230
    skip_ny_lunch: bool = True
    use_prev_ny_map: bool = False
    risk_pct: float = 1.0
    min_sl_pts: float = 4.0
    max_sl_pts: float = 60.0
    sl_buffer: float = 0.0
    brk_buffer: float = 0.0
    max_trades_day: int = 6
    req_slope_s1: bool = True
    req_slope_s2: bool = True
    min_rr_trend: float = 0.0
    cont_runner: bool = True
    trail_only_be_t: bool = False
    exit_div_trend: bool = True
    s3_enable_dbl: bool = True
    s3_req_div_dbl: bool = True
    s3_div_only_bar: bool = False
    s3_enable_viol: bool = True
    s3_min_rr: float = 1.0
    s3_use_sess_tp: bool = False
    s3_trail_be: bool = True
    ma_len: int = 40
    ma_type: str = "SMA"
    flat_slope_atr: float = 0.04
    atr_len: int = 14
    rsi_len: int = 14
    min_target_atr: float = 0.35
    spread_pts: float = 0.4


def run_master_v3(bars: List[Bar], cfg: MasterV3Config) -> Dict[str, Any]:
    ind = compute_indicators(
        bars,
        BaseCfg(ma_len=cfg.ma_len, ma_type=cfg.ma_type, atr_len=cfg.atr_len, rsi_len=cfg.rsi_len),
    )
    ma_arr = ind["ma"]
    atr_arr = ind["atr"]
    rsi_arr = ind["rsi"]
    bull_f_arr = ind["bull_frac_px"]
    bear_f_arr = ind["bear_frac_px"]

    def is_in_ny(b: Bar) -> bool:
        return cfg.ny_start <= b.hhmm < cfg.ny_end

    def is_in_entry(b: Bar) -> bool:
        return cfg.ny_start <= b.hhmm < cfg.entry_end

    def is_last_ny_bar(idx: int) -> bool:
        b = bars[idx]
        if not is_in_ny(b):
            return False
        if idx == len(bars) - 1:
            return True
        nxt = bars[idx + 1]
        return (not is_in_ny(nxt)) or (nxt.date_str != b.date_str)

    def is_preny_close_bar(idx: int) -> bool:
        b = bars[idx]
        if is_in_ny(b) or idx == len(bars) - 1:
            return False
        return is_in_ny(bars[idx + 1])

    equity = 10000.0
    peak_eq = 10000.0
    max_dd_pct = 0.0

    cur_ny_hi: Optional[float] = None
    cur_ny_lo: Optional[float] = None
    prev_ny_hi: Optional[float] = None
    prev_ny_lo: Optional[float] = None
    cur_preny_hi: Optional[float] = None
    cur_preny_lo: Optional[float] = None
    prev_preny_hi: Optional[float] = None
    prev_preny_lo: Optional[float] = None

    broke_prev_ny_hi = broke_prev_ny_lo = False
    broke_preny_hi = broke_preny_lo = False
    trades_today = 0

    last_bull_low: Optional[float] = None
    last_bear_high: Optional[float] = None
    bull_broken = True
    bear_broken = True
    bull_swept = True
    bear_swept = True
    struct_dir = 0

    pre_base_dir = 0
    pre_base_sl: Optional[float] = None
    pre_break_dir = 0
    pre_break_sl: Optional[float] = None
    pre_s3_dir = 0
    pre_s3_sl: Optional[float] = None
    pre_s3_kind = ""

    pend_long = False
    pend_long_sl: Optional[float] = None
    pend_short = False
    pend_short_sl: Optional[float] = None

    below_bull_cnt = 0
    prev_below_lo: Optional[float] = None
    prev_below_rsi: Optional[float] = None
    min_below_lo: Optional[float] = None
    min_below_rsi: Optional[float] = None
    has_bull_div_below = False

    above_bear_cnt = 0
    prev_above_hi: Optional[float] = None
    prev_above_rsi: Optional[float] = None
    max_above_hi: Optional[float] = None
    max_above_rsi: Optional[float] = None
    has_bear_div_above = False

    # Órdenes pendientes (para ejecutar en la vela siguiente — process_orders_on_close=False)
    pend_mkt: Optional[Dict[str, Any]] = None
    pend_bs: Optional[Dict[str, Any]] = None
    pend_ss: Optional[Dict[str, Any]] = None
    pend_close_reason: Optional[str] = None

    pos: Optional[Dict[str, Any]] = None
    trades: List[Dict[str, Any]] = []

    def pick_stop(d: int, e_px: float, s_lo: Optional[float], s_hi: Optional[float], lbl_lo: str, lbl_hi: str):
        stp = None
        src = ""
        if d == 1:
            fc = (last_bull_low - cfg.sl_buffer) if last_bull_low is not None else None
            if fc is not None and not bull_broken and not bull_swept and (e_px - fc) > 0:
                stp, src = fc, "Fractal"
            elif s_lo is not None and (e_px - (s_lo - cfg.sl_buffer)) > 0:
                stp, src = s_lo - cfg.sl_buffer, lbl_lo
        else:
            fc = (last_bear_high + cfg.sl_buffer) if last_bear_high is not None else None
            if fc is not None and not bear_broken and not bear_swept and (fc - e_px) > 0:
                stp, src = fc, "Fractal"
            elif s_hi is not None and ((s_hi + cfg.sl_buffer) - e_px) > 0:
                stp, src = s_hi + cfg.sl_buffer, lbl_hi
        if stp is None:
            return False, None, "", None
        pts = abs(e_px - stp)
        ok = cfg.min_sl_pts <= pts <= cfg.max_sl_pts
        return ok, stp, src, pts

    def pick_trend_tp(d: int, e_px: float, atr_v: float, p_pre_hi, p_pre_lo, p_ny_hi, p_ny_lo):
        min_ahead = max(cfg.min_target_atr * atr_v, 1.0)
        best_px, best_dist, best_src = None, 1e18, "Runner"
        if d == 1:
            if p_pre_hi is not None and (p_pre_hi - e_px) >= min_ahead and (p_pre_hi - e_px) < best_dist:
                best_dist, best_px, best_src = p_pre_hi - e_px, p_pre_hi, "Pre-NY H"
            if cfg.use_prev_ny_map and p_ny_hi is not None and (p_ny_hi - e_px) >= min_ahead and (p_ny_hi - e_px) < best_dist:
                best_dist, best_px, best_src = p_ny_hi - e_px, p_ny_hi, "Prev NY H"
        else:
            if p_pre_lo is not None and (e_px - p_pre_lo) >= min_ahead and (e_px - p_pre_lo) < best_dist:
                best_dist, best_px, best_src = e_px - p_pre_lo, p_pre_lo, "Pre-NY L"
            if cfg.use_prev_ny_map and p_ny_lo is not None and (e_px - p_ny_lo) >= min_ahead and (e_px - p_ny_lo) < best_dist:
                best_dist, best_px, best_src = e_px - p_ny_lo, p_ny_lo, "Prev NY L"
        return best_px, best_src

    def pick_s3_sess_tp(d: int, e_px: float, ma_v: float, p_pre_hi, p_pre_lo, p_ny_hi, p_ny_lo):
        res, src = None, ""
        if cfg.s3_use_sess_tp:
            if d == 1:
                for lvl, lbl in [(p_pre_lo, "Pre-NY L"), (p_pre_hi, "Pre-NY H")] + ([(p_ny_lo, "Prev NY L"), (p_ny_hi, "Prev NY H")] if cfg.use_prev_ny_map else []):
                    if lvl is not None and e_px < lvl < ma_v and (res is None or lvl < res):
                        res, src = lvl, lbl
            else:
                for lvl, lbl in [(p_pre_hi, "Pre-NY H"), (p_pre_lo, "Pre-NY L")] + ([(p_ny_hi, "Prev NY H"), (p_ny_lo, "Prev NY L")] if cfg.use_prev_ny_map else []):
                    if lvl is not None and ma_v < lvl < e_px and (res is None or lvl > res):
                        res, src = lvl, lbl
        return res, src

    def close_pos(exit_px: float, reason: str, b: Bar):
        nonlocal pos, equity, peak_eq, max_dd_pct
        if pos is None:
            return
        d = pos["dir"]
        gross = (exit_px - pos["entry_px"]) if d == 1 else (pos["entry_px"] - exit_px)
        net = gross - cfg.spread_pts
        r_val = net / pos["risk_pts"] if pos["risk_pts"] > 0 else 0.0
        pnl_usd = pos["qty"] * net
        equity += pnl_usd
        peak_eq = max(peak_eq, equity)
        dd_pct = ((peak_eq - equity) / peak_eq) * 100.0 if peak_eq > 0 else 0.0
        max_dd_pct = max(max_dd_pct, dd_pct)
        trades.append({
            "id": len(trades) + 1,
            "date": pos["date"],
            "entry_time": pos["entry_time"],
            "exit_time": b.dt_ny.strftime("%Y-%m-%d %H:%M"),
            "engine": pos["engine"],
            "dir": "LONG" if d == 1 else "SHORT",
            "entry_px": round(pos["entry_px"], 2),
            "init_sl": round(pos["init_sl"], 2),
            "sl_src": pos["sl_src"],
            "exit_px": round(exit_px, 2),
            "reason": reason,
            "net_pts": round(net, 2),
            "r": round(r_val, 3),
            "pnl_usd": round(pnl_usd, 2),
        })
        pos = None

    def open_pos_from(order: Dict[str, Any], fill_px: float, b: Bar):
        nonlocal pos, trades_today
        risk_pts = order["risk_pts"]
        risk_usd = max(100.0, equity) * (cfg.risk_pct / 100.0)
        qty = max(0.01, risk_usd / risk_pts)
        pos = {
            "date": b.date_str,
            "entry_time": b.dt_ny.strftime("%Y-%m-%d %H:%M"),
            "entry_bar": b.idx,
            "engine": order["engine"],
            "num": order["num"],
            "dir": order["dir"],
            "entry_px": fill_px,
            "init_sl": order["sl"],
            "cur_sl": order["sl"],
            "sl_src": order["sl_src"],
            "tp": order["tp"],
            "lim": order["lim"],
            "risk_pts": risk_pts,
            "qty": qty,
            "trail_moves": 0,
            "opp_cnt": 0,
            "prev_opp_px": None,
            "prev_opp_rsi": None,
            "peak_opp_px": None,
            "peak_opp_rsi": None,
        }
        trades_today += 1

    for i, b in enumerate(bars):
        was_ny = is_in_ny(bars[i - 1]) if i > 0 else False
        in_ny = is_in_ny(b)
        day_chg = i > 0 and b.date_str != bars[i - 1].date_str
        ny_opened = in_ny and (not was_ny or day_chg)
        ny_ended = (not in_ny) and was_ny

        if ny_opened:
            trades_today = 0

        # ── 1) EJECUCIÓN DE ÓRDENES PENDIENTES AL OPEN / INTRAVELA (process_orders_on_close=False) ─
        if pend_close_reason is not None and pos is not None:
            close_pos(b.open, pend_close_reason, b)
            pend_close_reason = None

        if pos is None and pend_mkt is not None:
            open_pos_from(pend_mkt, b.open, b)
            pend_mkt = None
            pend_bs = None
            pend_ss = None

        # Órdenes pendientes Buy Stop / Sell Stop intravela
        if pos is None and (pend_bs is not None or pend_ss is not None):
            bs_hit = pend_bs is not None and b.high >= pend_bs["stop_entry"]
            ss_hit = pend_ss is not None and b.low <= pend_ss["stop_entry"]
            if bs_hit and not ss_hit:
                fill_px = max(b.open, pend_bs["stop_entry"])
                open_pos_from(pend_bs, fill_px, b)
            elif ss_hit and not bs_hit:
                fill_px = min(b.open, pend_ss["stop_entry"])
                open_pos_from(pend_ss, fill_px, b)
            elif bs_hit and ss_hit:
                # Si ambos tocan, asume el más cercano al open
                if abs(b.open - pend_bs["stop_entry"]) <= abs(b.open - pend_ss["stop_entry"]):
                    open_pos_from(pend_bs, max(b.open, pend_bs["stop_entry"]), b)
                else:
                    open_pos_from(pend_ss, min(b.open, pend_ss["stop_entry"]), b)
            pend_bs = None
            pend_ss = None

        # Gestión SL / TP intravela (conservador: SL antes que TP si ambos tocan)
        if pos is not None:
            d = pos["dir"]
            sl = pos["cur_sl"]
            lim = pos["lim"]
            if d == 1:
                if b.low <= sl:
                    close_pos(min(b.open, sl), "TRAILING_STOP" if pos["trail_moves"] > 0 else "STOP_LOSS", b)
                elif lim is not None and b.high >= lim:
                    close_pos(max(b.open, lim), "TAKE_PROFIT", b)
            else:
                if b.high >= sl:
                    close_pos(max(b.open, sl), "TRAILING_STOP" if pos["trail_moves"] > 0 else "STOP_LOSS", b)
                elif lim is not None and b.low <= lim:
                    close_pos(min(b.open, lim), "TAKE_PROFIT", b)

        # ── 2) ACTUALIZAR SESIONES 1+1 AL CIERRE DE LA VELA i ────────────────
        if ny_opened:
            if cur_preny_hi is not None and cur_preny_lo is not None:
                prev_preny_hi, prev_preny_lo = cur_preny_hi, cur_preny_lo
            cur_preny_hi = cur_preny_lo = None
            if cur_ny_hi is not None and cur_ny_lo is not None and day_chg:
                prev_ny_hi, prev_ny_lo = cur_ny_hi, cur_ny_lo
            cur_ny_hi, cur_ny_lo = b.high, b.low
            broke_prev_ny_hi = broke_prev_ny_lo = broke_preny_hi = broke_preny_lo = False
        elif in_ny:
            cur_ny_hi = b.high if cur_ny_hi is None else max(cur_ny_hi, b.high)
            cur_ny_lo = b.low if cur_ny_lo is None else min(cur_ny_lo, b.low)
        else:
            if ny_ended and cur_ny_hi is not None and cur_ny_lo is not None:
                prev_ny_hi, prev_ny_lo = cur_ny_hi, cur_ny_lo
                cur_ny_hi = cur_ny_lo = None
                cur_preny_hi, cur_preny_lo = b.high, b.low
                pre_base_dir = pre_break_dir = pre_s3_dir = 0
                pre_base_sl = pre_break_sl = pre_s3_sl = None
                pre_s3_kind = ""
                below_bull_cnt = above_bear_cnt = 0
                prev_below_lo = prev_below_rsi = min_below_lo = min_below_rsi = None
                prev_above_hi = prev_above_rsi = max_above_hi = max_above_rsi = None
                has_bull_div_below = has_bear_div_above = False
            else:
                cur_preny_hi = b.high if cur_preny_hi is None else max(cur_preny_hi, b.high)
                cur_preny_lo = b.low if cur_preny_lo is None else min(cur_preny_lo, b.low)

        ma_v = ma_arr[i]
        atr_v = atr_arr[i]
        rsi_v = rsi_arr[i]
        if ma_v is None or atr_v is None or rsi_v is None:
            continue

        ma_slope = 0
        if i > 0 and ma_arr[i - 1] is not None:
            diff = ma_v - ma_arr[i - 1]
            if abs(diff) > cfg.flat_slope_atr * atr_v:
                ma_slope = 1 if diff > 0 else -1
        ma_up = ma_slope == 1
        ma_dn = ma_slope == -1

        is_bull_f = bull_f_arr[i] is not None
        is_bear_f = bear_f_arr[i] is not None
        piv_lo = bull_f_arr[i]
        piv_hi = bear_f_arr[i]
        f_rsi = rsi_arr[i - 2] if i >= 2 and rsi_arr[i - 2] is not None else rsi_v

        preny_close = is_preny_close_bar(i)
        last_ny = is_last_ny_bar(i)
        in_entry = is_in_entry(b)
        in_lunch = 1200 <= b.hhmm < 1400
        eff_pre_hi = cur_preny_hi if preny_close else prev_preny_hi
        eff_pre_lo = cur_preny_lo if preny_close else prev_preny_lo

        # Barrido de fractales + estructura + Pre-NY
        if last_bull_low is not None and b.low < last_bull_low:
            bull_swept = True
        if last_bear_high is not None and b.high > last_bear_high:
            bear_swept = True

        if not in_ny:
            if pre_break_dir == 1 and pre_break_sl is not None and b.low <= pre_break_sl:
                pre_break_dir, pre_break_sl = 0, None
            elif pre_break_dir == -1 and pre_break_sl is not None and b.high >= pre_break_sl:
                pre_break_dir, pre_break_sl = 0, None
            if pre_s3_dir == 1 and pre_s3_sl is not None and b.low <= pre_s3_sl:
                pre_s3_dir, pre_s3_sl, pre_s3_kind = 0, None, ""
            elif pre_s3_dir == -1 and pre_s3_sl is not None and b.high >= pre_s3_sl:
                pre_s3_dir, pre_s3_sl, pre_s3_kind = 0, None, ""
            if pre_base_dir == 1 and pre_base_sl is not None and b.low <= pre_base_sl:
                pre_base_dir, pre_base_sl = 0, None
            elif pre_base_dir == -1 and pre_base_sl is not None and b.high >= pre_base_sl:
                pre_base_dir, pre_base_sl = 0, None

            if not bear_broken and last_bear_high is not None and b.high > last_bear_high:
                bear_broken = bear_swept = True
                struct_dir = 1
                ok_s, stp, _, _ = pick_stop(1, b.close, cur_preny_lo, cur_preny_hi, "Mín. Pre-NY", "Máx. Pre-NY")
                if ok_s:
                    pre_break_dir, pre_break_sl = 1, stp
                    if cfg.s3_enable_viol and has_bull_div_below:
                        pre_s3_dir, pre_s3_sl, pre_s3_kind = 1, stp, "VIOL"
            if not bull_broken and last_bull_low is not None and b.low < last_bull_low:
                bull_broken = bull_swept = True
                struct_dir = -1
                ok_s, stp, _, _ = pick_stop(-1, b.close, cur_preny_lo, cur_preny_hi, "Mín. Pre-NY", "Máx. Pre-NY")
                if ok_s:
                    pre_break_dir, pre_break_sl = -1, stp
                    if cfg.s3_enable_viol and has_bear_div_above:
                        pre_s3_dir, pre_s3_sl, pre_s3_kind = -1, stp, "VIOL"

            if is_bull_f and not is_bear_f:
                pre_base_dir, pre_base_sl = 1, piv_lo - cfg.sl_buffer
            elif is_bear_f and not is_bull_f:
                pre_base_dir, pre_base_sl = -1, piv_hi + cfg.sl_buffer
            elif is_bull_f and is_bear_f:
                pre_base_dir = 1 if b.close >= ma_v else -1
                pre_base_sl = (piv_lo - cfg.sl_buffer) if b.close >= ma_v else (piv_hi + cfg.sl_buffer)
        else:
            if not bear_broken and last_bear_high is not None and b.high > last_bear_high:
                bear_broken = bear_swept = True
                struct_dir = 1
            if not bull_broken and last_bull_low is not None and b.low < last_bull_low:
                bull_broken = bull_swept = True
                struct_dir = -1

        if not in_entry and not preny_close:
            pend_long = pend_short = False
            pend_long_sl = pend_short_sl = None

        # Gestión posición abierta al cierre
        if pos is not None:
            d = pos["dir"]
            if d == 1:
                if is_bull_f and (i - 2) > pos["entry_bar"]:
                    nt = piv_lo - cfg.sl_buffer
                    be_ok = (not cfg.s3_trail_be or nt >= pos["entry_px"]) if pos["num"] == 3 else (not cfg.trail_only_be_t or nt >= pos["entry_px"])
                    if nt > pos["cur_sl"] and nt < b.close and be_ok:
                        pos["cur_sl"] = nt
                        pos["trail_moves"] += 1
                if pos["num"] == 3:
                    pos["lim"] = min(pos["tp"], ma_v) if pos["tp"] is not None else ma_v
                else:
                    if cfg.exit_div_trend and is_bear_f and (i - 2) >= pos["entry_bar"]:
                        pos["opp_cnt"] += 1
                        d1 = pos["opp_cnt"] >= 2 and pos["prev_opp_px"] is not None and piv_hi >= pos["prev_opp_px"] and f_rsi < pos["prev_opp_rsi"]
                        d2 = pos["opp_cnt"] >= 2 and pos["peak_opp_px"] is not None and piv_hi >= pos["peak_opp_px"] and f_rsi < pos["peak_opp_rsi"]
                        if d1 or d2:
                            pend_close_reason = "EXIT_DIV_RSI"
                        pos["prev_opp_px"], pos["prev_opp_rsi"] = piv_hi, f_rsi
                        if pos["peak_opp_px"] is None or piv_hi >= pos["peak_opp_px"]:
                            pos["peak_opp_px"], pos["peak_opp_rsi"] = piv_hi, f_rsi
            else:
                if is_bear_f and (i - 2) > pos["entry_bar"]:
                    nt = piv_hi + cfg.sl_buffer
                    be_ok = (not cfg.s3_trail_be or nt <= pos["entry_px"]) if pos["num"] == 3 else (not cfg.trail_only_be_t or nt <= pos["entry_px"])
                    if nt < pos["cur_sl"] and nt > b.close and be_ok:
                        pos["cur_sl"] = nt
                        pos["trail_moves"] += 1
                if pos["num"] == 3:
                    pos["lim"] = max(pos["tp"], ma_v) if pos["tp"] is not None else ma_v
                else:
                    if cfg.exit_div_trend and is_bull_f and (i - 2) >= pos["entry_bar"]:
                        pos["opp_cnt"] += 1
                        d1 = pos["opp_cnt"] >= 2 and pos["prev_opp_px"] is not None and piv_lo <= pos["prev_opp_px"] and f_rsi > pos["prev_opp_rsi"]
                        d2 = pos["opp_cnt"] >= 2 and pos["peak_opp_px"] is not None and piv_lo <= pos["peak_opp_px"] and f_rsi > pos["peak_opp_rsi"]
                        if d1 or d2:
                            pend_close_reason = "EXIT_DIV_RSI"
                        pos["prev_opp_px"], pos["prev_opp_rsi"] = piv_lo, f_rsi
                        if pos["peak_opp_px"] is None or piv_lo <= pos["peak_opp_px"]:
                            pos["peak_opp_px"], pos["peak_opp_rsi"] = piv_lo, f_rsi

            if last_ny or not in_ny:
                pend_close_reason = "NY_EOD_CLOSE"

        # Conteo S3 y actualización de últimos fractales
        bull_div_now = bear_div_now = False
        if b.close >= ma_v:
            below_bull_cnt = 0
            prev_below_lo = prev_below_rsi = min_below_lo = min_below_rsi = None
            has_bull_div_below = False
            if not in_ny and pre_s3_dir == 1:
                pre_s3_dir, pre_s3_sl, pre_s3_kind = 0, None, ""
        if b.close <= ma_v:
            above_bear_cnt = 0
            prev_above_hi = prev_above_rsi = max_above_hi = max_above_rsi = None
            has_bear_div_above = False
            if not in_ny and pre_s3_dir == -1:
                pre_s3_dir, pre_s3_sl, pre_s3_kind = 0, None, ""

        if b.close < ma_v and is_bull_f:
            below_bull_cnt += 1
            d1 = below_bull_cnt >= 2 and prev_below_lo is not None and piv_lo <= prev_below_lo and f_rsi > prev_below_rsi
            d2 = below_bull_cnt >= 2 and min_below_lo is not None and piv_lo <= min_below_lo and f_rsi > min_below_rsi
            if d1 or d2:
                bull_div_now = has_bull_div_below = True
            prev_below_lo, prev_below_rsi = piv_lo, f_rsi
            if min_below_lo is None or piv_lo <= min_below_lo:
                min_below_lo, min_below_rsi = piv_lo, f_rsi
            if not in_ny and cfg.s3_enable_dbl and below_bull_cnt >= 2 and ((not cfg.s3_req_div_dbl) or (bull_div_now if cfg.s3_div_only_bar else has_bull_div_below)):
                pre_s3_dir, pre_s3_sl, pre_s3_kind = 1, piv_lo - cfg.sl_buffer, "DBL"

        if b.close > ma_v and is_bear_f:
            above_bear_cnt += 1
            d1 = above_bear_cnt >= 2 and prev_above_hi is not None and piv_hi >= prev_above_hi and f_rsi < prev_above_rsi
            d2 = above_bear_cnt >= 2 and max_above_hi is not None and piv_hi >= max_above_hi and f_rsi < max_above_rsi
            if d1 or d2:
                bear_div_now = has_bear_div_above = True
            prev_above_hi, prev_above_rsi = piv_hi, f_rsi
            if max_above_hi is None or piv_hi >= max_above_hi:
                max_above_hi, max_above_rsi = piv_hi, f_rsi
            if not in_ny and cfg.s3_enable_dbl and above_bear_cnt >= 2 and ((not cfg.s3_req_div_dbl) or (bear_div_now if cfg.s3_div_only_bar else has_bear_div_above)):
                pre_s3_dir, pre_s3_sl, pre_s3_kind = -1, piv_hi + cfg.sl_buffer, "DBL"

        if is_bull_f:
            last_bull_low = piv_lo
            bull_broken = bull_swept = False
        if is_bear_f:
            last_bear_high = piv_hi
            bear_broken = bear_swept = False

        # ── 3) MOTOR 0: APERTURA NY (al cierre Pre-NY → open 09:30 NY) ───────
        if cfg.enable_open_preny and pos is None and preny_close:
            if (cfg.enable_s2_frac_bs or cfg.enable_s2_sess_run) and pre_break_dir != 0 and pre_break_sl is not None:
                d = pre_break_dir
                ok_d = (b.close > ma_v and (not cfg.req_slope_s2 or ma_up)) if d == 1 else (b.close < ma_v and (not cfg.req_slope_s2 or ma_dn))
                sl_pts = abs(b.close - pre_break_sl)
                if ok_d and cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                    tp_px, _ = pick_trend_tp(d, b.close, atr_v, eff_pre_hi, eff_pre_lo, prev_ny_hi, prev_ny_lo)
                    if tp_px is None or cfg.min_rr_trend <= 0 or (abs(tp_px - b.close) / sl_pts) >= cfg.min_rr_trend:
                        pend_mkt = {"engine": "OPEN_S2", "num": 2, "dir": d, "sl": pre_break_sl, "sl_src": "Pre-NY", "tp": tp_px, "lim": tp_px, "risk_pts": sl_pts}

            if pend_mkt is None and cfg.enable_s1_base and pre_base_dir != 0 and pre_base_sl is not None:
                d = pre_base_dir
                ok_d = (b.close > ma_v and (not cfg.req_slope_s1 or ma_slope != -1)) if d == 1 else (b.close < ma_v and (not cfg.req_slope_s1 or ma_slope != 1))
                sl_pts = abs(b.close - pre_base_sl)
                if ok_d and cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                    tp_px, _ = pick_trend_tp(d, b.close, atr_v, eff_pre_hi, eff_pre_lo, prev_ny_hi, prev_ny_lo)
                    if tp_px is not None and cfg.min_rr_trend > 0 and (abs(tp_px - b.close) / sl_pts) < cfg.min_rr_trend:
                        if d == 1:
                            pend_long, pend_long_sl = True, pre_base_sl
                        else:
                            pend_short, pend_short_sl = True, pre_base_sl
                    else:
                        pend_mkt = {"engine": "OPEN_S1", "num": 1, "dir": d, "sl": pre_base_sl, "sl_src": "Fractal Pre-NY", "tp": tp_px, "lim": tp_px, "risk_pts": sl_pts}

            if pend_mkt is None and cfg.enable_s3_mean_rev and pre_s3_dir != 0 and pre_s3_sl is not None:
                d = pre_s3_dir
                ok_d = (b.close < ma_v) if d == 1 else (b.close > ma_v)
                sl_pts = abs(b.close - pre_s3_sl)
                if ok_d and cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                    p_tp, _ = pick_s3_sess_tp(d, b.close, ma_v, eff_pre_hi, eff_pre_lo, prev_ny_hi, prev_ny_lo)
                    tgt = p_tp if p_tp is not None else ma_v
                    if (abs(tgt - b.close) / sl_pts) >= cfg.s3_min_rr:
                        pend_mkt = {"engine": "OPEN_S3", "num": 3, "dir": d, "sl": pre_s3_sl, "sl_src": "Fractal Pre-NY", "tp": p_tp, "lim": tgt, "risk_pts": sl_pts}

            pre_break_dir = pre_base_dir = pre_s3_dir = 0
            pre_break_sl = pre_base_sl = pre_s3_sl = None
            pre_s3_kind = ""

        # ── 4) ENTRADAS DENTRO DE SESIÓN NY ──────────────────────────────────
        can_enter = pend_mkt is None and pos is None and in_ny and in_entry and not last_ny and trades_today < cfg.max_trades_day and (not cfg.skip_ny_lunch or not in_lunch)
        if can_enter:
            if pend_long and pend_long_sl is not None and b.low <= pend_long_sl:
                pend_long, pend_long_sl = False, None
            if pend_short and pend_short_sl is not None and b.high >= pend_short_sl:
                pend_short, pend_short_sl = False, None

            # 1) S1 Ruptura Armada
            if cfg.enable_s1_base and pend_long and pend_long_sl is not None and prev_preny_hi is not None and b.close > prev_preny_hi and b.close > ma_v and (not cfg.req_slope_s1 or ma_up):
                sl_pts = b.close - pend_long_sl
                if cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                    pend_mkt = {"engine": "S1_ARMED", "num": 1, "dir": 1, "sl": pend_long_sl, "sl_src": "Fractal", "tp": None, "lim": None, "risk_pts": sl_pts}
                pend_long, pend_long_sl = False, None
            if pend_mkt is None and cfg.enable_s1_base and pend_short and pend_short_sl is not None and prev_preny_lo is not None and b.close < prev_preny_lo and b.close < ma_v and (not cfg.req_slope_s1 or ma_dn):
                sl_pts = pend_short_sl - b.close
                if cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                    pend_mkt = {"engine": "S1_ARMED", "num": 1, "dir": -1, "sl": pend_short_sl, "sl_src": "Fractal", "tp": None, "lim": None, "risk_pts": sl_pts}
                pend_short, pend_short_sl = False, None

            # 2) S2B Continuación de Sesión (Runner)
            if pend_mkt is None and cfg.enable_s2_sess_run:
                bull_brk = False
                if prev_preny_hi is not None and not broke_preny_hi and b.close > prev_preny_hi:
                    broke_preny_hi = bull_brk = True
                if cfg.use_prev_ny_map and prev_ny_hi is not None and not broke_prev_ny_hi and b.close > prev_ny_hi:
                    broke_prev_ny_hi = bull_brk = True
                bear_brk = False
                if prev_preny_lo is not None and not broke_preny_lo and b.close < prev_preny_lo:
                    broke_preny_lo = bear_brk = True
                if cfg.use_prev_ny_map and prev_ny_lo is not None and not broke_prev_ny_lo and b.close < prev_ny_lo:
                    broke_prev_ny_lo = bear_brk = True

                c_dir = 1 if (bull_brk and struct_dir == 1 and b.close > ma_v and ma_up) else (-1 if (bear_brk and struct_dir == -1 and b.close < ma_v and ma_dn) else 0)
                if c_dir != 0:
                    ok_s, stp, src, pts = pick_stop(c_dir, b.close, cur_ny_lo, cur_ny_hi, "Mín. NY", "Máx. NY")
                    if ok_s:
                        cand_tp, _ = pick_trend_tp(c_dir, b.close, atr_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                        tp_px = None if cfg.cont_runner else cand_tp
                        if tp_px is None or cfg.min_rr_trend <= 0 or (abs(tp_px - b.close) / pts) >= cfg.min_rr_trend:
                            pend_mkt = {"engine": "S2B_SESS", "num": 2, "dir": c_dir, "sl": stp, "sl_src": src, "tp": tp_px, "lim": tp_px, "risk_pts": pts}

            # 3) S1 Base 5ta Vela
            if pend_mkt is None and cfg.enable_s1_base:
                b_l = is_bull_f and b.close > ma_v and (not cfg.req_slope_s1 or ma_slope != -1)
                b_s = is_bear_f and b.close < ma_v and (not cfg.req_slope_s1 or ma_slope != 1)
                b_dir = 1 if b_l else (-1 if b_s else 0)
                if b_dir != 0:
                    cand_sl = (piv_lo - cfg.sl_buffer) if b_dir == 1 else (piv_hi + cfg.sl_buffer)
                    sl_pts = abs(b.close - cand_sl)
                    if cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                        tp_px, _ = pick_trend_tp(b_dir, b.close, atr_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                        if tp_px is not None and cfg.min_rr_trend > 0 and (abs(tp_px - b.close) / sl_pts) < cfg.min_rr_trend:
                            if b_dir == 1:
                                pend_long, pend_long_sl = True, cand_sl
                            else:
                                pend_short, pend_short_sl = True, cand_sl
                        else:
                            pend_mkt = {"engine": "S1_BASE", "num": 1, "dir": b_dir, "sl": cand_sl, "sl_src": "Fractal", "tp": tp_px, "lim": tp_px, "risk_pts": sl_pts}

            # 4) S3A Doble Fractal
            if pend_mkt is None and cfg.enable_s3_mean_rev and cfg.s3_enable_dbl:
                s3_l = is_bull_f and b.close < ma_v and below_bull_cnt >= 2 and ((not cfg.s3_req_div_dbl) or (bull_div_now if cfg.s3_div_only_bar else has_bull_div_below))
                s3_s = is_bear_f and b.close > ma_v and above_bear_cnt >= 2 and ((not cfg.s3_req_div_dbl) or (bear_div_now if cfg.s3_div_only_bar else has_bear_div_above))
                s3_d = 1 if s3_l else (-1 if s3_s else 0)
                if s3_d != 0:
                    cand_sl = (piv_lo - cfg.sl_buffer) if s3_d == 1 else (piv_hi + cfg.sl_buffer)
                    sl_pts = abs(b.close - cand_sl)
                    if cfg.min_sl_pts <= sl_pts <= cfg.max_sl_pts:
                        p_tp, _ = pick_s3_sess_tp(s3_d, b.close, ma_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                        tgt = p_tp if p_tp is not None else ma_v
                        if (abs(tgt - b.close) / sl_pts) >= cfg.s3_min_rr:
                            pend_mkt = {"engine": "S3A_DBL", "num": 3, "dir": s3_d, "sl": cand_sl, "sl_src": "Fractal", "tp": p_tp, "lim": tgt, "risk_pts": sl_pts}

            # 5) Órdenes pendientes Buy/Sell Stop (S2A -> S3B)
            if pend_mkt is None:
                bs_lvl = (last_bear_high + cfg.brk_buffer) if (not bear_broken and last_bear_high is not None) else None
                ss_lvl = (last_bull_low - cfg.brk_buffer) if (not bull_broken and last_bull_low is not None) else None
                armed_s2 = False
                if cfg.enable_s2_frac_bs:
                    if bs_lvl is not None and bs_lvl > ma_v and (not cfg.req_slope_s2 or ma_up):
                        ok_s, stp, src, pts = pick_stop(1, bs_lvl, cur_ny_lo, cur_ny_hi, "Mín. NY", "Máx. NY")
                        if ok_s:
                            tp_px, _ = pick_trend_tp(1, bs_lvl, atr_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                            if tp_px is None or cfg.min_rr_trend <= 0 or ((tp_px - bs_lvl) / pts) >= cfg.min_rr_trend:
                                pend_bs = {"engine": "S2A_BS", "num": 2, "dir": 1, "stop_entry": bs_lvl, "sl": stp, "sl_src": src, "tp": tp_px, "lim": tp_px, "risk_pts": pts}
                                armed_s2 = True
                    if ss_lvl is not None and ss_lvl < ma_v and (not cfg.req_slope_s2 or ma_dn):
                        ok_s, stp, src, pts = pick_stop(-1, ss_lvl, cur_ny_lo, cur_ny_hi, "Mín. NY", "Máx. NY")
                        if ok_s:
                            tp_px, _ = pick_trend_tp(-1, ss_lvl, atr_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                            if tp_px is None or cfg.min_rr_trend <= 0 or ((ss_lvl - tp_px) / pts) >= cfg.min_rr_trend:
                                pend_ss = {"engine": "S2A_SS", "num": 2, "dir": -1, "stop_entry": ss_lvl, "sl": stp, "sl_src": src, "tp": tp_px, "lim": tp_px, "risk_pts": pts}
                                armed_s2 = True
                if cfg.enable_s3_mean_rev and cfg.s3_enable_viol and not armed_s2:
                    if has_bull_div_below and bs_lvl is not None and bs_lvl < ma_v:
                        ok_s, stp, src, pts = pick_stop(1, bs_lvl, cur_ny_lo, cur_ny_hi, "Mín. NY", "Máx. NY")
                        if ok_s:
                            p_tp, _ = pick_s3_sess_tp(1, bs_lvl, ma_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                            tgt = p_tp if p_tp is not None else ma_v
                            if ((tgt - bs_lvl) / pts) >= cfg.s3_min_rr:
                                pend_bs = {"engine": "S3B_BS", "num": 3, "dir": 1, "stop_entry": bs_lvl, "sl": stp, "sl_src": src, "tp": p_tp, "lim": tgt, "risk_pts": pts}
                    if has_bear_div_above and ss_lvl is not None and ss_lvl > ma_v:
                        ok_s, stp, src, pts = pick_stop(-1, ss_lvl, cur_ny_lo, cur_ny_hi, "Mín. NY", "Máx. NY")
                        if ok_s:
                            p_tp, _ = pick_s3_sess_tp(-1, ss_lvl, ma_v, prev_preny_hi, prev_preny_lo, prev_ny_hi, prev_ny_lo)
                            tgt = p_tp if p_tp is not None else ma_v
                            if ((ss_lvl - tgt) / pts) >= cfg.s3_min_rr:
                                pend_ss = {"engine": "S3B_SS", "num": 3, "dir": -1, "stop_entry": ss_lvl, "sl": stp, "sl_src": src, "tp": p_tp, "lim": tgt, "risk_pts": pts}

    if pos is not None:
        close_pos(bars[-1].close, "NY_EOD_CLOSE", bars[-1])

    # Métricas
    n_tr = len(trades)
    wins = [t for t in trades if t["r"] > 0]
    losses = [t for t in trades if t["r"] <= 0]
    gross_w = sum(t["r"] for t in wins)
    gross_l = abs(sum(t["r"] for t in losses))
    pf = round(gross_w / gross_l, 2) if gross_l > 0 else 99.0
    net_r = round(sum(t["r"] for t in trades), 2)
    wr = round(100.0 * len(wins) / n_tr, 1) if n_tr else 0.0
    by_eng: Dict[str, Dict[str, Any]] = {}
    for t in trades:
        e = t["engine"]
        by_eng.setdefault(e, {"n": 0, "w": 0, "r": 0.0})
        by_eng[e]["n"] += 1
        by_eng[e]["w"] += 1 if t["r"] > 0 else 0
        by_eng[e]["r"] = round(by_eng[e]["r"] + t["r"], 2)

    return {
        "name": cfg.name,
        "trades": n_tr,
        "wr": wr,
        "net_r": net_r,
        "pf": pf,
        "ret_pct": round((equity - 10000.0) / 100.0, 2),
        "max_dd_pct": round(max_dd_pct, 2),
        "net_pts": round(sum(t["net_pts"] for t in trades), 1),
        "by_engine": by_eng,
        "trade_list": trades,
    }


def main():
    bars = load_csv(Path(__file__).parent.parent / "data" / "PEPPERSTONE_US500_15m.csv")
    variants = [
        MasterV3Config(name="1) Tu Setup Exacto (Todos ON · Solo Pre-NY)"),
        MasterV3Config(name="2) + Mapa 1+1 ON (Pre-NY + Prev NY H/L)", use_prev_ny_map=True),
        MasterV3Config(name="3) Mapa 1+1 ON · SIN S2A (sin Buy/Sell Stop)", use_prev_ny_map=True, enable_s2_frac_bs=False),
        MasterV3Config(name="4) Mapa 1+1 ON · SIN S3 (sin Mean Rev)", use_prev_ny_map=True, enable_s3_mean_rev=False),
        MasterV3Config(name="5) Mapa 1+1 ON · SIN S2A ni S3 (Open+S1+S2B)", use_prev_ny_map=True, enable_s2_frac_bs=False, enable_s3_mean_rev=False),
        MasterV3Config(name="6) Mapa 1+1 ON · SIN Salida Div RSI (solo Trail/TP/EOD)", use_prev_ny_map=True, exit_div_trend=False),
        MasterV3Config(name="7) Solo S2B + Open + S2A (SIN S1 Base)", use_prev_ny_map=True, enable_s1_base=False, enable_s3_mean_rev=False),
        MasterV3Config(name="8) Tu Setup (Solo Pre-NY) · SIN S2A", use_prev_ny_map=False, enable_s2_frac_bs=False),
        MasterV3Config(name="9) Tu Setup (Solo Pre-NY) · SIN S3", use_prev_ny_map=False, enable_s3_mean_rev=False),
    ]

    print("=== VALIDACIÓN PYTHON 1:1 · US500 MASTER DESK v3.0 (Ejecución Realista Open/Stop + 0.4 pts spread) ===\n")
    for v in variants:
        r = run_master_v3(bars, v)
        print(f"{r['name']:58s} | Tr:{r['trades']:2d} | WR:{r['wr']:5.1f}% | NetR:{r['net_r']:+6.2f}R | PF:{r['pf']:4.2f} | DD:{r['max_dd_pct']:4.2f}% | Pts:{r['net_pts']:+6.1f}")
        print(f"   Motores: {r['by_engine']}")

    # Desglose de trades del setup exacto del usuario
    r0 = run_master_v3(bars, variants[0])
    print("\n--- TRADES DEL SETUP EXACTO (1) ---")
    for t in r0["trade_list"]:
        print(f"#{t['id']:02d} {t['entry_time']} -> {t['exit_time']} | {t['engine']:9s} {t['dir']:5s} | E:{t['entry_px']} SL:{t['init_sl']}({t['sl_src']}) Out:{t['exit_px']} [{t['reason']:13s}] | {t['net_pts']:+6.1f} pts ({t['r']:+.2f}R)")


if __name__ == "__main__":
    main()
