import {
  HeadQuantFinding,
  HeadQuantReport,
  QuantBucketStats,
  Us500ClosedTrade,
} from '../types/us500.js';

const BASELINE_REF = {
  label: 'Backtest Oficial 26m FxPro #USSPX500 (2024–2026 · 09:30–11:30 · minRr 0.50)',
  trades: 480,
  winRatePct: 52.5,
  profitFactor: 1.4,
  netPts: 1537.4,
  maxDdPct: 2.55,
  returnOverDd: 5.87,
};

const TARGET_SAMPLE_SIZE = 50;

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function calcBucket(key: string, label: string, trades: Us500ClosedTrade[]): QuantBucketStats {
  const count = trades.length;
  if (count === 0) {
    return {
      key,
      label,
      trades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      netPts: 0,
      netUsd: 0,
      profitFactor: 0,
      avgR: 0,
      avgSlPts: 0,
      avgMfePts: 0,
      avgMaePts: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let grossWinUsd = 0;
  let grossLossUsd = 0;
  let netPts = 0;
  let netUsd = 0;
  let sumR = 0;
  let sumSl = 0;
  let sumMfe = 0;
  let sumMae = 0;

  for (const t of trades) {
    if (t.pnlUsd > 0) {
      wins += 1;
      grossWinUsd += t.pnlUsd;
    } else if (t.pnlUsd < 0) {
      losses += 1;
      grossLossUsd += Math.abs(t.pnlUsd);
    }
    netPts += t.pnlPts;
    netUsd += t.pnlUsd;
    sumR += t.rMultiple;
    sumSl += t.slPts;
    sumMfe += t.mfePts;
    sumMae += t.maePts;
  }

  const pf =
    grossLossUsd > 0
      ? grossWinUsd / grossLossUsd
      : grossWinUsd > 0
        ? 9.99
        : 0;

  return {
    key,
    label,
    trades: count,
    wins,
    losses,
    winRatePct: round2((wins / count) * 100),
    netPts: round2(netPts),
    netUsd: round2(netUsd),
    profitFactor: round2(pf),
    avgR: round2(sumR / count),
    avgSlPts: round2(sumSl / count),
    avgMfePts: round2(sumMfe / count),
    avgMaePts: round2(sumMae / count),
  };
}

function groupBy(
  trades: Us500ClosedTrade[],
  keyFn: (t: Us500ClosedTrade) => { key: string; label: string },
): QuantBucketStats[] {
  const map = new Map<string, { label: string; items: Us500ClosedTrade[] }>();
  for (const t of trades) {
    const { key, label } = keyFn(t);
    const entry = map.get(key) ?? { label, items: [] };
    entry.items.push(t);
    map.set(key, entry);
  }
  return Array.from(map.entries())
    .map(([key, val]) => calcBucket(key, val.label, val.items))
    .sort((a, b) => b.trades - a.trades || b.netUsd - a.netUsd);
}

function getHourBucket(hourEt: string): { key: string; label: string } {
  const match = /^(\d{2}):(\d{2})/.exec(hourEt || '');
  if (!match) return { key: 'OTHER', label: 'Otro horario' };
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  const mins = hh * 60 + mm;
  if (mins >= 9 * 60 + 25 && mins < 10 * 60 + 30) {
    return { key: '0930_1030', label: '09:30–10:30 ET (Apertura)' };
  }
  if (mins >= 10 * 60 + 30 && mins < 11 * 60 + 30) {
    return { key: '1030_1130', label: '10:30–11:30 ET (Media mañana)' };
  }
  if (mins >= 11 * 60 + 30 && mins <= 12 * 60 + 45) {
    return { key: '1130_1230', label: '11:30–12:30 ET (Cierre ventana)' };
  }
  return { key: 'OUT_OF_WIN', label: `${hourEt} ET (Fuera ventana)` };
}

function getSlBucket(slPts: number): { key: string; label: string } {
  if (slPts < 15) return { key: 'SL_8_15', label: 'SL Corto (8–15 pts)' };
  if (slPts < 30) return { key: 'SL_15_30', label: 'SL Medio (15–30 pts)' };
  return { key: 'SL_30_50', label: 'SL Amplio (30–50 pts)' };
}

/**
 * Agente US500 Head Quant (Observador y Optimizador Cuantitativo).
 * Especializado 100% en TD Master v2.1 (S1 + S3) sobre US500 15m.
 * Detecta fugas de ventaja por setup, dirección, hora NY, tamaño de SL y tipo de salida,
 * manteniendo disciplina estadística (avisa si N < 50 antes de recomendar cambios permanentes).
 */
export function buildHeadQuantReport(
  allTrades: Us500ClosedTrade[],
  initialCapital: number,
  scope: 'ALL' | 'TV_LIVE' | 'SIM' = 'ALL',
  aiNarrative: string | null = null,
  aiModel: string | null = null,
): HeadQuantReport {
  const trades =
    scope === 'ALL'
      ? allTrades
      : allTrades.filter((t) => t.origin === scope);

  const ordered = [...trades].sort(
    (a, b) => new Date(a.exitTime).getTime() - new Date(b.exitTime).getTime(),
  );

  let equity = initialCapital;
  let peakEquity = initialCapital;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  let wins = 0;
  let losses = 0;
  let grossWinUsd = 0;
  let grossLossUsd = 0;
  let sumWinPts = 0;
  let sumLossPts = 0;
  let netPts = 0;
  let netUsd = 0;
  let sumR = 0;
  let sumMfe = 0;
  let sumMae = 0;
  let curWinStreak = 0;
  let curLossStreak = 0;
  let bestStreak = 0;
  let worstStreak = 0;

  for (const t of ordered) {
    equity += t.pnlUsd;
    if (equity > peakEquity) peakEquity = equity;
    const ddUsd = peakEquity - equity;
    const ddPct = peakEquity > 0 ? (ddUsd / peakEquity) * 100 : 0;
    if (ddUsd > maxDdUsd) maxDdUsd = ddUsd;
    if (ddPct > maxDdPct) maxDdPct = ddPct;

    netPts += t.pnlPts;
    netUsd += t.pnlUsd;
    sumR += t.rMultiple;
    sumMfe += t.mfePts;
    sumMae += t.maePts;

    if (t.pnlUsd > 0) {
      wins += 1;
      grossWinUsd += t.pnlUsd;
      sumWinPts += t.pnlPts;
      curWinStreak += 1;
      curLossStreak = 0;
      if (curWinStreak > bestStreak) bestStreak = curWinStreak;
    } else if (t.pnlUsd < 0) {
      losses += 1;
      grossLossUsd += Math.abs(t.pnlUsd);
      sumLossPts += Math.abs(t.pnlPts);
      curLossStreak += 1;
      curWinStreak = 0;
      if (curLossStreak > worstStreak) worstStreak = curLossStreak;
    }
  }

  const n = ordered.length;
  const pf =
    grossLossUsd > 0
      ? grossWinUsd / grossLossUsd
      : grossWinUsd > 0
        ? 9.99
        : 0;
  const avgMfe = n > 0 ? sumMfe / n : 0;
  const avgMae = n > 0 ? sumMae / n : 0;
  const mfeCapture = avgMfe > 0 && n > 0 ? Math.max(0, Math.min(100, ((netPts / n) / avgMfe) * 100)) : 0;

  const sampleStatus: HeadQuantReport['sampleStatus'] =
    n >= TARGET_SAMPLE_SIZE ? 'STATISTICALLY_VALID' : n >= 15 ? 'EMERGING' : 'SEEDING';

  const byFamily = groupBy(ordered, (t) => ({
    key: t.setupFamily,
    label: t.setupFamily === 'S1' ? 'Setup 1 · Tendencia / Base 5ta Vela' : 'Setup 3 · Reversión a SMA 40',
  }));
  const bySetup = groupBy(ordered, (t) => ({ key: t.setup, label: t.setup }));
  const byDirection = groupBy(ordered, (t) => ({
    key: t.direction,
    label: t.direction === 'LONG' ? 'Largos (BUY)' : 'Cortos (SELL)',
  }));
  const byHourEt = groupBy(ordered, (t) => getHourBucket(t.entryHourEt));
  const bySlBucket = groupBy(ordered, (t) => getSlBucket(t.slPts));
  const byCloseReason = groupBy(ordered, (t) => ({ key: t.closeReason, label: t.closeReason }));

  const findings: HeadQuantFinding[] = [];

  if (n < 15) {
    findings.push({
      severity: 'WATCH',
      category: 'RISK',
      title: `Fase de recolección de muestra (${n}/${TARGET_SAMPLE_SIZE} trades)`,
      detail:
        'Aún hay pocos trades registrados en vivo para modificar parámetros de TD Master v2.1 sin riesgo de sobreajuste.',
      suggestedAction:
        'Mantener intactos los parámetros campeones (S1+S3, 09:30–11:30 ET, minRrPreNY 0.50, SL 8–50 pts) hasta superar 50 trades cerrados.',
    });
  } else {
    if (pf >= 1.35) {
      findings.push({
        severity: 'STRENGTH',
        category: 'RISK',
        title: `Ventaja viva alineada con el backtest 26m (PF ${round2(pf)})`,
        detail: `Con ${n} trades cerrados, la expectativa media es ${round2(netPts / n)} pts/trade (${round2(sumR / n)}R) y el MaxDD se mantiene en ${round2(maxDdPct)}%.`,
        suggestedAction:
          'Conservar reglas actuales y evaluar escalar gradualmente el lote fijo o el riesgo % si el DD sigue < 4%.',
      });
    } else if (pf < 1.1) {
      findings.push({
        severity: 'ACTION',
        category: 'RISK',
        title: `Desviación frente al benchmark histórico 26m (PF ${round2(pf)} vs 1.40)`,
        detail: `El rendimiento real está por debajo del backtest de 26 meses en FxPro #USSPX500. Revisar slippage en apertura NY y divergencia entre S1 y S3.`,
        suggestedAction:
          'Auditar si las pérdidas se concentran en una franja horaria específica o en S1_BASE_TP antes de tocar el motor.',
      });
    }
  }

  for (const fam of byFamily) {
    if (fam.trades >= 5 && fam.profitFactor < 0.95) {
      findings.push({
        severity: 'ACTION',
        category: 'SETUP',
        title: `${fam.key} está drenando PnL (${fam.netPts >= 0 ? '+' : ''}${fam.netPts} pts · PF ${fam.profitFactor})`,
        detail: `${fam.label} suma ${fam.trades} trades con WR ${fam.winRatePct}% y promedio ${fam.avgR}R.`,
        suggestedAction:
          fam.key === 'S3'
            ? 'Verificar si subir s3MinRrTarget de 1.0 a 1.25 mejora la selección de reversiones hacia SMA 40.'
            : 'Evaluar subir minRrPreNY de 0.50 a 1.25 si S1_BASE_TP concentra pérdidas (en 26m redujo el DD a $199).',
      });
    } else if (fam.trades >= 5 && fam.profitFactor >= 1.6) {
      findings.push({
        severity: 'STRENGTH',
        category: 'SETUP',
        title: `${fam.key} lidera la rentabilidad (PF ${fam.profitFactor} · WR ${fam.winRatePct}%)`,
        detail: `${fam.label} aporta ${fam.netPts >= 0 ? '+' : ''}${fam.netPts} pts (${fam.netUsd >= 0 ? '+' : ''}$${fam.netUsd}).`,
        suggestedAction: 'Mantener este motor exactamente con su configuración actual.',
      });
    }
  }

  for (const hr of byHourEt) {
    if (hr.trades >= 5 && hr.profitFactor < 0.9) {
      findings.push({
        severity: 'WATCH',
        category: 'SESSION_HOUR',
        title: `Franja horaria débil detectada: ${hr.label}`,
        detail: `${hr.trades} trades en esta hora con PF ${hr.profitFactor} y ${hr.netPts} pts.`,
        suggestedAction:
          hr.key === '1130_1230'
            ? 'Probar en backtest acortar entrySession de 0930-1230 a 0930-1130 cuando se alcancen 50+ trades.'
            : 'Vigilar volatilidad y spreads en esta franja durante los próximos 15 trades.',
      });
    }
  }

  for (const slb of bySlBucket) {
    if (slb.key === 'SL_30_50' && slb.trades >= 4 && slb.profitFactor < 1.0) {
      findings.push({
        severity: 'WATCH',
        category: 'STOP_LOSS',
        title: `Stops amplios (30–50 pts) con desempeño inferior (PF ${slb.profitFactor})`,
        detail: `${slb.trades} trades con SL > 30 pts generaron ${slb.netPts} pts (avg ${slb.avgR}R).`,
        suggestedAction:
          'Evaluar en simulación reducir maxSlPts de 50 a 35 pts si el patrón persiste con N >= 50.',
      });
    }
  }

  for (const dir of byDirection) {
    if (dir.trades >= 6 && dir.profitFactor < 0.9) {
      findings.push({
        severity: 'WATCH',
        category: 'DIRECTION',
        title: `Asimetría direccional en ${dir.label} (PF ${dir.profitFactor})`,
        detail: `${dir.trades} operaciones ${dir.key} con WR ${dir.winRatePct}% y ${dir.netPts} pts.`,
        suggestedAction:
          'Comprobar si el régimen macro actual del US500 favorece tendencia alcista persistente y exige mayor filtro en cortos.',
      });
    }
  }

  const bestSetup = bySetup.find((s) => s.trades >= 2);
  const worstSetup = [...bySetup].reverse().find((s) => s.trades >= 2 && s.netUsd < 0);

  const lines: string[] = [
    `📊 BRIEFING HEAD QUANT · US500 MINI-DESK (TD Master v2.1 S1+S3)`,
    `Muestra (${scope}): ${n} trades cerrados [${sampleStatus === 'STATISTICALLY_VALID' ? 'ESTADÍSTICAMENTE VÁLIDA' : sampleStatus === 'EMERGING' ? 'TENDENCIA EMERGENTE' : 'RECOLECTANDO MUESTRA'}]`,
    `• Win Rate: ${round2(n > 0 ? (wins / n) * 100 : 0)}% (${wins}W / ${losses}L) | PF: ${round2(pf)} | Net: ${netPts >= 0 ? '+' : ''}${round2(netPts)} pts (${netUsd >= 0 ? '+' : ''}$${round2(netUsd)})`,
    `• Expectativa: ${round2(n > 0 ? netPts / n : 0)} pts/trade (${round2(n > 0 ? sumR / n : 0)}R) | MaxDD: $${round2(maxDdUsd)} (${round2(maxDdPct)}%)`,
    `• Benchmark FxPro 26m (09:30–11:30 · minRr 0.50): 480 trades | WR 52.5% | PF 1.40 | +1,537.4 pts | 3/3 años +`,
  ];
  if (bestSetup) {
    lines.push(`• Mejor setup actual: ${bestSetup.label} (${bestSetup.trades}t, WR ${bestSetup.winRatePct}%, PF ${bestSetup.profitFactor}, ${bestSetup.netPts >= 0 ? '+' : ''}${bestSetup.netPts} pts)`);
  }
  if (worstSetup) {
    lines.push(`• Punto a vigilar: ${worstSetup.label} (${worstSetup.trades}t, WR ${worstSetup.winRatePct}%, PF ${worstSetup.profitFactor}, ${worstSetup.netPts} pts)`);
  }
  if (findings.length > 0) {
    lines.push(`• Acción recomendada: ${findings[0].suggestedAction}`);
  }

  return {
    generatedAt: new Date().toISOString(),
    scope,
    sampleSize: n,
    sampleStatus,
    targetSampleSize: TARGET_SAMPLE_SIZE,
    baselineRef: BASELINE_REF,
    summary: {
      trades: n,
      wins,
      losses,
      winRatePct: round2(n > 0 ? (wins / n) * 100 : 0),
      profitFactor: round2(pf),
      netPts: round2(netPts),
      netUsd: round2(netUsd),
      expectancyPts: round2(n > 0 ? netPts / n : 0),
      expectancyR: round2(n > 0 ? sumR / n : 0),
      avgWinPts: round2(wins > 0 ? sumWinPts / wins : 0),
      avgLossPts: round2(losses > 0 ? sumLossPts / losses : 0),
      maxDrawdownUsd: round2(maxDdUsd),
      maxDrawdownPct: round2(maxDdPct),
      currentEquity: round2(equity),
      bestStreak,
      worstStreak,
      avgMfePts: round2(avgMfe),
      avgMaePts: round2(avgMae),
      mfeCapturePct: round2(mfeCapture),
    },
    byFamily,
    bySetup,
    byDirection,
    byHourEt,
    bySlBucket,
    byCloseReason,
    findings,
    dailyBriefingText: lines.join('\n'),
    aiNarrative,
    aiModel,
  };
}
