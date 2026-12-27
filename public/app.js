let latestState = null;
let currentAuth = null;

function $(id) {
  return document.getElementById(id);
}

function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (window.DeskAuth && typeof window.DeskAuth.getFreshIdToken === 'function') {
    const token = await window.DeskAuth.getFreshIdToken().catch(() => null);
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { ok: res.ok, raw: text }; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

function fmtNum(v, dec = 2) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(dec) : '—';
}

function fmtSigned(v, dec = 2, prefix = '') {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : '-'}${prefix}${Math.abs(v).toFixed(dec)}`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('es-VE', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch { return iso; }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderAuth(auth) {
  currentAuth = auth;
  const area = $('authArea');
  if (!area) return;
  if (auth && auth.authenticated) {
    area.innerHTML = `
      <span class="user-chip">${escapeHtml(auth.email || auth.name || 'Conectado')}</span>
      <button id="btnSignOut" class="btn btn-ghost btn-sm">Salir</button>
    `;
    $('btnSignOut').onclick = async () => {
      if (window.DeskAuth) await window.DeskAuth.signOutDesk();
      await loadState();
    };
  } else {
    area.innerHTML = `<button id="btnSignIn" class="btn btn-primary">Entrar con Google</button>`;
    $('btnSignIn').onclick = async () => {
      if (!window.DeskAuth) return;
      const r = await window.DeskAuth.signInWithGoogle();
      if (!r.ok) showToast(`Error Google Sign-In: ${r.error}`);
      else { showToast('Sesión iniciada'); await loadState(); }
    };
  }

  const base = window.location.origin;
  const tok = auth?.webhookToken || 'INICIA_SESION_CON_GOOGLE';
  $('webhookUrlInput').value = `${base}/api/us500/webhooks/tv?token=${tok}`;
  $('mt5TokenOnly').value = tok;
  $('mt5WebReqUrl').value = base;
  $('mt5PendingUrl').value = `${base}/api/us500/mt5/pending?token=${tok}&format=mt5`;
  $('mt5AckUrl').value = `${base}/api/us500/mt5/ack?token=${tok}`;

  const secParts = [];
  secParts.push(auth?.hasTelegram ? 'Telegram: Activo' : 'Telegram: Sin configurar');
  secParts.push(auth?.hasGeminiKey ? `Gemini IA: ${auth.geminiModel}` : 'Gemini IA: Sin API Key');
  $('secretsStatus').textContent = secParts.join(' · ');
}

function renderMarket(snap) {
  const m = snap.market;
  const q = snap.lastHeadQuantReport?.summary;

  $('kpiPrice').textContent = m.price !== null ? fmtNum(m.price, 2) : '—';
  $('kpiUpdated').textContent = m.lastWebhookAt ? `Último: ${fmtTime(m.lastWebhookAt)}` : 'Sin latido 15m aún';
  $('kpiSma').textContent = m.sma40 !== null ? fmtNum(m.sma40, 2) : '—';
  $('kpiSlope').textContent = m.smaSlope === 'UP' ? '▲ Pendiente Alcista' : m.smaSlope === 'DOWN' ? '▼ Pendiente Bajista' : '● Plana';
  $('kpiSlope').className = `kpi-sub ${m.smaSlope === 'UP' ? 'pos-green' : m.smaSlope === 'DOWN' ? 'pos-red' : ''}`;
  $('kpiPreNy').textContent = `${m.preNyHigh !== null ? fmtNum(m.preNyHigh, 2) : '—'} / ${m.preNyLow !== null ? fmtNum(m.preNyLow, 2) : '—'}`;
  $('kpiRsi').textContent = m.rsi14 !== null ? fmtNum(m.rsi14, 1) : '—';
  $('kpiDiv').textContent = m.hasBearDivS3
    ? '▼ Div Bajista S3 ACTIVA'
    : m.hasBullDivS3
      ? '▲ Div Alcista S3 ACTIVA'
      : 'Sin divergencia S3';
  $('kpiSession').textContent = m.sessionPhase || 'PRE_NY';
  $('kpiAtr').textContent = `ATR: ${m.atr14 !== null ? fmtNum(m.atr14, 2) : '—'} · Trades hoy: ${m.tradesToday}`;

  if (q) {
    $('kpiEquity').textContent = `$${fmtNum(q.currentEquity, 2)}`;
    $('kpiStats').textContent = `${q.trades} trades · WR ${fmtNum(q.winRatePct, 1)}% · PF ${fmtNum(q.profitFactor, 2)} · ${fmtSigned(q.netPts, 1)} pts`;
  }

  const badge = $('liveBadge');
  if (m.liveConnected) {
    badge.textContent = '● TV Live Conectado';
    badge.className = 'status-pill pill-live';
  } else if (m.webhookCount > 0) {
    badge.textContent = '● Modo Simulación';
    badge.className = 'status-pill pill-idle';
  } else {
    badge.textContent = '● Esperando señal TV';
    badge.className = 'status-pill pill-idle';
  }

  // Telemetría EA MT5 en tiempo real
  const mt5 = snap.mt5Telemetry;
  const mt5Badge = $('mt5ConnBadge');
  const mt5Txt = $('mt5TelemetryText');
  if (mt5 && mt5.connected) {
    mt5Badge.textContent = `● MT5 ${mt5.accountMode} Online`;
    mt5Badge.className = 'status-pill pill-live';
    const balStr = mt5.balance !== null ? ` · Balance $${fmtNum(mt5.balance, 2)} · Equity $${fmtNum(mt5.equity ?? mt5.balance, 2)}` : '';
    mt5Txt.innerHTML = `<strong class="pos-green">● EA MT5 Conectado (${escapeHtml(mt5.accountMode)})</strong> · Símbolo <code>${escapeHtml(mt5.brokerSymbol || snap.config.mt5Symbol)}</code>${balStr} · Último poll: ${fmtTime(mt5.lastPollAt)}`;
  } else if (mt5 && mt5.lastPollAt) {
    mt5Badge.textContent = '● MT5 Desconectado';
    mt5Badge.className = 'status-pill pill-idle';
    mt5Txt.innerHTML = `EA MT5 sin latido reciente (último: ${fmtTime(mt5.lastPollAt)} · ${escapeHtml(mt5.accountMode)} · ${escapeHtml(mt5.brokerSymbol || '')}).`;
  } else {
    mt5Badge.textContent = '● MT5 Offline';
    mt5Badge.className = 'status-pill pill-flat';
    mt5Txt.innerHTML = `EA MT5: Sin conexión todavía. Descarga e instala <strong>US500_MiniDesk_MT5_Bridge.mq5</strong> en tu cuenta Demo (${escapeHtml(snap.config.mt5Symbol)}).`;
  }

  const c = snap.config;
  $('specSizing').textContent =
    c.sizingMode === 'RISK_PCT'
      ? `Riesgo Dinámico: ${c.riskPct}% por trade ($${c.pointValueUsd}/pt)`
      : `Lote Fijo: ${fmtNum(c.fixedLots, 2)} lotes ($${c.pointValueUsd}/pt)`;
  $('specMt5').textContent = `${c.mt5Enabled ? 'Activo' : 'Pausado'} · ${c.mt5Symbol} · Magic ${c.magicNumber} · TTL ${c.openTicketTtlSec ?? 120}s · MaxSlip ${c.maxSlippagePts ?? 5} pts`;
  $('mt5MagicTag').textContent = `Magic ${c.magicNumber} · ${c.mt5Symbol}`;

  // Poblar inputs del modal si no están enfocados
  if ($('configModal').classList.contains('hidden')) {
    $('cfgCapital').value = c.initialCapital;
    $('cfgSizingMode').value = c.sizingMode;
    $('cfgFixedLots').value = c.fixedLots;
    $('cfgRiskPct').value = c.riskPct;
    $('cfgPtVal').value = c.pointValueUsd;
    $('cfgComm').value = c.commissionPerLot;
    $('cfgMt5Sym').value = c.mt5Symbol;
    $('cfgMagic').value = c.magicNumber;
    $('cfgTtlSec').value = c.openTicketTtlSec ?? 120;
    $('cfgMaxSlip').value = c.maxSlippagePts ?? 5;
    $('cfgMt5Enabled').checked = Boolean(c.mt5Enabled);
  }
}

function renderActivePosition(pos) {
  const badge = $('posBadge');
  const box = $('activePosBody');
  if (!pos) {
    badge.textContent = 'FLAT';
    badge.className = 'status-pill pill-flat';
    box.className = 'pos-empty';
    box.innerHTML = `
      <p>Sin posición abierta en este momento.</p>
      <small>TD Master v2.1 busca nuevas entradas únicamente en la ventana <strong>09:30–11:30 ET</strong> (Setup 1 Base/Apertura con minRr 0.50 + Setup 3 Reversión a SMA 40) y cierra todo a las <strong>16:00 ET</strong>.</small>
    `;
    return;
  }

  badge.textContent = pos.direction === 'LONG' ? `▲ LONG · ${pos.setupFamily}` : `▼ SHORT · ${pos.setupFamily}`;
  badge.className = `status-pill ${pos.direction === 'LONG' ? 'pill-long' : 'pill-short'}`;
  box.className = 'pos-card';
  const pnlCls = pos.unrealizedUsd >= 0 ? 'pos-green' : 'pos-red';
  const tpTxt = pos.takeProfit !== null ? `${fmtNum(pos.takeProfit, 2)}${pos.tpDynamicSma ? ' (SMA 40)' : ''}` : 'Runner (Trailing)';
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <div>
        <strong>${escapeHtml(pos.setup)}</strong>
        <span class="muted-sm"> · ${pos.origin} · Entrada ${pos.entryHourEt} ET · Ticket ${escapeHtml(pos.mt5TicketId)}</span>
      </div>
      <button id="btnCloseManual" class="btn btn-sm btn-danger-ghost">Cerrar Manual</button>
    </div>
    <div class="pos-metrics">
      <div class="pos-metric"><span>Entrada</span><strong class="mono">${fmtNum(pos.entryPrice, 2)}</strong></div>
      <div class="pos-metric"><span>SL Actual (Init ${fmtNum(pos.initialSL, 2)})</span><strong class="mono pos-amber">${fmtNum(pos.currentSL, 2)}</strong></div>
      <div class="pos-metric"><span>Take Profit</span><strong class="mono">${tpTxt}</strong></div>
      <div class="pos-metric"><span>Lotes / Riesgo</span><strong class="mono">${fmtNum(pos.lots, 2)} ($${fmtNum(pos.riskUsd, 0)})</strong></div>
      <div class="pos-metric"><span>Flotante</span><strong class="mono ${pnlCls}">${fmtSigned(pos.unrealizedPts, 1)} pts (${fmtSigned(pos.unrealizedR, 2)}R)</strong></div>
      <div class="pos-metric"><span>MFE / MAE / Trail</span><strong class="mono">+${fmtNum(pos.mfePts, 1)} / -${fmtNum(pos.maePts, 1)} · #${pos.trailMoves}</strong></div>
    </div>
  `;
  $('btnCloseManual').onclick = async () => {
    try {
      await apiFetch('/api/us500/position/close', { method: 'POST', body: JSON.stringify({ reason: 'MANUAL_CLOSE' }) });
      showToast('Posición cerrada manualmente');
      await loadState();
    } catch (e) { showToast(`Error: ${e.message}`); }
  };
}

function renderWebhookLogs(logs) {
  $('webhookCountLabel').textContent = `${logs.length} eventos recientes`;
  const body = $('webhookLogsBody');
  if (!logs.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty-cell">Sin webhooks recibidos todavía.</td></tr>';
    return;
  }
  body.innerHTML = logs.slice(0, 20).map((l) => `
    <tr>
      <td class="mono">${fmtTime(l.receivedAt)}</td>
      <td><span class="status-pill ${l.origin === 'TV_LIVE' ? 'pill-live' : 'pill-idle'}">${l.origin}</span></td>
      <td class="mono">${escapeHtml(l.event)}</td>
      <td class="mono">${fmtNum(l.price, 2)}</td>
      <td>${escapeHtml(l.setup || '—')}</td>
      <td>${escapeHtml(l.summary)}</td>
    </tr>
  `).join('');
}

function renderBucketTable(tableId, title, rows) {
  const tbl = $(tableId);
  if (!tbl) return;
  if (!rows || !rows.length) {
    tbl.innerHTML = `<thead><tr><th>${title}</th><th>Trades</th><th>WR</th><th>PF</th><th>Pts</th><th>Avg R</th></tr></thead><tbody><tr><td colspan="6" class="empty-cell">Sin datos</td></tr></tbody>`;
    return;
  }
  tbl.innerHTML = `
    <thead><tr><th>${title}</th><th>Trades</th><th>WR</th><th>PF</th><th>Neto pts</th><th>Avg R</th></tr></thead>
    <tbody>
      ${rows.map((r) => `
        <tr>
          <td>${escapeHtml(r.label)}</td>
          <td class="mono">${r.trades} (${r.wins}W/${r.losses}L)</td>
          <td class="mono">${fmtNum(r.winRatePct, 1)}%</td>
          <td class="mono ${r.profitFactor >= 1.2 ? 'pos-green' : r.profitFactor < 1 ? 'pos-red' : ''}">${fmtNum(r.profitFactor, 2)}</td>
          <td class="mono ${r.netPts >= 0 ? 'pos-green' : 'pos-red'}">${fmtSigned(r.netPts, 1)}</td>
          <td class="mono">${fmtSigned(r.avgR, 2)}R</td>
        </tr>
      `).join('')}
    </tbody>
  `;
}

function renderHeadQuant(report) {
  if (!report) return;
  const s = report.summary;
  const pct = Math.min(100, Math.round((report.sampleSize / report.targetSampleSize) * 100));
  $('quantSampleLabel').textContent = `Muestra (${report.scope}): ${report.sampleSize} / ${report.targetSampleSize} trades cerrados`;
  $('quantProgressFill').style.width = `${pct}%`;

  const st = $('quantSampleStatus');
  if (report.sampleStatus === 'STATISTICALLY_VALID') {
    st.textContent = 'ESTADÍSTICAMENTE VÁLIDA (≥50)';
    st.className = 'status-pill pill-live';
  } else if (report.sampleStatus === 'EMERGING') {
    st.textContent = 'TENDENCIA EMERGENTE (15–49)';
    st.className = 'status-pill pill-idle';
  } else {
    st.textContent = 'RECOLECTANDO MUESTRA (<15)';
    st.className = 'status-pill pill-flat';
  }

  $('quantKpis').innerHTML = `
    <div class="q-kpi"><span>Win Rate (Ref 52.5%)</span><strong class="mono">${fmtNum(s.winRatePct, 1)}%</strong></div>
    <div class="q-kpi"><span>Profit Factor (Ref 1.40)</span><strong class="mono ${s.profitFactor >= 1.3 ? 'pos-green' : ''}">${fmtNum(s.profitFactor, 2)}</strong></div>
    <div class="q-kpi"><span>Neto USD / Pts</span><strong class="mono ${s.netUsd >= 0 ? 'pos-green' : 'pos-red'}">${fmtSigned(s.netUsd, 2, '$')}</strong></div>
    <div class="q-kpi"><span>Expectativa / Trade</span><strong class="mono">${fmtSigned(s.expectancyPts, 2)} pts (${fmtSigned(s.expectancyR, 2)}R)</strong></div>
    <div class="q-kpi"><span>Max Drawdown</span><strong class="mono">${fmtNum(s.maxDrawdownPct, 2)}% ($${fmtNum(s.maxDrawdownUsd, 0)})</strong></div>
    <div class="q-kpi"><span>MFE / MAE medio</span><strong class="mono">+${fmtNum(s.avgMfePts, 1)} / -${fmtNum(s.avgMaePts, 1)} pts</strong></div>
  `;

  $('quantFindings').innerHTML = report.findings.map((f) => `
    <div class="finding-card ${f.severity}">
      <div class="finding-title">[${f.severity}] ${escapeHtml(f.title)}</div>
      <div>${escapeHtml(f.detail)}</div>
      <div class="finding-action">→ ${escapeHtml(f.suggestedAction)}</div>
    </div>
  `).join('');

  $('quantBriefing').textContent = report.dailyBriefingText;
  const aiBox = $('quantAiBox');
  if (report.aiNarrative) {
    aiBox.classList.remove('hidden');
    aiBox.textContent = `🧠 Gemini IA (${report.aiModel || 'gemini'}):\n\n${report.aiNarrative}`;
  } else {
    aiBox.classList.add('hidden');
  }

  renderBucketTable('tblQuantFamily', 'Motor (S1 vs S3)', report.byFamily);
  renderBucketTable('tblQuantDir', 'Dirección', report.byDirection);
  renderBucketTable('tblQuantHour', 'Franja Horaria NY', report.byHourEt);
  renderBucketTable('tblQuantSl', 'Tamaño de Stop Loss', report.bySlBucket);
}

function renderMt5Queue(queue) {
  const pendingCount = queue.filter((q) => q.status === 'PENDING_MT5').length;
  $('mt5PendingBadge').textContent = String(pendingCount);
  const body = $('mt5QueueBody');
  if (!queue.length) {
    body.innerHTML = '<tr><td colspan="9" class="empty-cell">Sin tickets MT5 generados todavía.</td></tr>';
    return;
  }
  body.innerHTML = queue.slice(0, 35).map((t) => `
    <tr>
      <td class="mono">${escapeHtml(t.ticketId)}</td>
      <td class="mono">${fmtTime(t.createdAt)}</td>
      <td class="mono ${t.action === 'OPEN_BUY' ? 'pos-green' : t.action === 'OPEN_SELL' ? 'pos-red' : 'pos-amber'}">${t.action}</td>
      <td class="mono">${escapeHtml(t.symbol)}</td>
      <td class="mono">${fmtNum(t.lots, 2)}</td>
      <td class="mono">${fmtNum(t.price, 2)} / ${fmtNum(t.stopLoss, 2)} / ${fmtNum(t.takeProfit, 2)}</td>
      <td>${escapeHtml(t.setup)}</td>
      <td><span class="status-pill ${t.status === 'ACK_MT5' ? 'pill-live' : t.status === 'PENDING_MT5' ? 'pill-idle' : 'pill-flat'}">${t.status}</span></td>
      <td>
        ${t.status === 'PENDING_MT5' ? `<button class="btn btn-sm btn-ghost" data-ack="${escapeHtml(t.ticketId)}">Sim ACK</button>` : `<span class="mono">${escapeHtml(t.mt5OrderNumber ? `#${t.mt5OrderNumber}` : '')}</span> <span class="muted-sm">${escapeHtml(t.mt5Note || '—')}</span>`}
      </td>
    </tr>
  `).join('');

  body.querySelectorAll('[data-ack]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute('data-ack');
      try {
        await apiFetch('/api/us500/mt5/ack', {
          method: 'POST',
          body: JSON.stringify({ ticketId: id, mt5OrderNumber: `MT5-${Date.now().toString().slice(-5)}`, note: 'Confirmado desde consola' }),
        });
        showToast(`Ticket ${id} marcado como ACK_MT5`);
        await loadState();
      } catch (e) { showToast(`Error ACK: ${e.message}`); }
    };
  });
}

function renderTrades(trades) {
  const scope = $('journalScope').value;
  const filtered = scope === 'ALL' ? trades : trades.filter((t) => t.origin === scope);
  $('tradesCountBadge').textContent = String(trades.length);
  const body = $('tradesBody');
  if (!filtered.length) {
    body.innerHTML = '<tr><td colspan="11" class="empty-cell">Sin trades cerrados para este filtro.</td></tr>';
    return;
  }
  body.innerHTML = filtered.slice(0, 100).map((t) => `
    <tr>
      <td class="mono">${fmtTime(t.exitTime)}</td>
      <td><span class="status-pill ${t.origin === 'TV_LIVE' ? 'pill-live' : 'pill-idle'}">${t.origin}</span></td>
      <td><strong>${escapeHtml(t.setupFamily)}</strong> · ${escapeHtml(t.setup)}</td>
      <td class="${t.direction === 'LONG' ? 'pos-green' : 'pos-red'}">${t.direction}</td>
      <td class="mono">${escapeHtml(t.entryHourEt)} ET</td>
      <td class="mono">${fmtNum(t.entryPrice, 2)} → ${fmtNum(t.exitPrice, 2)}</td>
      <td class="mono">${fmtNum(t.slPts, 1)} pts / ${fmtNum(t.lots, 2)}L</td>
      <td class="mono ${t.pnlUsd >= 0 ? 'pos-green' : 'pos-red'}">${fmtSigned(t.pnlPts, 1)} / ${fmtSigned(t.pnlUsd, 2, '$')}</td>
      <td class="mono ${t.rMultiple >= 0 ? 'pos-green' : 'pos-red'}">${fmtSigned(t.rMultiple, 2)}R</td>
      <td class="mono">+${fmtNum(t.mfePts, 1)} / -${fmtNum(t.maePts, 1)}</td>
      <td>${escapeHtml(t.closeReason)}</td>
    </tr>
  `).join('');
}

async function loadState() {
  try {
    const data = await apiFetch('/api/us500/state');
    latestState = data.snapshot;
    renderAuth(data.auth);
    renderMarket(data.snapshot);
    renderActivePosition(data.snapshot.activePosition);
    renderWebhookLogs(data.snapshot.webhookLogs || []);
    renderHeadQuant(data.snapshot.lastHeadQuantReport);
    renderMt5Queue(data.snapshot.mt5Queue || []);
    renderTrades(data.snapshot.trades || []);
  } catch (e) {
    showToast(`Error cargando estado: ${e.message}`);
  }
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    };
  });

  $('btnRefresh').onclick = () => loadState();
  $('btnConfig').onclick = () => $('configModal').classList.remove('hidden');
  $('btnCloseModal').onclick = () => $('configModal').classList.add('hidden');
  $('configModal').onclick = (e) => {
    if (e.target === $('configModal')) $('configModal').classList.add('hidden');
  };

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.onclick = async () => {
      const inp = $(btn.dataset.copy);
      if (!inp) return;
      await navigator.clipboard.writeText(inp.value);
      showToast('Copiado al portapapeles');
    };
  });

  $('btnCopyPineWebhook').onclick = async () => {
    try {
      const txt = await fetch('/api/us500/pinescript/webhook').then((r) => r.text());
      await navigator.clipboard.writeText(txt);
      showToast('Pine Script v6 LIVE WEBHOOK copiado');
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('btnCopyPineBacktest').onclick = async () => {
    try {
      const txt = await fetch('/api/us500/pinescript/backtest').then((r) => r.text());
      await navigator.clipboard.writeText(txt);
      showToast('Pine Script v6 BACKTEST PRO copiado');
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  document.querySelectorAll('[data-sim]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const scenario = btn.dataset.sim;
        const r = await apiFetch('/api/us500/simulate', {
          method: 'POST',
          body: JSON.stringify({ scenario }),
        });
        showToast(r.result?.summary || 'Simulación ejecutada');
        await loadState();
      } catch (e) { showToast(`Error SIM: ${e.message}`); }
    };
  });

  $('btnClearSim').onclick = async () => {
    try {
      const r = await apiFetch('/api/us500/simulated', { method: 'DELETE' });
      showToast(`Limpiados ${r.removed?.removedTrades ?? 0} trades SIM`);
      await loadState();
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('btnRunQuant').onclick = async () => {
    try {
      const scope = $('quantScope').value;
      const r = await apiFetch('/api/us500/head-quant/analyze', {
        method: 'POST',
        body: JSON.stringify({ scope, useAi: true, sendTelegram: false }),
      });
      renderHeadQuant(r.report);
      showToast(r.aiError ? `Análisis Quant listo (${r.aiError})` : 'Análisis Head Quant actualizado');
    } catch (e) { showToast(`Error Head Quant: ${e.message}`); }
  };

  $('btnQuantTelegram').onclick = async () => {
    try {
      const scope = $('quantScope').value;
      const r = await apiFetch('/api/us500/head-quant/analyze', {
        method: 'POST',
        body: JSON.stringify({ scope, useAi: true, sendTelegram: true }),
      });
      renderHeadQuant(r.report);
      showToast(r.telegramSent ? 'Briefing Head Quant enviado a Telegram' : `No enviado: ${r.telegramError || 'Configura Telegram'}`);
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('quantScope').onchange = async () => {
    try {
      const r = await apiFetch(`/api/us500/head-quant?scope=${encodeURIComponent($('quantScope').value)}`);
      renderHeadQuant(r.report);
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('journalScope').onchange = () => {
    if (latestState) renderTrades(latestState.trades || []);
  };

  $('btnExportCsv').onclick = async () => {
    const scope = $('journalScope').value;
    try {
      const headers = {};
      if (window.DeskAuth) {
        const tok = await window.DeskAuth.getFreshIdToken().catch(() => null);
        if (tok) headers.Authorization = `Bearer ${tok}`;
      }
      const res = await fetch(`/api/us500/trades/export.csv?scope=${scope}`, { headers });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `us500_mini_desk_trades_${scope.toLowerCase()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) { showToast(`Error CSV: ${e.message}`); }
  };

  $('btnSaveConfig').onclick = async () => {
    try {
      await apiFetch('/api/us500/config', {
        method: 'PATCH',
        body: JSON.stringify({
          initialCapital: Number($('cfgCapital').value),
          sizingMode: $('cfgSizingMode').value,
          fixedLots: Number($('cfgFixedLots').value),
          riskPct: Number($('cfgRiskPct').value),
          pointValueUsd: Number($('cfgPtVal').value),
          commissionPerLot: Number($('cfgComm').value),
          mt5Symbol: $('cfgMt5Sym').value,
          magicNumber: Number($('cfgMagic').value),
          openTicketTtlSec: Number($('cfgTtlSec').value),
          maxSlippagePts: Number($('cfgMaxSlip').value),
          mt5Enabled: $('cfgMt5Enabled').checked,
        }),
      });
      showToast('Configuración de Riesgo y MT5 guardada');
      await loadState();
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('btnMt5TestBuy').onclick = async () => {
    try {
      const r = await apiFetch('/api/us500/mt5/test-ticket', {
        method: 'POST',
        body: JSON.stringify({ action: 'OPEN_BUY', lots: 0.01 }),
      });
      showToast(`Ticket MT5 Demo encolado: ${r.ticket?.ticketId} (BUY 0.01L)`);
      await loadState();
    } catch (e) { showToast(`Error test MT5: ${e.message}`); }
  };

  $('btnMt5TestClose').onclick = async () => {
    try {
      const r = await apiFetch('/api/us500/mt5/test-ticket', {
        method: 'POST',
        body: JSON.stringify({ action: 'CLOSE_POSITION', lots: 0.01 }),
      });
      showToast(`Ticket MT5 Demo encolado: ${r.ticket?.ticketId} (CLOSE)`);
      await loadState();
    } catch (e) { showToast(`Error test MT5: ${e.message}`); }
  };

  $('btnSaveSecrets').onclick = async () => {
    try {
      await apiFetch('/api/us500/secrets', {
        method: 'POST',
        body: JSON.stringify({
          telegramBotToken: $('cfgTgToken').value || undefined,
          telegramChatId: $('cfgTgChat').value || undefined,
          geminiApiKey: $('cfgGeminiKey').value || undefined,
          geminiModel: $('cfgGeminiModel').value,
        }),
      });
      $('cfgTgToken').value = '';
      $('cfgGeminiKey').value = '';
      showToast('Credenciales guardadas de forma segura');
      await loadState();
    } catch (e) { showToast(`Error: ${e.message}`); }
  };

  $('btnTestTg').onclick = async () => {
    try {
      await apiFetch('/api/us500/telegram/test', { method: 'POST' });
      showToast('Mensaje de prueba enviado a Telegram');
    } catch (e) { showToast(`Error Telegram: ${e.message}`); }
  };
}

document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  if (window.DeskAuth && typeof window.DeskAuth.onDeskAuthChange === 'function') {
    window.DeskAuth.onDeskAuthChange(() => { void loadState(); });
  } else {
    void loadState();
  }
  setInterval(() => {
    if (!document.hidden) void loadState();
  }, 15000);
});
