#!/usr/bin/env python3
"""
US500 Mini-Desk · Motor de Backtest en Python (Cero Look-Ahead)
Estrategia: Sistema Sesión NY en US500 (15m)
---------------------------------------------------------------------------
Reglas implementadas 1:1 con el documento del usuario + 3 precisiones:
  1. Solo opera en sesión NY (09:30 - 16:00 America/New_York) y cierra al cierre de NY (EOD).
  2. Mapa S/R 1+1: Máximo/Mínimo del Pre-NY (16:00 previo - 09:30 NY) y de la última sesión NY.
  3. 4 entradas simétricas (Largos y Cortos):
       - OPEN_PRE_NY   : Inmediata a las 09:30 NY si existe setup formado previo a NY.
       - BASE_TREND    : Cierre de 5ta vela formando base alcista/bajista del lado correcto de MA40.
       - MEAN_REV      : Contra MA40 tras OB/OS + divergencia RSI, entrando en ruptura de fractal contrario.
       - BREAKOUT_CONT : Re-entrada por cierre arriba/abajo de H/L de sesión previa si estructura + MA40 + pendiente apoyan.
  4. Salidas: TP estructural, Trailing Stop Fractal, Cambio de régimen Mean Rev, o cierre EOD de NY.
"""
from __future__ import annotations

import csv
import json
import math
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional, Dict, Any
from zoneinfo import ZoneInfo

NY_TZ = ZoneInfo("America/New_York")


@dataclass
class Bar:
    idx: int
    ts: int
    dt_ny: datetime
    date_str: str
    hhmm: int
    open: float
    high: float
    low: float
    close: float
    # Columnas exportadas de TradingView (solo para auditoría de paridad 1:1)
    tv_sma: Optional[float] = None
    tv_rsi: Optional[float] = None
    tv_atr: Optional[float] = None
    tv_frac_hi: Optional[int] = None
    tv_frac_lo: Optional[int] = None


@dataclass
class StrategyConfig:
    name: str = "Base (1+1 + TP + Trailing)"
    ma_len: int = 40
    ma_type: str = "SMA"              # SMA | EMA
    flat_slope_atr: float = 0.04      # umbral pendiente FLAT en múltiplos de ATR
    atr_len: int = 14
    rsi_len: int = 14
    rsi_ob: float = 70.0
    rsi_os: float = 30.0
    div_min_hi_rsi: float = 62.0
    div_max_lo_rsi: float = 38.0
    rsi_ext_lookback: int = 16
    min_target_atr: float = 0.35      # distancia mínima para considerar un nivel como TP válido
    min_rr: float = 0.6               # R:R mínimo (0 = sin filtro)
    spread_pts: float = 0.4           # costo total spread+slippage ida y vuelta en pts US500
    risk_usd: float = 100.0           # 1R = $100 para calcular PnL limpio en R y $
    last_entry_hhmm: int = 1530       # última vela donde se permite abrir nueva operación
    require_slope_support_all: bool = False  # si True, exige pendiente no opuesta en OPEN y BASE
    breakout_cont_runner_only: bool = False  # si True, BREAKOUT_CONT deja correr con Trailing sin TP fijo
    allow_open_pre_ny: bool = True
    allow_mean_rev: bool = True
    allow_breakout_cont: bool = True
    skip_ny_lunch: bool = False       # opcional: evita nuevas entradas en 12:00-13:59 NY (NY Lunch Chop)
    max_trades_per_day: int = 6


@dataclass
class Trade:
    trade_id: int
    date_ny: str
    entry_time_ny: str
    exit_time_ny: str
    entry_hhmm: int
    setup_type: str
    direction: str          # LONG | SHORT
    conviction: str         # HIGH | NORMAL | LOW
    entry_price: float
    initial_stop: float
    final_stop: float
    take_profit: Optional[float]
    tp_source: str
    exit_price: float
    close_reason: str       # TAKE_PROFIT | TRAILING_STOP | STOP_LOSS | MEAN_REV_EXIT | NY_EOD_CLOSE
    risk_pts: float
    gross_pts: float
    net_pts: float
    realized_r: float
    mfe_r: float
    mae_r: float
    trailing_moves: int
    bars_held: int


def parse_float(s: str) -> Optional[float]:
    s = (s or "").strip()
    if not s:
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def load_csv(path: str | Path) -> List[Bar]:
    bars: List[Bar] = []
    with open(path, "r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        for i, row in enumerate(reader):
            ts_raw = row.get("time") or row.get("Time") or row.get("timestamp")
            if not ts_raw:
                continue
            try:
                ts = int(float(ts_raw))
                dt_ny = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(NY_TZ)
            except ValueError:
                dt_ny = datetime.fromisoformat(ts_raw).astimezone(NY_TZ)
                ts = int(dt_ny.timestamp())

            o = parse_float(row.get("open", ""))
            h = parse_float(row.get("high", ""))
            l = parse_float(row.get("low", ""))
            c = parse_float(row.get("close", ""))
            if None in (o, h, l, c):
                continue

            fhi = parse_float(row.get("Fractal superior", ""))
            flo = parse_float(row.get("Fractal inferior", ""))

            bars.append(
                Bar(
                    idx=len(bars),
                    ts=ts,
                    dt_ny=dt_ny,
                    date_str=dt_ny.strftime("%Y-%m-%d"),
                    hhmm=dt_ny.hour * 100 + dt_ny.minute,
                    open=o,  # type: ignore[arg-type]
                    high=h,  # type: ignore[arg-type]
                    low=l,   # type: ignore[arg-type]
                    close=c, # type: ignore[arg-type]
                    tv_sma=parse_float(row.get("SMA", "")),
                    tv_rsi=parse_float(row.get("RSI", "")),
                    tv_atr=parse_float(row.get("ATR", "")),
                    tv_frac_hi=int(fhi) if fhi is not None else None,
                    tv_frac_lo=int(flo) if flo is not None else None,
                )
            )
    return bars


def compute_indicators(bars: List[Bar], cfg: StrategyConfig) -> Dict[str, List[Optional[float]]]:
    n = len(bars)
    closes = [b.close for b in bars]
    highs = [b.high for b in bars]
    lows = [b.low for b in bars]

    # 1. Media Móvil (SMA / EMA 40)
    ma: List[Optional[float]] = [None] * n
    if cfg.ma_type == "EMA":
        alpha = 2.0 / (cfg.ma_len + 1)
        for i in range(n):
            if i == cfg.ma_len - 1:
                ma[i] = sum(closes[: cfg.ma_len]) / cfg.ma_len
            elif i >= cfg.ma_len and ma[i - 1] is not None:
                ma[i] = alpha * closes[i] + (1 - alpha) * ma[i - 1]
    else:
        running = 0.0
        for i in range(n):
            running += closes[i]
            if i >= cfg.ma_len:
                running -= closes[i - cfg.ma_len]
            if i >= cfg.ma_len - 1:
                ma[i] = running / cfg.ma_len

    # 2. ATR (Wilder RMA, igual a ta.atr de TradingView)
    tr = [0.0] * n
    for i in range(n):
        if i == 0:
            tr[i] = highs[i] - lows[i]
        else:
            tr[i] = max(
                highs[i] - lows[i],
                abs(highs[i] - closes[i - 1]),
                abs(lows[i] - closes[i - 1]),
            )
    atr: List[Optional[float]] = [None] * n
    for i in range(n):
        if i == cfg.atr_len - 1:
            atr[i] = sum(tr[: cfg.atr_len]) / cfg.atr_len
        elif i >= cfg.atr_len and atr[i - 1] is not None:
            atr[i] = (atr[i - 1] * (cfg.atr_len - 1) + tr[i]) / cfg.atr_len

    # 3. RSI (Wilder RMA, igual a ta.rsi de TradingView)
    rsi: List[Optional[float]] = [None] * n
    gains = [0.0] * n
    losses = [0.0] * n
    for i in range(1, n):
        d = closes[i] - closes[i - 1]
        gains[i] = max(d, 0.0)
        losses[i] = max(-d, 0.0)
    avg_g: Optional[float] = None
    avg_l: Optional[float] = None
    for i in range(1, n):
        if i == cfg.rsi_len:
            avg_g = sum(gains[1 : cfg.rsi_len + 1]) / cfg.rsi_len
            avg_l = sum(losses[1 : cfg.rsi_len + 1]) / cfg.rsi_len
        elif i > cfg.rsi_len and avg_g is not None and avg_l is not None:
            avg_g = (avg_g * (cfg.rsi_len - 1) + gains[i]) / cfg.rsi_len
            avg_l = (avg_l * (cfg.rsi_len - 1) + losses[i]) / cfg.rsi_len
        if avg_g is not None and avg_l is not None:
            if avg_l == 0:
                rsi[i] = 100.0
            else:
                rs = avg_g / avg_l
                rsi[i] = 100.0 - (100.0 / (1.0 + rs))

    # 4. Fractales de Williams (2/2) — CONFIRMADOS EN LA 5TA VELA (índice i, pivote en i-2)
    # CERO LOOK-AHEAD: en la vela i solo sabemos si i-2 fue pivote al cerrar i.
    bull_frac_px: List[Optional[float]] = [None] * n
    bear_frac_px: List[Optional[float]] = [None] * n
    for i in range(4, n):
        p = i - 2
        if (
            lows[p] < lows[p - 1]
            and lows[p] < lows[p - 2]
            and lows[p] < lows[p + 1]
            and lows[p] < lows[p + 2]
        ):
            bull_frac_px[i] = lows[p]
        if (
            highs[p] > highs[p - 1]
            and highs[p] > highs[p - 2]
            and highs[p] > highs[p + 1]
            and highs[p] > highs[p + 2]
        ):
            bear_frac_px[i] = highs[p]

    # Si las primeras 40 velas no tienen SMA calculada localmente pero el CSV trae tv_sma/tv_rsi/tv_atr,
    # usamos las calculadas localmente desde el warmup en adelante (y validamos paridad).
    return {
        "ma": ma,
        "atr": atr,
        "rsi": rsi,
        "bull_frac_px": bull_frac_px,
        "bear_frac_px": bear_frac_px,
    }


def verify_parity_with_tv(bars: List[Bar], ind: Dict[str, List[Optional[float]]]) -> Dict[str, Any]:
    sma_errs, rsi_errs, atr_errs = [], [], []
    fhi_match, fhi_tot, flo_match, flo_tot = 0, 0, 0, 0
    for i in range(60, len(bars) - 2):
        b = bars[i]
        if b.tv_sma is not None and ind["ma"][i] is not None:
            sma_errs.append(abs(b.tv_sma - ind["ma"][i]))  # type: ignore[operator]
        if b.tv_rsi is not None and ind["rsi"][i] is not None:
            rsi_errs.append(abs(b.tv_rsi - ind["rsi"][i]))  # type: ignore[operator]
        if b.tv_atr is not None and ind["atr"][i] is not None:
            atr_errs.append(abs(b.tv_atr - ind["atr"][i]))  # type: ignore[operator]
        # En el CSV de TradingView, el fractal del pivote i se plotea en i; nosotros lo confirmamos en i+2
        if b.tv_frac_hi is not None:
            fhi_tot += 1
            pred = 1 if ind["bear_frac_px"][i + 2] is not None else 0
            if pred == b.tv_frac_hi:
                fhi_match += 1
        if b.tv_frac_lo is not None:
            flo_tot += 1
            pred = 1 if ind["bull_frac_px"][i + 2] is not None else 0
            if pred == b.tv_frac_lo:
                flo_match += 1

    return {
        "sma_max_err": round(max(sma_errs), 5) if sma_errs else None,
        "rsi_max_err": round(max(rsi_errs), 4) if rsi_errs else None,
        "atr_max_err": round(max(atr_errs), 4) if atr_errs else None,
        "bear_fractal_parity": f"{fhi_match}/{fhi_tot}",
        "bull_fractal_parity": f"{flo_match}/{flo_tot}",
    }


def is_ny_bar(b: Bar) -> bool:
    return 930 <= b.hhmm < 1600


def is_last_ny_bar_of_day(bars: List[Bar], i: int) -> bool:
    if not is_ny_bar(bars[i]):
        return False
    if i == len(bars) - 1:
        return True
    nxt = bars[i + 1]
    # Si la siguiente vela ya no pertenece a la sesión NY de hoy (p.ej. 16:00, o día siguiente, o cierre temprano 13:00 el 24 dic)
    return (not is_ny_bar(nxt)) or (nxt.date_str != bars[i].date_str)


def run_backtest(bars: List[Bar], cfg: StrategyConfig) -> Dict[str, Any]:
    ind = compute_indicators(bars, cfg)
    ma_arr = ind["ma"]
    atr_arr = ind["atr"]
    rsi_arr = ind["rsi"]
    bull_frac_arr = ind["bull_frac_px"]
    bear_frac_arr = ind["bear_frac_px"]

    # Estado de sesiones 1+1: Pre-NY (16:00 anterior - 09:30 NY) y Última NY (09:30 - 16:00 NY)
    cur_ny_hi: Optional[float] = None
    cur_ny_lo: Optional[float] = None
    prev_ny_hi: Optional[float] = None
    prev_ny_lo: Optional[float] = None

    cur_preny_hi: Optional[float] = None
    cur_preny_lo: Optional[float] = None
    prev_preny_hi: Optional[float] = None
    prev_preny_lo: Optional[float] = None

    # Control de rupturas únicas de niveles 1+1 por sesión NY (para BREAKOUT_CONT)
    cont_broke_prev_ny_hi = False
    cont_broke_prev_ny_lo = False
    cont_broke_preny_hi = False
    cont_broke_preny_lo = False
    trades_today = 0

    # Estructura Williams + divergencias RSI
    last_bull_low: Optional[float] = None
    last_bear_high: Optional[float] = None
    bull_base_broken = True
    bear_base_broken = True
    bull_base_swept = True
    bear_base_swept = True
    struct_dir = 0         # +1 = alcista, -1 = bajista (por ruptura de fractal)
    last_base_dir = 0      # +1 = última base alcista, -1 = bajista

    prev_hi_px: Optional[float] = None
    prev_hi_rsi: Optional[float] = None
    active_bear_div = False
    prev_lo_px: Optional[float] = None
    prev_lo_rsi: Optional[float] = None
    active_bull_div = False

    # Posición abierta (1 a la vez)
    pos: Optional[Dict[str, Any]] = None
    trades: List[Trade] = []

    def close_position(exit_px: float, reason: str, bar: Bar) -> None:
        nonlocal pos
        if pos is None:
            return
        d = pos["dir"]
        gross_pts = (exit_px - pos["entry_px"]) if d == "LONG" else (pos["entry_px"] - exit_px)
        net_pts = gross_pts - cfg.spread_pts
        r_val = net_pts / pos["risk_pts"] if pos["risk_pts"] > 0 else 0.0
        trades.append(
            Trade(
                trade_id=len(trades) + 1,
                date_ny=pos["date_ny"],
                entry_time_ny=pos["entry_time_ny"],
                exit_time_ny=bar.dt_ny.strftime("%Y-%m-%d %H:%M"),
                entry_hhmm=pos["entry_hhmm"],
                setup_type=pos["setup_type"],
                direction=d,
                conviction=pos["conviction"],
                entry_price=round(pos["entry_px"], 2),
                initial_stop=round(pos["init_stop"], 2),
                final_stop=round(pos["cur_stop"], 2),
                take_profit=round(pos["tp"], 2) if pos["tp"] is not None else None,
                tp_source=pos["tp_source"],
                exit_price=round(exit_px, 2),
                close_reason=reason,
                risk_pts=round(pos["risk_pts"], 2),
                gross_pts=round(gross_pts, 2),
                net_pts=round(net_pts, 2),
                realized_r=round(r_val, 3),
                mfe_r=round(pos["mfe_r"], 3),
                mae_r=round(pos["mae_r"], 3),
                trailing_moves=pos["trailing_moves"],
                bars_held=bar.idx - pos["entry_idx"],
            )
        )
        pos = None

    def pick_target(direction: str, entry_px: float, atr_v: float, ma_v: float, setup_type: str) -> tuple[Optional[float], str]:
        min_ahead = max(cfg.min_target_atr * atr_v, 1.0)
        cands: List[tuple[float, float, str]] = []

        def add_cand(px: Optional[float], label: str):
            if px is None:
                return
            dist = (px - entry_px) if direction == "LONG" else (entry_px - px)
            if dist >= min_ahead:
                cands.append((dist, px, label))

        if setup_type == "MEAN_REV":
            # En reversión a la media: mínimo/máximo sesión anterior si está en el camino, o MA40 (el primero)
            if direction == "LONG":
                add_cand(prev_ny_lo, "Prev NY L")
                add_cand(prev_preny_lo, "Pre-NY L")
                add_cand(ma_v, f"MA{cfg.ma_len}")
            else:
                add_cand(prev_ny_hi, "Prev NY H")
                add_cand(prev_preny_hi, "Pre-NY H")
                add_cand(ma_v, f"MA{cfg.ma_len}")
            if cands:
                cands.sort(key=lambda x: x[0])
                return cands[0][1], cands[0][2]
            return ma_v, f"MA{cfg.ma_len}"

        if setup_type == "BREAKOUT_CONT" and cfg.breakout_cont_runner_only:
            return None, "TRAILING_RUNNER"

        # Niveles 1+1: Prev NY H/L y Pre-NY H/L
        if direction == "LONG":
            add_cand(prev_preny_hi, "Pre-NY H")
            add_cand(prev_ny_hi, "Prev NY H")
        else:
            add_cand(prev_preny_lo, "Pre-NY L")
            add_cand(prev_ny_lo, "Prev NY L")

        if cands:
            cands.sort(key=lambda x: x[0])
            return cands[0][1], cands[0][2]

        # Si ya estamos en terreno descubierto (arriba de ambos máximos o debajo de ambos mínimos):
        # dejamos correr con Trailing Stop Fractal hasta cierre de NY
        return None, "TRAILING_RUNNER"

    def pick_stop(direction: str, entry_px: float, atr_v: float, is_open_pre_ny: bool) -> float:
        if direction == "LONG":
            has_intact = (
                last_bull_low is not None
                and not bull_base_broken
                and not bull_base_swept
                and last_bull_low < entry_px - 0.5
            )
            sess_lo = prev_preny_lo if is_open_pre_ny else cur_ny_lo
            if has_intact and last_bull_low is not None:
                return last_bull_low
            if sess_lo is not None and sess_lo < entry_px - 0.5:
                return sess_lo
            return entry_px - atr_v
        else:
            has_intact = (
                last_bear_high is not None
                and not bear_base_broken
                and not bear_base_swept
                and last_bear_high > entry_px + 0.5
            )
            sess_hi = prev_preny_hi if is_open_pre_ny else cur_ny_hi
            if has_intact and last_bear_high is not None:
                return last_bear_high
            if sess_hi is not None and sess_hi > entry_px + 0.5:
                return sess_hi
            return entry_px + atr_v

    def try_open(
        setup_type: str,
        direction: str,
        entry_px: float,
        ma_v: float,
        ma_slope: int,
        atr_v: float,
        bar: Bar,
        is_open_pre_ny: bool = False,
    ) -> bool:
        nonlocal pos, trades_today
        if pos is not None:
            return False
        if trades_today >= cfg.max_trades_per_day:
            return False
        if bar.hhmm > cfg.last_entry_hhmm:
            return False
        if cfg.skip_ny_lunch and 1200 <= bar.hhmm < 1400:
            return False

        # Convicción según pendiente MA40
        dir_num = 1 if direction == "LONG" else -1
        conviction = "HIGH" if ma_slope == dir_num else ("NORMAL" if ma_slope == 0 else "LOW")

        if cfg.require_slope_support_all and setup_type in ("OPEN_PRE_NY", "BASE_TREND"):
            if ma_slope == -dir_num:
                return False

        # Stop inicial: Fractal intacto → Mín/Máx de la sesión → ATR respaldo
        stop_px = pick_stop(direction, entry_px, atr_v, is_open_pre_ny)

        risk_pts = abs(entry_px - stop_px)
        if risk_pts < 0.5:
            return False

        tp_px, tp_src = pick_target(direction, entry_px, atr_v, ma_v, setup_type)
        if tp_px is not None and cfg.min_rr > 0:
            reward_pts = abs(tp_px - entry_px)
            if (reward_pts / risk_pts) < cfg.min_rr:
                return False

        pos = {
            "date_ny": bar.date_str,
            "entry_time_ny": bar.dt_ny.strftime("%Y-%m-%d %H:%M"),
            "entry_hhmm": bar.hhmm,
            "entry_idx": bar.idx,
            "setup_type": setup_type,
            "dir": direction,
            "conviction": conviction,
            "entry_px": entry_px,
            "init_stop": stop_px,
            "cur_stop": stop_px,
            "tp": tp_px,
            "tp_source": tp_src,
            "risk_pts": risk_pts,
            "mfe_r": 0.0,
            "mae_r": 0.0,
            "trailing_moves": 0,
        }
        trades_today += 1
        return True

    for i, b in enumerate(bars):
        was_ny = is_ny_bar(bars[i - 1]) if i > 0 else False
        in_ny = is_ny_bar(b)
        ny_just_opened = in_ny and (not was_ny or (i > 0 and b.date_str != bars[i - 1].date_str))
        ny_just_ended = (not in_ny) and was_ny

        # ── Transiciones de sesión (Pre-NY <-> NY) ───────────────────────────
        if ny_just_opened:
            if cur_preny_hi is not None and cur_preny_lo is not None:
                prev_preny_hi = cur_preny_hi
                prev_preny_lo = cur_preny_lo
            cur_preny_hi = None
            cur_preny_lo = None
            # Si hubo cambio de día directo sin velas fuera de NY
            if cur_ny_hi is not None and cur_ny_lo is not None and i > 0 and b.date_str != bars[i - 1].date_str:
                prev_ny_hi = cur_ny_hi
                prev_ny_lo = cur_ny_lo
            cur_ny_hi = b.high
            cur_ny_lo = b.low
            cont_broke_prev_ny_hi = False
            cont_broke_prev_ny_lo = False
            cont_broke_preny_hi = False
            cont_broke_preny_lo = False
            trades_today = 0

            # ── SETUP 1: OPEN_PRE_NY (inmediato a las 09:30 NY usando estado al cierre de 09:15) ─
            if cfg.allow_open_pre_ny and i > 0 and ma_arr[i - 1] is not None and atr_arr[i - 1] is not None:
                prev_b = bars[i - 1]
                prev_ma = ma_arr[i - 1]
                prev_atr = atr_arr[i - 1]
                prev_slope = 0
                if i >= 2 and ma_arr[i - 2] is not None:
                    diff = prev_ma - ma_arr[i - 2]
                    if abs(diff) > cfg.flat_slope_atr * prev_atr:
                        prev_slope = 1 if diff > 0 else -1

                # Setup alcista formado previo a NY (estructura o base alcista arriba de MA40)
                if prev_b.close > prev_ma and (struct_dir == 1 or last_base_dir == 1):
                    try_open("OPEN_PRE_NY", "LONG", b.open, prev_ma, prev_slope, prev_atr, b, is_open_pre_ny=True)
                elif prev_b.close < prev_ma and (struct_dir == -1 or last_base_dir == -1):
                    try_open("OPEN_PRE_NY", "SHORT", b.open, prev_ma, prev_slope, prev_atr, b, is_open_pre_ny=True)

        elif in_ny:
            cur_ny_hi = b.high if cur_ny_hi is None else max(cur_ny_hi, b.high)
            cur_ny_lo = b.low if cur_ny_lo is None else min(cur_ny_lo, b.low)
        else:
            if ny_just_ended and cur_ny_hi is not None and cur_ny_lo is not None:
                prev_ny_hi = cur_ny_hi
                prev_ny_lo = cur_ny_lo
                cur_ny_hi = None
                cur_ny_lo = None
                cur_preny_hi = b.high
                cur_preny_lo = b.low
            else:
                cur_preny_hi = b.high if cur_preny_hi is None else max(cur_preny_hi, b.high)
                cur_preny_lo = b.low if cur_preny_lo is None else min(cur_preny_lo, b.low)

        # ── Gestión intravela de posición abierta (MFE/MAE, SL/Trailing, TP) ─
        if pos is not None:
            d = pos["dir"]
            if d == "LONG":
                fav = (b.high - pos["entry_px"]) / pos["risk_pts"]
                adv = (b.low - pos["entry_px"]) / pos["risk_pts"]
                pos["mfe_r"] = max(pos["mfe_r"], fav)
                pos["mae_r"] = min(pos["mae_r"], adv)
                # Regla conservadora: si ambos SL y TP se tocan en la misma vela, SL primero
                if b.low <= pos["cur_stop"]:
                    reason = "TRAILING_STOP" if pos["trailing_moves"] > 0 else "STOP_LOSS"
                    close_position(pos["cur_stop"], reason, b)
                elif pos["tp"] is not None and b.high >= pos["tp"]:
                    close_position(pos["tp"], "TAKE_PROFIT", b)
            else:
                fav = (pos["entry_px"] - b.low) / pos["risk_pts"]
                adv = (pos["entry_px"] - b.high) / pos["risk_pts"]
                pos["mfe_r"] = max(pos["mfe_r"], fav)
                pos["mae_r"] = min(pos["mae_r"], adv)
                if b.high >= pos["cur_stop"]:
                    reason = "TRAILING_STOP" if pos["trailing_moves"] > 0 else "STOP_LOSS"
                    close_position(pos["cur_stop"], reason, b)
                elif pos["tp"] is not None and b.low <= pos["tp"]:
                    close_position(pos["tp"], "TAKE_PROFIT", b)

        # ── Cálculos al cierre de la vela i (Cero look-ahead) ────────────────
        ma_v = ma_arr[i]
        atr_v = atr_arr[i]
        rsi_v = rsi_arr[i]
        if ma_v is None or atr_v is None or rsi_v is None:
            continue

        ma_slope = 0
        if i > 0 and ma_arr[i - 1] is not None:
            mdiff = ma_v - ma_arr[i - 1]
            if abs(mdiff) > cfg.flat_slope_atr * atr_v:
                ma_slope = 1 if mdiff > 0 else -1

        # 0) Barrido por mecha o cierre: invalida fractal previo como base intacta para SL
        if last_bull_low is not None and b.low < last_bull_low:
            bull_base_swept = True
        if last_bear_high is not None and b.high > last_bear_high:
            bear_base_swept = True

        # 1) Ruptura de fractales (define estructura alcista / bajista)
        bull_brk_evt = False
        bear_brk_evt = False
        if not bear_base_broken and last_bear_high is not None and b.close > last_bear_high:
            bull_brk_evt = True
            bear_base_broken = True
            bear_base_swept = True
            struct_dir = 1
        if not bull_base_broken and last_bull_low is not None and b.close < last_bull_low:
            bear_brk_evt = True
            bull_base_broken = True
            bull_base_swept = True
            struct_dir = -1

        # 2) Limpiar divergencias cuando el precio alcanza la MA40
        if b.close <= ma_v:
            active_bear_div = False
        if b.close >= ma_v:
            active_bull_div = False

        # Ventana reciente OB / OS
        lo_win = max(0, i - cfg.rsi_ext_lookback + 1)
        win_rsis = [x for x in rsi_arr[lo_win : i + 1] if x is not None]
        recent_ob = (max(win_rsis) >= cfg.rsi_ob if win_rsis else False) or (
            prev_hi_rsi is not None and prev_hi_rsi >= cfg.rsi_ob
        )
        recent_os = (min(win_rsis) <= cfg.rsi_os if win_rsis else False) or (
            prev_lo_rsi is not None and prev_lo_rsi <= cfg.rsi_os
        )

        # 3) Confirmación de nuevos fractales (5ta vela cerrada) + divergencias
        is_bull_f = bull_frac_arr[i] is not None
        is_bear_f = bear_frac_arr[i] is not None
        piv_rsi = rsi_arr[i - 2] if i >= 2 else rsi_v

        if is_bear_f and bear_frac_arr[i] is not None and piv_rsi is not None:
            px_h = bear_frac_arr[i]
            if (
                prev_hi_px is not None
                and prev_hi_rsi is not None
                and px_h >= prev_hi_px
                and piv_rsi < prev_hi_rsi
                and prev_hi_rsi >= cfg.div_min_hi_rsi
                and b.close > ma_v
            ):
                active_bear_div = True
            prev_hi_px = px_h
            prev_hi_rsi = piv_rsi
            last_bear_high = px_h
            bear_base_broken = False
            bear_base_swept = False
            last_base_dir = -1

        if is_bull_f and bull_frac_arr[i] is not None and piv_rsi is not None:
            px_l = bull_frac_arr[i]
            if (
                prev_lo_px is not None
                and prev_lo_rsi is not None
                and px_l <= prev_lo_px
                and piv_rsi > prev_lo_rsi
                and prev_lo_rsi <= cfg.div_max_lo_rsi
                and b.close < ma_v
            ):
                active_bull_div = True
            prev_lo_px = px_l
            prev_lo_rsi = piv_rsi
            last_bull_low = px_l
            bull_base_broken = False
            bull_base_swept = False
            last_base_dir = 1

        # ── Actualizar Trailing Stop Fractal y Salida por Cambio de Régimen Mean Rev ─
        if pos is not None and in_ny:
            if pos["dir"] == "LONG":
                # Cambio de régimen a reversión bajista (OB + div bajista + cierre fractal contrario)
                if is_bear_f and recent_ob and active_bear_div and b.close > ma_v:
                    close_position(b.close, "MEAN_REV_EXIT", b)
                elif is_bull_f and last_bull_low is not None and last_bull_low > pos["cur_stop"] and last_bull_low < b.close:
                    pos["cur_stop"] = last_bull_low
                    pos["trailing_moves"] += 1
            else:
                if is_bull_f and recent_os and active_bull_div and b.close < ma_v:
                    close_position(b.close, "MEAN_REV_EXIT", b)
                elif is_bear_f and last_bear_high is not None and last_bear_high < pos["cur_stop"] and last_bear_high > b.close:
                    pos["cur_stop"] = last_bear_high
                    pos["trailing_moves"] += 1

        # ── Cierre obligatorio al cierre de la sesión NY (EOD) ───────────────
        if is_last_ny_bar_of_day(bars, i):
            if pos is not None:
                close_position(b.close, "NY_EOD_CLOSE", b)
            continue

        # ── Evaluación de nuevas entradas (solo dentro de NY y si estamos flat) ─
        if not in_ny or pos is not None:
            continue

        # SETUP 3: REVERSIÓN A LA MEDIA (ruptura de fractal contrario tras OB/OS + divergencia)
        if cfg.allow_mean_rev:
            if bull_brk_evt and b.close < ma_v and recent_os and active_bull_div:
                if try_open("MEAN_REV", "LONG", b.close, ma_v, ma_slope, atr_v, b):
                    continue
            if bear_brk_evt and b.close > ma_v and recent_ob and active_bear_div:
                if try_open("MEAN_REV", "SHORT", b.close, ma_v, ma_slope, atr_v, b):
                    continue

        # SETUP 4: RE-ENTRADA POR CONTINUACIÓN (cierre arriba de H previo o debajo de L previo + MA40 y pendiente apoyan)
        if cfg.allow_breakout_cont:
            bull_lvl_break = False
            if prev_preny_hi is not None and not cont_broke_preny_hi and b.close > prev_preny_hi:
                cont_broke_preny_hi = True
                bull_lvl_break = True
            if prev_ny_hi is not None and not cont_broke_prev_ny_hi and b.close > prev_ny_hi:
                cont_broke_prev_ny_hi = True
                bull_lvl_break = True

            bear_lvl_break = False
            if prev_preny_lo is not None and not cont_broke_preny_lo and b.close < prev_preny_lo:
                cont_broke_preny_lo = True
                bear_lvl_break = True
            if prev_ny_lo is not None and not cont_broke_prev_ny_lo and b.close < prev_ny_lo:
                cont_broke_prev_ny_lo = True
                bear_lvl_break = True

            if bull_lvl_break and struct_dir == 1 and b.close > ma_v and ma_slope == 1:
                if try_open("BREAKOUT_CONT", "LONG", b.close, ma_v, ma_slope, atr_v, b):
                    continue
            if bear_lvl_break and struct_dir == -1 and b.close < ma_v and ma_slope == -1:
                if try_open("BREAKOUT_CONT", "SHORT", b.close, ma_v, ma_slope, atr_v, b):
                    continue

        # SETUP 2: BASE TENDENCIAL (cierre 5ta vela formando base del lado correcto de MA40)
        if is_bull_f and b.close > ma_v:
            try_open("BASE_TREND", "LONG", b.close, ma_v, ma_slope, atr_v, b)
        elif is_bear_f and b.close < ma_v:
            try_open("BASE_TREND", "SHORT", b.close, ma_v, ma_slope, atr_v, b)

    # Cierre de seguridad si quedara algo al final del dataset
    if pos is not None:
        close_position(bars[-1].close, "NY_EOD_CLOSE", bars[-1])

    # ── Métricas Cuantitativas Completas ─────────────────────────────────────
    metrics = summarize_trades(trades, cfg)
    return {
        "config": asdict(cfg),
        "parity": verify_parity_with_tv(bars, ind),
        "metrics": metrics,
        "trades": [asdict(t) for t in trades],
    }


def summarize_trades(trades: List[Trade], cfg: StrategyConfig) -> Dict[str, Any]:
    n = len(trades)
    if n == 0:
        return {"total_trades": 0}

    wins = [t for t in trades if t.realized_r > 0]
    losses = [t for t in trades if t.realized_r <= 0]
    gross_win_r = sum(t.realized_r for t in wins)
    gross_loss_r = abs(sum(t.realized_r for t in losses))
    net_r = sum(t.realized_r for t in trades)
    net_pts = sum(t.net_pts for t in trades)
    pf = round(gross_win_r / gross_loss_r, 2) if gross_loss_r > 0 else float("inf")

    # Curva de equity en R y Max Drawdown en R
    eq = 0.0
    peak = 0.0
    max_dd_r = 0.0
    for t in trades:
        eq += t.realized_r
        if eq > peak:
            peak = eq
        dd = peak - eq
        if dd > max_dd_r:
            max_dd_r = dd

    def group_stats(key_fn):
        buckets: Dict[str, List[Trade]] = {}
        for t in trades:
            k = key_fn(t)
            buckets.setdefault(k, []).append(t)
        out = {}
        for k, arr in sorted(buckets.items()):
            w = sum(1 for x in arr if x.realized_r > 0)
            nr = sum(x.realized_r for x in arr)
            out[k] = {
                "count": len(arr),
                "win_rate_pct": round(100.0 * w / len(arr), 1),
                "net_r": round(nr, 2),
                "avg_r": round(nr / len(arr), 2),
                "avg_mfe_r": round(sum(x.mfe_r for x in arr) / len(arr), 2),
            }
        return out

    return {
        "total_trades": n,
        "wins": len(wins),
        "losses": len(losses),
        "win_rate_pct": round(100.0 * len(wins) / n, 1),
        "net_r": round(net_r, 2),
        "expectancy_r": round(net_r / n, 3),
        "profit_factor": pf,
        "net_pts": round(net_pts, 2),
        "net_usd_at_100_per_r": round(net_r * cfg.risk_usd, 2),
        "max_dd_r": round(max_dd_r, 2),
        "avg_mfe_r": round(sum(t.mfe_r for t in trades) / n, 2),
        "avg_mae_r": round(sum(t.mae_r for t in trades) / n, 2),
        "by_setup": group_stats(lambda t: t.setup_type),
        "by_direction": group_stats(lambda t: t.direction),
        "by_conviction": group_stats(lambda t: t.conviction),
        "by_close_reason": group_stats(lambda t: t.close_reason),
        "by_ny_hour": group_stats(lambda t: f"{t.entry_hhmm // 100:02d}:00 NY"),
    }


def main():
    csv_path = Path("/home/antigravity/acardenasfx-lab/us500-mini-desk/data/PEPPERSTONE_US500_15m.csv")
    bars = load_csv(csv_path)
    ny_days = sorted({b.date_str for b in bars if is_ny_bar(b)})
    print(f"Dataset cargado: {len(bars)} velas 15m · {len(ny_days)} sesiones NY ({ny_days[0]} → {ny_days[-1]})")

    variants = [
        StrategyConfig(name="V1 · Base Exacta (1+1 TP + Trailing)", min_rr=0.6),
        StrategyConfig(name="V2 · Continuación Runner (Trailing puro en BREAKOUT_CONT)", min_rr=0.6, breakout_cont_runner_only=True),
        StrategyConfig(name="V3 · Pendiente Estricta (no operar contra pendiente MA40)", min_rr=0.6, require_slope_support_all=True),
        StrategyConfig(name="V4 · Filtro R:R ≥ 1.0 + Pendiente Estricta + Runner", min_rr=1.0, require_slope_support_all=True, breakout_cont_runner_only=True),
        StrategyConfig(name="V5 · V4 + Evitar NY Lunch (12:00–13:59 NY) [Hipótesis]", min_rr=1.0, require_slope_support_all=True, breakout_cont_runner_only=True, skip_ny_lunch=True),
    ]

    results = []
    for idx, cfg in enumerate(variants):
        res = run_backtest(bars, cfg)
        results.append(res)
        if idx == 0:
            print("\n=== PARIDAD 1:1 PYTHON vs COLUMNAS TRADINGVIEW DEL CSV ===")
            print(json.dumps(res["parity"], indent=2))
        m = res["metrics"]
        print(f"\n--- {cfg.name} ---")
        print(
            f"Trades: {m['total_trades']} | WinRate: {m['win_rate_pct']}% | Net R: {m['net_r']:+.2f}R "
            f"| Exp: {m['expectancy_r']:+.3f}R | PF: {m['profit_factor']} | MaxDD: {m['max_dd_r']:.2f}R "
            f"| Net Pts: {m['net_pts']:+.1f} | Avg MFE: {m['avg_mfe_r']:.2f}R"
        )
        print("  Por Setup:     ", m["by_setup"])
        print("  Por Dirección: ", m["by_direction"])
        print("  Por Convicción:", m["by_conviction"])
        print("  Por Cierre:    ", m["by_close_reason"])
        print("  Por Hora NY:   ", m["by_ny_hour"])

    out_path = Path("/home/antigravity/acardenasfx-lab/us500-mini-desk/backtest/backtest_results.json")
    out_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"\nResultados completos guardados en {out_path}")

    # Imprimir detalle de trades de V1 y mejor variante
    best = max(results, key=lambda r: r["metrics"].get("net_r", -999))
    print(f"\n=== DETALLE DE TRADES · MEJOR VARIANTE: {best['config']['name']} ===")
    for t in best["trades"]:
        print(
            f"#{t['trade_id']:02d} {t['entry_time_ny']} → {t['exit_time_ny'][11:]} | "
            f"{t['setup_type']:13s} {t['direction']:5s} [{t['conviction']:6s}] | "
            f"E:{t['entry_price']:.1f} SL:{t['initial_stop']:.1f} TP:{str(t['take_profit']):>6s} ({t['tp_source']}) "
            f"→ Out:{t['exit_price']:.1f} [{t['close_reason']:13s}] | R:{t['realized_r']:+.2f}R (MFE {t['mfe_r']:.2f}R)"
        )


if __name__ == "__main__":
    main()
