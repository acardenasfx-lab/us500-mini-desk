import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Us500MiniDeskStore } from '../src/services/us500Store.js';
import { createUs500Server } from '../src/server.js';
import { Us500CloudManager } from '../src/services/firestorePersistence.js';

test('S1 LONG full lifecycle + MT5 tickets + webhook deduplication (Safeguard 1)', () => {
  const store = new Us500MiniDeskStore();
  store.updateConfig({ sizingMode: 'FIXED_LOT', fixedLots: 1, pointValueUsd: 1, commissionPerLot: 0.25 });

  const openPayload = {
    event: 'OPEN_LONG' as const,
    barTime: 1766500000000,
    price: 6000,
    sma40: 5985,
    smaSlope: 'UP' as const,
    rsi14: 58,
    atr14: 12,
    preNyHigh: 6030,
    preNyLow: 5960,
    sessionPhase: 'NY_ENTRY' as const,
    setup: 'S1_BASE_TP',
    setupFamily: 'S1' as const,
    direction: 'LONG' as const,
    entryPrice: 6000,
    stopLoss: 5985,
    takeProfit: 6030,
    slPts: 15,
    origin: 'TV_LIVE' as const,
  };

  const openRes = store.processWebhook(openPayload);
  assert.equal(openRes.accepted, true);
  assert.equal(openRes.isUrgent, true);
  assert.ok(openRes.openedPosition);
  assert.equal(openRes.mt5Ticket?.action, 'OPEN_BUY');
  assert.equal(openRes.mt5Ticket?.symbol, '#usspx500');
  assert.equal(openRes.mt5Ticket?.status, 'PENDING_MT5');

  // Safeguard 1: exact retry with same barTime is deduplicated (no 2nd MT5 ticket!)
  const dupRes = store.processWebhook(openPayload);
  assert.equal(dupRes.deduplicated, true);
  assert.equal(dupRes.mt5Ticket, undefined);
  assert.equal(store.getPendingMt5Tickets().pending.length, 1);

  // Heartbeat raises MFE to +20 pts
  store.processWebhook({
    event: 'HEARTBEAT_15M',
    price: 6020,
    sma40: 5990,
    smaSlope: 'UP',
    sessionPhase: 'NY_MANAGE',
    origin: 'TV_LIVE',
  });
  assert.equal(store.getSnapshot().activePosition?.mfePts, 20);

  // Trailing SL update
  const trailRes = store.processWebhook({
    event: 'UPDATE_SL',
    barTime: 1766500900000,
    price: 6022,
    oldStopLoss: 5985,
    newStopLoss: 6005,
    trailMoves: 1,
    origin: 'TV_LIVE',
  });
  assert.equal(trailRes.mt5Ticket?.action, 'MODIFY_SL');
  assert.equal(store.getSnapshot().activePosition?.currentSL, 6005);

  // Close at TP
  const closeRes = store.processWebhook({
    event: 'CLOSE_POSITION',
    barTime: 1766501800000,
    price: 6030,
    exitPrice: 6030,
    closeReason: 'TAKE_PROFIT',
    origin: 'TV_LIVE',
  });
  assert.ok(closeRes.closedTrade);
  assert.equal(closeRes.closedTrade.pnlPts, 30);
  assert.equal(closeRes.closedTrade.pnlUsd, 29.5);
  assert.equal(closeRes.closedTrade.rMultiple, 2);
  assert.equal(store.getSnapshot().activePosition, null);

  const { pending } = store.getPendingMt5Tickets();
  assert.equal(pending.length, 3);
  const acked = store.ackMt5Ticket(pending[0].ticketId, { mt5OrderNumber: '991234', mt5FillPrice: 6030 });
  assert.equal(acked?.status, 'ACK_MT5');
  assert.equal(store.getPendingMt5Tickets().pending.length, 2);
});

test('Safeguards 2 & 4: OPEN ticket TTL expiration + S3 dynamic SMA 40 MODIFY_TP sync', () => {
  const store = new Us500MiniDeskStore();
  store.updateConfig({ openTicketTtlSec: 120, maxSlippagePts: 5.0 });

  const t0 = 1766500000000;
  store.processWebhook(
    {
      event: 'OPEN_SHORT',
      barTime: t0,
      price: 6100,
      sma40: 6060,
      entryPrice: 6100,
      stopLoss: 6120,
      takeProfit: 6060,
      tpDynamicSma: true,
      slPts: 20,
      setup: 'S3_DBL_FRAC_DIV',
      setupFamily: 'S3',
      origin: 'TV_LIVE',
    },
    t0,
  );

  // Before 120s TTL: OPEN_SELL is still pending
  assert.equal(store.getPendingMt5Tickets(t0 + 60_000).pending.length, 1);

  // After 125s TTL: OPEN_SELL auto-expires!
  const afterTtl = store.getPendingMt5Tickets(t0 + 125_000);
  assert.equal(afterTtl.expiredCount, 1);
  assert.equal(afterTtl.pending.length, 0);

  // Safeguard 4: HEARTBEAT_15M moves SMA 40 by >= 1pt -> emits MODIFY_TP ticket for MT5
  const hb = store.processWebhook(
    {
      event: 'HEARTBEAT_15M',
      barTime: t0 + 900_000,
      price: 6090,
      sma40: 6064.5,
      smaSlope: 'UP',
      sessionPhase: 'NY_MANAGE',
      origin: 'TV_LIVE',
    },
    t0 + 900_000,
  );
  assert.equal(hb.isUrgent, true);
  assert.equal(hb.mt5Ticket?.action, 'MODIFY_TP');
  assert.equal(hb.mt5Ticket?.takeProfit, 6064.5);
  assert.equal(store.getSnapshot().activePosition?.takeProfit, 6064.5);
});

test('S3 SHORT dynamic RISK_PCT sizing, Head Quant breakdown, CSV export, and SIM cleanup', () => {
  const store = new Us500MiniDeskStore();
  store.updateConfig({ initialCapital: 10000, sizingMode: 'RISK_PCT', riskPct: 1.0, pointValueUsd: 1, commissionPerLot: 0.25 });

  store.processWebhook({
    event: 'OPEN_SHORT',
    price: 6100,
    sma40: 6060,
    entryPrice: 6100,
    stopLoss: 6120,
    takeProfit: 6060,
    tpDynamicSma: true,
    slPts: 20,
    setup: 'S3_DBL_FRAC_DIV',
    setupFamily: 'S3',
    origin: 'TV_LIVE',
  });
  assert.equal(store.getSnapshot().activePosition?.lots, 5);
  store.processWebhook({
    event: 'CLOSE_POSITION',
    price: 6060,
    exitPrice: 6060,
    closeReason: 'TAKE_PROFIT',
    origin: 'TV_LIVE',
  });

  store.processWebhook({
    event: 'OPEN_LONG',
    price: 6050,
    entryPrice: 6050,
    stopLoss: 6035,
    slPts: 15,
    setup: 'S1_BASE_TP',
    setupFamily: 'S1',
    origin: 'SIM',
  });
  store.processWebhook({
    event: 'CLOSE_POSITION',
    price: 6035,
    exitPrice: 6035,
    closeReason: 'STOP_LOSS',
    origin: 'SIM',
  });

  const reportAll = store.runHeadQuant('ALL');
  assert.equal(reportAll.sampleSize, 2);
  assert.equal(reportAll.sampleStatus, 'SEEDING');
  assert.equal(reportAll.byFamily.length, 2);
  assert.ok(reportAll.dailyBriefingText.includes('BRIEFING HEAD QUANT'));

  const csv = store.exportTradesCsv('ALL');
  assert.ok(csv.includes('S3_DBL_FRAC_DIV'));
  assert.ok(csv.includes('S1_BASE_TP'));

  const cleaned = store.clearSimulatedData();
  assert.equal(cleaned.removedTrades, 1);
  assert.equal(store.getSnapshot().trades.length, 1);
  assert.equal(store.getSnapshot().trades[0].origin, 'TV_LIVE');
});

test('HTTP endpoints: webhook, ?format=mt5 wire protocol, pipe ACK, EA telemetry & .mq5 download', async () => {
  const cloud = new Us500CloudManager(undefined, { skipCloudInit: true });
  const { app } = createUs500Server({ cloudManager: cloud });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  try {
    const wh = await fetch(`${base}/api/us500/webhooks/tv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'OPEN_LONG',
        barTime: Date.now(),
        price: 6012.5,
        sma40: 5998.0,
        smaSlope: 'UP',
        setup: 'S1_NY_OPEN_TP',
        setupFamily: 'S1',
        entryPrice: 6012.5,
        stopLoss: 5996.5,
        takeProfit: 6040.0,
        slPts: 16.0,
      }),
    }).then((r) => r.json());
    assert.equal(wh.ok, true);
    assert.ok(wh.mt5TicketId);

    // MQL5 poll with ?format=mt5 + telemetry params
    const mt5Line = await fetch(
      `${base}/api/us500/mt5/pending?format=mt5&account=DEMO&symbol=%23usspx500&ver=2.10&balance=10000&equity=10012.5`,
    ).then((r) => r.text());
    const parts = mt5Line.trim().split('|');
    assert.equal(parts[0], wh.mt5TicketId);
    assert.equal(parts[1], 'OPEN_BUY');
    assert.equal(parts[2], '#usspx500');
    assert.equal(parts[3], '50021');
    assert.equal(parts[8], '5.00'); // maxSlippagePts

    // State reflects live MT5 DEMO telemetry
    const st = await fetch(`${base}/api/us500/state`).then((r) => r.json());
    assert.equal(st.snapshot.mt5Telemetry.connected, true);
    assert.equal(st.snapshot.mt5Telemetry.accountMode, 'DEMO');
    assert.equal(st.snapshot.mt5Telemetry.brokerSymbol, '#usspx500');

    // Pipe-delimited ACK from MQL5
    const ack = await fetch(`${base}/api/us500/mt5/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: `${wh.mt5TicketId}|ACK_MT5|884122|6012.75|Ejecutado en MT5 DEMO`,
    }).then((r) => r.json());
    assert.equal(ack.ok, true);
    assert.equal(ack.ticket.status, 'ACK_MT5');
    assert.equal(ack.ticket.mt5OrderNumber, '884122');
    assert.equal(ack.ticket.mt5FillPrice, 6012.75);

    // Download .mq5 EA
    const mq5 = await fetch(`${base}/api/us500/mt5/ea`).then((r) => r.text());
    assert.ok(mq5.includes('US500_MiniDesk_MT5_Bridge.mq5'));
    assert.ok(mq5.includes('#usspx500'));
    assert.ok(mq5.includes('InpAllowLiveAccount'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
