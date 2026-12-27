import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { Request, Response } from 'express';
import {
  TdMasterWebhookPayload,
  Us500RiskConfig,
} from './types/us500.js';
import { Us500CloudManager, Us500UserContext } from './services/firestorePersistence.js';
import { Us500MiniDeskStore } from './services/us500Store.js';
import { generateHeadQuantAiNarrative } from './services/geminiQuant.js';
import {
  formatCloseTradeTelegram,
  formatHeadQuantTelegram,
  formatOpenPositionTelegram,
  formatTrailSlTelegram,
  sendTelegramMessage,
} from './services/telegramNotifier.js';
import { formatPendingForMql5 } from './services/mt5Bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = fs.existsSync(path.resolve(__dirname, '../public/index.html'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const PINE_DIR = path.join(PROJECT_ROOT, 'pinescript');
const MT5_DIR = path.join(PROJECT_ROOT, 'mt5');

export interface CreateServerOptions {
  cloudManager?: Us500CloudManager;
}

interface ResolvedSession {
  uid: string | null;
  email: string | null;
  name: string | null;
  store: Us500MiniDeskStore;
  ctx: Us500UserContext | null;
  webhookToken: string | null;
  geminiApiKey: string | null;
  geminiModel: string;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  isDemo: boolean;
}

export function createUs500Server(options?: CreateServerOptions) {
  const app = express();
  const cloud = options?.cloudManager ?? new Us500CloudManager();

  app.use(express.json({ limit: '512kb' }));
  app.use(express.text({ type: 'text/plain', limit: '512kb' }));

  async function resolveSession(req: Request): Promise<ResolvedSession> {
    const user = await cloud.verifyAuthHeader(req.headers.authorization);
    if (user) {
      const ctx = await cloud.getUserContext(user.uid);
      return {
        uid: user.uid,
        email: user.email,
        name: user.name,
        store: ctx.store,
        ctx,
        webhookToken: ctx.webhookToken,
        geminiApiKey: ctx.geminiApiKey,
        geminiModel: ctx.geminiModel,
        telegramBotToken: ctx.telegramBotToken,
        telegramChatId: ctx.telegramChatId,
        isDemo: false,
      };
    }
    const demoCreds = cloud.getDemoCreds();
    return {
      uid: null,
      email: null,
      name: null,
      store: cloud.getDemoStore(),
      ctx: null,
      webhookToken: null,
      geminiApiKey: demoCreds.geminiApiKey,
      geminiModel: demoCreds.geminiModel,
      telegramBotToken: demoCreds.telegramBotToken,
      telegramChatId: demoCreds.telegramChatId,
      isDemo: true,
    };
  }

  function parseWebhookBody(req: Request): TdMasterWebhookPayload | null {
    let raw: unknown = req.body;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const ev = typeof obj.event === 'string' ? obj.event.toUpperCase() : '';
    const validEvents = new Set([
      'OPEN_LONG',
      'OPEN_SHORT',
      'UPDATE_SL',
      'CLOSE_POSITION',
      'HEARTBEAT_15M',
    ]);
    if (!validEvents.has(ev)) return null;
    return { ...(obj as unknown as TdMasterWebhookPayload), event: ev as TdMasterWebhookPayload['event'] };
  }

  // ── Salud ────────────────────────────────────────────────────────────────────
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'us500-mini-desk',
      strategy: 'TD Master v2.1 (S1+S3)',
      cloudEnabled: cloud.isCloudEnabled(),
      now: new Date().toISOString(),
    });
  });

  // ── Estado completo del US500 Mini-Desk ──────────────────────────────────────
  app.get('/api/us500/state', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const snapshot = s.store.getSnapshot();
      res.json({
        ok: true,
        cloudEnabled: cloud.isCloudEnabled(),
        auth: {
          authenticated: !s.isDemo,
          uid: s.uid,
          email: s.email,
          name: s.name,
          webhookToken: s.webhookToken,
          hasGeminiKey: Boolean(s.geminiApiKey),
          geminiModel: s.geminiModel,
          hasTelegram: Boolean(s.telegramBotToken && s.telegramChatId),
        },
        snapshot,
      });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Webhook rápido TradingView (1 sola alerta) ───────────────────────────────
  app.post('/api/us500/webhooks/tv', async (req: Request, res: Response) => {
    try {
      const payload = parseWebhookBody(req);
      if (!payload) {
        res.status(400).json({ ok: false, error: 'JSON inválido o campo "event" no reconocido' });
        return;
      }

      const token =
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        (typeof req.headers['x-desk-token'] === 'string' ? req.headers['x-desk-token'] : '');

      let targetStore = cloud.getDemoStore();
      let targetUid: string | null = null;
      let tgBot = cloud.getDemoCreds().telegramBotToken;
      let tgChat = cloud.getDemoCreds().telegramChatId;

      if (token) {
        const ctx = await cloud.findContextByWebhookToken(token);
        if (!ctx && cloud.isCloudEnabled()) {
          res.status(401).json({ ok: false, error: 'Webhook token no reconocido' });
          return;
        }
        if (ctx) {
          targetStore = ctx.store;
          targetUid = ctx.uid;
          tgBot = ctx.telegramBotToken;
          tgChat = ctx.telegramChatId;
        }
      } else if (cloud.isCloudEnabled()) {
        res.status(401).json({ ok: false, error: 'Falta parámetro ?token= en la URL del webhook' });
        return;
      }

      const prevSl = targetStore.getSnapshot().activePosition?.currentSL ?? 0;
      const result = targetStore.processWebhook({ ...payload, origin: payload.origin ?? 'TV_LIVE' });

      if (targetUid) {
        cloud.schedulePersist(targetUid, result.isUrgent);
      }

      // Responder 200 OK de inmediato a TradingView (<15ms) y enviar Telegram en segundo plano
      res.json({
        ok: true,
        event: result.event,
        summary: result.summary,
        mt5TicketId: result.mt5Ticket?.ticketId ?? null,
      });

      if (tgBot && tgChat) {
        if (result.openedPosition) {
          void sendTelegramMessage(
            { botToken: tgBot, chatId: tgChat },
            formatOpenPositionTelegram(result.openedPosition, result.mt5Ticket),
          );
        } else if (result.updatedPosition) {
          void sendTelegramMessage(
            { botToken: tgBot, chatId: tgChat },
            formatTrailSlTelegram(result.updatedPosition, prevSl, result.mt5Ticket),
          );
        } else if (result.closedTrade) {
          void sendTelegramMessage(
            { botToken: tgBot, chatId: tgChat },
            formatCloseTradeTelegram(result.closedTrade),
          );
        }
      }
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Puente MT5 (Polling, Telemetría EA y ACK para MetaTrader 5) ──────────────
  app.get('/api/us500/mt5/pending', async (req: Request, res: Response) => {
    try {
      const token =
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        (typeof req.headers['x-desk-token'] === 'string' ? req.headers['x-desk-token'] : '');
      let store = cloud.getDemoStore();
      let uid: string | null = null;
      if (token) {
        const ctx = await cloud.findContextByWebhookToken(token);
        if (!ctx && cloud.isCloudEnabled()) {
          res.status(401).json({ ok: false, error: 'Token MT5 inválido' });
          return;
        }
        if (ctx) {
          store = ctx.store;
          uid = ctx.uid;
        }
      } else {
        const s = await resolveSession(req);
        store = s.store;
        uid = s.uid;
      }

      // Registrar latido de telemetría del EA si viene con parámetros de cuenta/símbolo
      const accountMode = typeof req.query.account === 'string' ? req.query.account : undefined;
      const brokerSymbol = typeof req.query.symbol === 'string' ? req.query.symbol : undefined;
      const eaVersion = typeof req.query.ver === 'string' ? req.query.ver : undefined;
      const balanceNum = typeof req.query.balance === 'string' ? Number(req.query.balance) : undefined;
      const equityNum = typeof req.query.equity === 'string' ? Number(req.query.equity) : undefined;
      if (accountMode || brokerSymbol || eaVersion) {
        store.recordMt5Poll({
          accountMode,
          brokerSymbol,
          eaVersion,
          balance: Number.isFinite(balanceNum) ? balanceNum : undefined,
          equity: Number.isFinite(equityNum) ? equityNum : undefined,
        });
      }

      const { pending, expiredCount } = store.getPendingMt5Tickets();
      if (expiredCount > 0 && uid) {
        cloud.schedulePersist(uid, true);
      }

      const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'json';
      if (format === 'mt5') {
        const cfg = store.getSnapshot().config;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(formatPendingForMql5(pending, cfg.maxSlippagePts));
        return;
      }

      res.json({
        ok: true,
        pending,
        expiredCount,
        serverTime: new Date().toISOString(),
      });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/us500/mt5/ack', async (req: Request, res: Response) => {
    try {
      const token =
        (typeof req.query.token === 'string' ? req.query.token : '') ||
        (typeof req.headers['x-desk-token'] === 'string' ? req.headers['x-desk-token'] : '');
      let store = cloud.getDemoStore();
      let uid: string | null = null;
      let tgBot = cloud.getDemoCreds().telegramBotToken;
      let tgChat = cloud.getDemoCreds().telegramChatId;
      if (token) {
        const ctx = await cloud.findContextByWebhookToken(token);
        if (!ctx && cloud.isCloudEnabled()) {
          res.status(401).json({ ok: false, error: 'Token MT5 inválido' });
          return;
        }
        if (ctx) {
          store = ctx.store;
          uid = ctx.uid;
          tgBot = ctx.telegramBotToken;
          tgChat = ctx.telegramChatId;
        }
      } else {
        const s = await resolveSession(req);
        store = s.store;
        uid = s.uid;
        tgBot = s.telegramBotToken;
        tgChat = s.telegramChatId;
      }

      let body: {
        ticketId?: string;
        mt5OrderNumber?: string;
        mt5FillPrice?: number;
        note?: string;
        status?: 'ACK_MT5' | 'EXPIRED';
      } = {};

      if (typeof req.body === 'string' && req.body.includes('|')) {
        // Formato ligero MQL5: ticketId|status|mt5OrderNumber|mt5FillPrice|note
        const parts = req.body.trim().split('|');
        const stRaw = (parts[1] || 'ACK_MT5').toUpperCase();
        const fillNum = Number(parts[3]);
        body = {
          ticketId: parts[0]?.trim(),
          status: stRaw === 'EXPIRED' ? 'EXPIRED' : 'ACK_MT5',
          mt5OrderNumber: parts[2]?.trim() || undefined,
          mt5FillPrice: Number.isFinite(fillNum) && fillNum > 0 ? fillNum : undefined,
          note: parts.slice(4).join('|').trim() || undefined,
        };
      } else if (typeof req.body === 'string') {
        try {
          body = JSON.parse(req.body);
        } catch {
          body = {};
        }
      } else {
        body = (req.body || {}) as typeof body;
      }

      if (!body.ticketId) {
        res.status(400).json({ ok: false, error: 'Falta ticketId' });
        return;
      }
      const updated = store.ackMt5Ticket(body.ticketId, body);
      if (!updated) {
        res.status(404).json({ ok: false, error: 'Ticket MT5 no encontrado' });
        return;
      }
      if (uid) cloud.schedulePersist(uid, true);

      res.json({ ok: true, ticket: updated });

      if (tgBot && tgChat) {
        const icon = updated.status === 'ACK_MT5' ? '🔌' : '⚠️';
        const msg = [
          `${icon} MT5 ${updated.status} · ${updated.action} (${updated.symbol})`,
          `• Ticket: ${updated.ticketId}${updated.mt5OrderNumber ? ` | Orden #${updated.mt5OrderNumber}` : ''}`,
          updated.mt5FillPrice ? `• Precio fill MT5: ${updated.mt5FillPrice} (${updated.lots} lotes)` : '',
          updated.mt5Note ? `• Detalle: ${updated.mt5Note}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        void sendTelegramMessage({ botToken: tgBot, chatId: tgChat }, msg);
      }
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/us500/mt5/test-ticket', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const body = (req.body || {}) as { action?: 'OPEN_BUY' | 'CLOSE_POSITION'; lots?: number };
      const action = body.action === 'CLOSE_POSITION' ? 'CLOSE_POSITION' : 'OPEN_BUY';
      const lots = typeof body.lots === 'number' && body.lots >= 0.01 ? body.lots : 0.01;
      const ticket = s.store.enqueueMt5DemoTestTicket(action, lots);
      if (s.uid) cloud.schedulePersist(s.uid, true);
      res.json({ ok: true, ticket, snapshot: s.store.getSnapshot() });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Configuración de Riesgo / Lote / MT5 ─────────────────────────────────────
  app.patch('/api/us500/config', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const next = s.store.updateConfig((req.body || {}) as Partial<Us500RiskConfig>);
      if (s.uid) cloud.schedulePersist(s.uid, true);
      res.json({ ok: true, config: next });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Cerrar posición activa manualmente ───────────────────────────────────────
  app.post('/api/us500/position/close', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const body = (req.body || {}) as { exitPrice?: number; reason?: string };
      const closed = s.store.closeActiveManually(body.exitPrice, body.reason || 'MANUAL_CLOSE');
      if (!closed) {
        res.status(400).json({ ok: false, error: 'No hay posición abierta para cerrar' });
        return;
      }
      if (s.uid) cloud.schedulePersist(s.uid, true);
      res.json({ ok: true, trade: closed, snapshot: s.store.getSnapshot() });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Simulador rápido de señales TD Master v2.1 (para pruebas 1-click) ───────
  app.post('/api/us500/simulate', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const body = (req.body || {}) as { scenario?: string };
      const scenario = body.scenario || 'S1_LONG';
      const curPx = s.store.getSnapshot().market.price ?? 6045.5;
      const prevSl = s.store.getSnapshot().activePosition?.currentSL ?? 0;

      let payload: TdMasterWebhookPayload;
      if (scenario === 'S1_LONG') {
        payload = {
          source: 'TD_MASTER_V2_1',
          symbol: 'US500',
          timeframe: '15m',
          event: 'OPEN_LONG',
          barTime: Date.now(),
          price: curPx,
          sma40: Number((curPx - 14.2).toFixed(2)),
          smaSlope: 'UP',
          rsi14: 58.4,
          atr14: 11.8,
          preNyHigh: Number((curPx + 26.5).toFixed(2)),
          preNyLow: Number((curPx - 38.0).toFixed(2)),
          sessionPhase: 'NY_ENTRY',
          hasBullDivS3: false,
          hasBearDivS3: false,
          setup: 'S1_BASE_TP',
          setupFamily: 'S1',
          direction: 'LONG',
          entryPrice: curPx,
          stopLoss: Number((curPx - 14.5).toFixed(2)),
          takeProfit: Number((curPx + 26.5).toFixed(2)),
          tpDynamicSma: false,
          slPts: 14.5,
          origin: 'SIM',
        };
      } else if (scenario === 'S3_SHORT') {
        payload = {
          source: 'TD_MASTER_V2_1',
          symbol: 'US500',
          timeframe: '15m',
          event: 'OPEN_SHORT',
          barTime: Date.now(),
          price: curPx,
          sma40: Number((curPx - 28.0).toFixed(2)),
          smaSlope: 'UP',
          rsi14: 69.2,
          atr14: 12.6,
          preNyHigh: Number((curPx + 18.0).toFixed(2)),
          preNyLow: Number((curPx - 45.0).toFixed(2)),
          sessionPhase: 'NY_ENTRY',
          hasBullDivS3: false,
          hasBearDivS3: true,
          setup: 'S3_DBL_FRAC_DIV',
          setupFamily: 'S3',
          direction: 'SHORT',
          entryPrice: curPx,
          stopLoss: Number((curPx + 15.0).toFixed(2)),
          takeProfit: Number((curPx - 28.0).toFixed(2)),
          tpDynamicSma: true,
          slPts: 15.0,
          origin: 'SIM',
        };
      } else if (scenario === 'TRAIL_SL') {
        const active = s.store.getSnapshot().activePosition;
        if (!active) {
          res.status(400).json({ ok: false, error: 'Abre una posición primero para probar Trailing SL' });
          return;
        }
        const nextPx = active.direction === 'LONG' ? active.entryPrice + 18 : active.entryPrice - 18;
        const nextSl = active.direction === 'LONG' ? active.entryPrice + 4 : active.entryPrice - 4;
        payload = {
          source: 'TD_MASTER_V2_1',
          symbol: 'US500',
          timeframe: '15m',
          event: 'UPDATE_SL',
          barTime: Date.now(),
          price: Number(nextPx.toFixed(2)),
          sessionPhase: 'NY_MANAGE',
          setup: active.setup,
          direction: active.direction,
          oldStopLoss: active.currentSL,
          newStopLoss: Number(nextSl.toFixed(2)),
          trailMoves: active.trailMoves + 1,
          origin: 'SIM',
        };
      } else if (scenario === 'CLOSE_TP' || scenario === 'CLOSE_SL') {
        const active = s.store.getSnapshot().activePosition;
        if (!active) {
          res.status(400).json({ ok: false, error: 'No hay posición abierta para cerrar en simulación' });
          return;
        }
        const isWin = scenario === 'CLOSE_TP';
        const exitPx = isWin
          ? (active.takeProfit ?? (active.direction === 'LONG' ? active.entryPrice + 24 : active.entryPrice - 24))
          : active.currentSL;
        payload = {
          source: 'TD_MASTER_V2_1',
          symbol: 'US500',
          timeframe: '15m',
          event: 'CLOSE_POSITION',
          barTime: Date.now(),
          price: Number(exitPx.toFixed(2)),
          sessionPhase: 'NY_MANAGE',
          setup: active.setup,
          direction: active.direction,
          closeReason: isWin ? 'TAKE_PROFIT' : active.trailMoves > 0 ? 'TRAILING_STOP' : 'STOP_LOSS',
          exitPrice: Number(exitPx.toFixed(2)),
          origin: 'SIM',
        };
      } else {
        payload = {
          source: 'TD_MASTER_V2_1',
          symbol: 'US500',
          timeframe: '15m',
          event: 'HEARTBEAT_15M',
          barTime: Date.now(),
          price: Number((curPx + 2.5).toFixed(2)),
          sma40: Number((curPx - 12.0).toFixed(2)),
          smaSlope: 'UP',
          rsi14: 56.1,
          atr14: 11.4,
          preNyHigh: Number((curPx + 26.5).toFixed(2)),
          preNyLow: Number((curPx - 38.0).toFixed(2)),
          sessionPhase: 'NY_ENTRY',
          origin: 'SIM',
        };
      }

      const result = s.store.processWebhook(payload);
      if (s.uid) cloud.schedulePersist(s.uid, true);

      if (s.telegramBotToken && s.telegramChatId) {
        if (result.openedPosition) {
          void sendTelegramMessage(
            { botToken: s.telegramBotToken, chatId: s.telegramChatId },
            formatOpenPositionTelegram(result.openedPosition, result.mt5Ticket),
          );
        } else if (result.updatedPosition) {
          void sendTelegramMessage(
            { botToken: s.telegramBotToken, chatId: s.telegramChatId },
            formatTrailSlTelegram(result.updatedPosition, prevSl, result.mt5Ticket),
          );
        } else if (result.closedTrade) {
          void sendTelegramMessage(
            { botToken: s.telegramBotToken, chatId: s.telegramChatId },
            formatCloseTradeTelegram(result.closedTrade),
          );
        }
      }

      res.json({ ok: true, result, snapshot: s.store.getSnapshot() });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/us500/simulated', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const removed = s.store.clearSimulatedData();
      if (s.uid) cloud.schedulePersist(s.uid, true);
      res.json({ ok: true, removed, snapshot: s.store.getSnapshot() });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Agente US500 Head Quant (Observador & Optimizador) ──────────────────────
  app.get('/api/us500/head-quant', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope.toUpperCase() : 'ALL';
      const scope = scopeRaw === 'TV_LIVE' || scopeRaw === 'SIM' ? scopeRaw : 'ALL';
      const report = s.store.runHeadQuant(scope);
      res.json({ ok: true, report });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/us500/head-quant/analyze', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const body = (req.body || {}) as {
        scope?: 'ALL' | 'TV_LIVE' | 'SIM';
        useAi?: boolean;
        sendTelegram?: boolean;
      };
      const scope = body.scope === 'TV_LIVE' || body.scope === 'SIM' ? body.scope : 'ALL';
      let report = s.store.runHeadQuant(scope);
      let aiError: string | null = null;

      if (body.useAi !== false && s.geminiApiKey) {
        const aiRes = await generateHeadQuantAiNarrative(report, s.geminiApiKey, s.geminiModel);
        if (aiRes.ok && aiRes.narrative) {
          report = s.store.runHeadQuant(scope, aiRes.narrative, aiRes.model);
        } else {
          aiError = aiRes.error ?? 'Error ejecutando Gemini IA';
        }
      }

      if (s.uid) cloud.schedulePersist(s.uid, true);

      let telegramSent = false;
      let telegramError: string | null = null;
      if (body.sendTelegram && s.telegramBotToken && s.telegramChatId) {
        const tg = await sendTelegramMessage(
          { botToken: s.telegramBotToken, chatId: s.telegramChatId },
          formatHeadQuantTelegram(report),
        );
        telegramSent = tg.ok;
        telegramError = tg.error ?? null;
      }

      res.json({ ok: true, report, aiError, telegramSent, telegramError });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Exportar Bitácora CSV ────────────────────────────────────────────────────
  app.get('/api/us500/trades/export.csv', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope.toUpperCase() : 'ALL';
      const scope = scopeRaw === 'TV_LIVE' || scopeRaw === 'SIM' ? scopeRaw : 'ALL';
      const csv = s.store.exportTradesCsv(scope);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="us500_mini_desk_trades_${scope.toLowerCase()}.csv"`);
      res.send(csv);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Secretos del usuario (Telegram / Gemini IA) ──────────────────────────────
  app.post('/api/us500/secrets', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const body = req.body || {};
      if (s.uid) {
        const ctx = await cloud.updateUserSecrets(s.uid, body);
        res.json({
          ok: true,
          hasGeminiKey: Boolean(ctx.geminiApiKey),
          geminiModel: ctx.geminiModel,
          hasTelegram: Boolean(ctx.telegramBotToken && ctx.telegramChatId),
        });
      } else {
        cloud.updateDemoSecrets(body);
        const creds = cloud.getDemoCreds();
        res.json({
          ok: true,
          hasGeminiKey: Boolean(creds.geminiApiKey),
          geminiModel: creds.geminiModel,
          hasTelegram: Boolean(creds.telegramBotToken && creds.telegramChatId),
        });
      }
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/us500/telegram/test', async (req: Request, res: Response) => {
    try {
      const s = await resolveSession(req);
      const tg = await sendTelegramMessage(
        { botToken: s.telegramBotToken, chatId: s.telegramChatId },
        '✅ US500 Mini-Desk (TD Master v2.1 · S1+S3) conectado correctamente a Telegram.',
      );
      res.status(tg.ok ? 200 : 400).json(tg);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Descargar scripts Pine Script v6 directamente desde la consola ──────────
  app.get('/api/us500/pinescript/:kind', (req: Request, res: Response) => {
    const kind = req.params.kind;
    const filename =
      kind === 'backtest'
        ? '03_td_master_v2_1_pro_backtest.pine'
        : kind === 'webhook'
          ? '04_us500_mini_desk_live_webhook.pine'
          : null;
    if (!filename) {
      res.status(404).json({ ok: false, error: 'Script no encontrado' });
      return;
    }
    const fullPath = path.join(PINE_DIR, filename);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ ok: false, error: 'Archivo Pine no disponible' });
      return;
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(fs.readFileSync(fullPath, 'utf-8'));
  });

  // ── Descargar Expert Advisor MT5 (.mq5) directamente desde la consola ────────
  app.get('/api/us500/mt5/ea', (_req: Request, res: Response) => {
    const fullPath = path.join(MT5_DIR, 'US500_MiniDesk_MT5_Bridge.mq5');
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ ok: false, error: 'Expert Advisor .mq5 no disponible' });
      return;
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="US500_MiniDesk_MT5_Bridge.mq5"');
    res.send(fs.readFileSync(fullPath, 'utf-8'));
  });

  // ── Archivos estáticos ───────────────────────────────────────────────────────
  app.use(express.static(PUBLIC_DIR));
  app.get('/', (_req: Request, res: Response) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  return { app, cloud };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const port = Number(process.env.PORT || 8080);
  const { app, cloud } = createUs500Server();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`US500 Mini-Desk (TD Master v2.1 S1+S3) listening on http://0.0.0.0:${port}`);
  });

  const shutdown = async () => {
    await cloud.flushAllDirty();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}
