#!/usr/bin/env python3
"""
Backtest Multianual (2024-2026) de Robustez Institucional · TD Master v2.1 (S1 + S3)
sobre velas M15 reales de FxPro MT5 (#USSPX500 · 4 archivos).
"""

import csv
import datetime
import math
from typing import List
from zoneinfo import ZoneInfo

from fxpro_td_master_v2_1_backtest import (
    Bar,
    FXPRO_TZ,
    NY_TZ,
    Trade,
    compute_indicators,
    run_backtest,
    summarize_groups,
)

MULTI_FILES = [
    "/home/antigravity/upload/5926f6e0-a3ba-48e1-86f2-899d140641f7/USSPX500_M15_2024_2026_parte1.csv",
    "/home/antigravity/upload/5926f6e0-a3ba-48e1-86f2-899d140641f7/USSPX500_M15_2024_2026_parte2.csv",
    "/home/antigravity/upload/5926f6e0-a3ba-48e1-86f2-899d140641f7/USSPX500_M15_2024_2026_parte3.csv",
    "/home/antigravity/upload/5926f6e0-a3ba-48e1-86f2-899d140641f7/USSPX500_M15_2024_2026_parte4.csv",
]


def load_multi_bars() -> List[Bar]:
    raw = []
    seen = set()
    for path in MULTI_FILES:
        cnt = 0
        first_k = last_k = ""
        with open(path, encoding="utf-8-sig", errors="replace") as f:
            for row in csv.DictReader(f, delimiter="\t"):
                key = row["<DATE>"] + " " + row["<TIME>"]
                if not first_k:
                    first_k = key
                last_k = key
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
                cnt += 1
        print(f"  File {path.split('/')[-1]}: {cnt} unique bars ({first_k} -> {last_k})")
    raw.sort(key=lambda x: x[0])
    return [Bar(i, *r) for i, r in enumerate(raw)]


def t_stat_expectancy(values: List[float]):
    n = len(values)
    if n < 2:
        return 0.0, 0.0, 0.0
    mean = sum(values) / n
    var = sum((v - mean) ** 2 for v in values) / (n - 1)
    std = math.sqrt(var)
    t = mean / (std / math.sqrt(n)) if std > 0 else 0.0
    # Normal approx 2-sided p-value (exact enough for n > 100)
    p = math.erfc(abs(t) / math.sqrt(2.0))
    return mean, t, p


def yearly_metrics(trades: List[Trade], initial_cap=10000.0):
    by_yr = {}
    for t in trades:
        yr = t.entry_dt_ny.year
        by_yr.setdefault(yr, []).append(t)
    rows = []
    for yr in sorted(by_yr.keys()):
        items = by_yr[yr]
        n = len(items)
        w = sum(1 for t in items if t.pnl_usd > 0)
        gw = sum(t.pnl_usd for t in items if t.pnl_usd > 0)
        gl = abs(sum(t.pnl_usd for t in items if t.pnl_usd <= 0))
        pf = gw / gl if gl > 0 else 9.99
        net_pts = sum(t.pnl_pts_net for t in items)
        net_usd = sum(t.pnl_usd for t in items)
        avg_r = sum(t.r_mult for t in items) / n
        # Yearly DD
        eq = initial_cap
        pk = initial_cap
        mdd = 0.0
        for t in items:
            eq += t.pnl_usd
            if eq > pk:
                pk = eq
            mdd = max(mdd, pk - eq)
        rows.append((yr, n, w, round(w / n * 100, 2), round(pf, 3), round(net_pts, 1), round(net_usd, 2), round(mdd, 2), round(net_usd / mdd, 2) if mdd > 0 else 0.0, round(avg_r, 3)))
    return rows


def main():
    print("=== CARGA DE DATOS FXPRO MT5 #USSPX500 (2024-2026) ===")
    bars = load_multi_bars()
    spreads = [b.spread_pts for b in bars]
    bh_pts = bars[-1].close - bars[0].open
    print(f"Total barras M15: {len(bars):,} | Rango NY: {bars[0].dt_ny:%Y-%m-%d %H:%M ET} -> {bars[-1].dt_ny:%Y-%m-%d %H:%M ET}")
    print(f"Spread real FxPro: min={min(spreads):.2f}, max={max(spreads):.2f}, media={sum(spreads)/len(spreads):.2f} pts | Buy&Hold: {bh_pts:+.1f} pts ({bars[0].open:.1f} -> {bars[-1].close:.1f})\n")

    sma, rsi, piv_low, piv_high = compute_indicators(bars)

    scenarios = [
        ("A. TD Master v2.1 (S1+S3) · FxPro Spread REAL + 0.25 slip (1L)", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("B. STRESS TEST · S1+S3 · FxPro Spread REAL + 0.75 slip (1L)", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.75, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("C. Comparativa · S1+S2+S3 · FxPro Spread REAL + 0.25 slip (1L)", dict(enable_s1=True, enable_s2=True, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=10000.0, sizing_mode="FIXED", fixed_lots=1.0)),
        ("D. Cuenta $950 · Riesgo 1% (1R) · FxPro Spread REAL + 0.25 slip", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=950.0, sizing_mode="RISK_PCT", risk_pct=1.0)),
        ("E. Cuenta $950 · Lote Fijo 0.10L · FxPro Spread REAL + 0.25 slip", dict(enable_s1=True, enable_s2=False, enable_s3=True, use_real_spread=True, extra_slippage_pts=0.25, initial_capital=950.0, sizing_mode="FIXED", fixed_lots=0.10)),
    ]

    res_a = None
    for name, kwargs in scenarios:
        r = run_backtest(bars, sma, rsi, piv_low, piv_high, **kwargs)
        if name.startswith("A."):
            res_a = r
        print(f"=== {name} ===")
        print(f"  Trades: {r['total']} ({r['wins']}W/{r['losses']}L) | WR: {r['wr_pct']}% | PF: {r['pf']} | Net: {r['net_pts']:+.1f} pts ({r['net_usd']:+.2f} USD, {r['return_pct']:+.2f}%)")
        print(f"  MaxDD: ${r['max_dd_usd']:.2f} ({r['max_dd_pct']}%) | Ret/DD: {r['ret_over_dd']}x | Avg R: {r['avg_r']:+.3f}R | Rachas: +{r['best_streak']}W / -{r['worst_streak']}L | Equity: ${r['final_equity']:.2f}\n")

    ta = res_a["trades_list"]
    mean_pts, t_pts, p_pts = t_stat_expectancy([t.pnl_pts_net for t in ta])
    mean_r, t_r, p_r = t_stat_expectancy([t.r_mult for t in ta])
    print(f"=== SIGNIFICANCIA ESTADÍSTICA (Escenario A · N={len(ta)}) ===")
    print(f"  Expectativa Puntos: {mean_pts:+.2f} pts/trade | t-stat = {t_pts:.2f} | p-value = {p_pts:.6f}")
    print(f"  Expectativa en R  : {mean_r:+.3f}R/trade   | t-stat = {t_r:.2f} | p-value = {p_r:.6f}\n")

    print("=== DESGLOSE ANUAL (2024 vs 2025 vs 2026 · Escenario A) ===")
    for row in yearly_metrics(ta):
        print(f"  {row[0]}: {row[1]:3d} tr | WR {row[3]:5.2f}% | PF {row[4]:5.3f} | Net {row[5]:+8.1f} pts | MaxDD ${row[7]:6.2f} | Ret/DD {row[8]:5.2f}x | Avg {row[9]:+.3f}R")

    print("\n=== CONSISTENCIA MENSUAL (36 MESES · Escenario A) ===")
    months = summarize_groups(ta, lambda t: t.entry_dt_ny.strftime("%Y-%m"))
    pos_m = sum(1 for m in months if m[5] > 0)
    worst_m = min(months, key=lambda x: x[5])
    best_m = max(months, key=lambda x: x[5])
    print(f"  Meses positivos: {pos_m}/{len(months)} ({pos_m/len(months)*100:.1f}%) | Mejor mes: {best_m[0]} ({best_m[5]:+.1f} pts) | Peor mes: {worst_m[0]} ({worst_m[5]:+.1f} pts)")
    for yr in ["2024", "2025", "2026"]:
        ym = [m for m in months if m[0].startswith(yr)]
        yp = sum(1 for m in ym if m[5] > 0)
        line = " | ".join(f"{m[0][5:]}:{m[5]:+5.0f}" for m in ym)
        print(f"  {yr} ({yp:2d}/{len(ym)} pos): {line}")

    print("\n=== POR MOTOR (S1 vs S3 · 3 AÑOS) ===")
    for row in summarize_groups(ta, lambda t: f"S{t.setup_num}"):
        print(f"  {row[0]}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n=== POR SUB-SETUP (3 AÑOS) ===")
    for row in summarize_groups(ta, lambda t: t.setup):
        print(f"  {row[0]:22s}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n=== POR DIRECCIÓN (3 AÑOS) ===")
    for row in summarize_groups(ta, lambda t: t.direction):
        print(f"  {row[0]:6s}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n=== POR FRANJA HORARIA NY (3 AÑOS) ===")
    def hr_bucket(t: Trade):
        m = t.entry_dt_ny.hour * 60 + t.entry_dt_ny.minute
        if m < 10 * 60 + 30:
            return "1) 09:30-10:30 ET"
        if m < 11 * 60 + 30:
            return "2) 10:30-11:30 ET"
        return "3) 11:30-12:30 ET"
    for row in summarize_groups(ta, hr_bucket):
        print(f"  {row[0]}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n=== POR TAMAÑO DE STOP LOSS (3 AÑOS) ===")
    def sl_bucket(t: Trade):
        if t.sl_pts < 15:
            return "1) SL 8-15 pts"
        if t.sl_pts < 30:
            return "2) SL 15-30 pts"
        return "3) SL 30-50 pts"
    for row in summarize_groups(ta, sl_bucket):
        print(f"  {row[0]}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")

    print("\n=== POR MOTIVO DE CIERRE (3 AÑOS) ===")
    for row in summarize_groups(ta, lambda t: t.close_reason):
        print(f"  {row[0]:18s}: {row[1]:4d} tr | WR {row[3]:5.1f}% | PF {row[4]:4.2f} | Net {row[5]:+8.1f} pts | Avg {row[6]:+5.2f}R")


if __name__ == "__main__":
    main()
