import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Us500MiniDeskStore } from '../src/services/us500Store.js';
import { createUs500Server } from '../src/server.js';
import { Us500CloudManager } from '../src/services/firestorePersistence.js';

test('S1 LONG full lifecycle: OPEN -> HEARTBEAT (MFE) -> UPDATE_SL -> CLOSE_POSITION + MT5 tickets', () => {
  const store = new Us500MiniDeskStore();
  store.updateConfig({ sizingMode: 'FIXED_LOT', fixedLots: 1, pointValueUsd: 1, commissionPerLot: 0.25 });

  const openRes = store.processWebhook({
    event: 'OPEN_LONG',
    price: 6000,
    sma40: 5985,
    smaSlope: 'UP',
    rsi14: 58,
    atr14: 12,
    preNyHigh: 6030,
    preNyLow: 5960,
    sessionPhase: 'NY_ENTRY',
    setup: 'S1_BASE_TP',
    setupFamily: 'S1',
    direction: 'LONG',
    entryPrice: 6000,
    stopLoss: 5985,
    takeProfit: 6030,
    slPts: 15,
    origin: 'TV_LIVE',
  });

  assert.equal(openRes.accepted, true);
  assert.equal(openRes.isUrgent, true);
  assert.ok(openRes.openedPosition);
  assert.equal(openRes.mt5Ticket?.action, 'OPEN_BUY');
  assert.equal(openRes.mt5Ticket?.status, 'PENDING_MT5');
  assert.equal(openRes.mt5Ticket?.lots, 1);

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
    price: 6030,
    exitPrice: 6030,
    closeReason: 'TAKE_PROFIT',
    origin: 'TV_LIVE',
  });
  assert.ok(closeRes.closedTrade);
  assert.equal(closeRes.closedTrade.pnlPts, 30);
  assert.equal(closeRes.closedTrade.pnlUsd, 29.5); // 30 - 0.50 round-trip commission
  assert.equal(closeRes.closedTrade.rMultiple, 2);
  assert.equal(closeRes.closedTrade.mfePts, 30);
  assert.equal(store.getSnapshot().activePosition, null);

  // Pending MT5 tickets include OPEN_BUY, MODIFY_SL, CLOSE_POSITION
  const pending = store.getPendingMt5Tickets();
  assert.equal(pending.length, 3);
  const acked = store.ackMt5Ticket(pending[0].ticketId, { mt5OrderNumber: '991234', mt5FillPrice: 6030 });
  assert.equal(acked?.status, 'ACK_MT5');
  assert.equal(store.getPendingMt5Tickets().length, 2);
});

test('S3 SHORT dynamic RISK_PCT sizing, Head Quant breakdown, CSV export, and SIM cleanup', () => {
  const store = new Us500MiniDeskStore();
  store.updateConfig({ initialCapital: 10000, sizingMode: 'RISK_PCT', riskPct: 1.0, pointValueUsd: 1, commissionPerLot: 0.25 });

  // Trade 1: TV_LIVE S3 SHORT win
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
  // 1% of $10,000 = $100 / 20 pts = 5.00 lots
  assert.equal(store.getSnapshot().activePosition?.lots, 5);
  store.processWebhook({
    event: 'CLOSE_POSITION',
    price: 6060,
    exitPrice: 6060,
    closeReason: 'TAKE_PROFIT',
    origin: 'TV_LIVE',
  });

  // Trade 2: SIM S1 LONG loss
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

  // Cleaning SIM preserves TV_LIVE
  const cleaned = store.clearSimulatedData();
  assert.equal(cleaned.removedTrades, 1);
  assert.equal(store.getSnapshot().trades.length, 1);
  assert.equal(store.getSnapshot().trades[0].origin, 'TV_LIVE');
});

test('HTTP endpoints: health, webhook, MT5 bridge, Head Quant, and Pine script download', async () => {
  const cloud = new Us500CloudManager(undefined, { skipCloudInit: true });

  const { app } = createUs500Server({ cloudManager: cloud });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'us500-mini-desk');

    const wh = await fetch(`${base}/api/us500/webhooks/tv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'OPEN_LONG',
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

    const pending = await fetch(`${base}/api/us500/mt5/pending`).then((r) => r.json());
    assert.equal(pending.ok, true);
    assert.equal(pending.pending.length, 1);

    const pine = await fetch(`${base}/api/us500/pinescript/webhook`).then((r) => r.text());
    assert.ok(pine.includes('TD_MASTER_V2_1'));
    assert.ok(pine.includes('HEARTBEAT_15M'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
