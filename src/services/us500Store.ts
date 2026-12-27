import crypto from 'node:crypto';
import {
  HeadQuantReport,
  Mt5BridgeTelemetry,
  Mt5OrderTicket,
  TdMasterWebhookPayload,
  TradeOrigin,
  Us500ActivePosition,
  Us500ClosedTrade,
  Us500DeskStateSnapshot,
  Us500Direction,
  Us500MarketState,
  Us500RiskConfig,
  Us500SetupFamily,
  WebhookLogEntry,
} from '../types/us500.js';
import {
  acknowledgeMt5Ticket,
  buildMt5Ticket,
  expireStaleMt5Tickets,
  pushMt5Ticket,
} from './mt5Bridge.js';
import { buildHeadQuantReport } from './headQuantAgent.js';

const MAX_TRADES = 500;
const MAX_LOGS = 80;
const MAX_DEDUP_KEYS = 80;
const MT5_ONLINE_WINDOW_MS = 45_000;
const S3_DYNAMIC_TP_MIN_DELTA_PTS = 1.0;

export interface WebhookProcessResult {
  accepted: boolean;
  deduplicated?: boolean;
  event: string;
  summary: string;
  isUrgent: boolean;
  openedPosition?: Us500ActivePosition;
  closedTrade?: Us500ClosedTrade;
  updatedPosition?: Us500ActivePosition;
  mt5Ticket?: Mt5OrderTicket;
}

function round2(v: number): number {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : 0;
}

function formatEtTime(isoOrMs: string | number): string {
  try {
    const dt = new Date(isoOrMs);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const hh = parts.find((p) => p.type === 'hour')?.value ?? '09';
    const mm = parts.find((p) => p.type === 'minute')?.value ?? '30';
    return `${hh}:${mm}`;
  } catch {
    return '09:30';
  }
}

function defaultRiskConfig(): Us500RiskConfig {
  return {
    initialCapital: 10000,
    sizingMode: 'FIXED_LOT',
    fixedLots: 1.0,
    riskPct: 1.0,
    pointValueUsd: 1.0,
    commissionPerLot: 0.25,
    magicNumber: 50021,
    mt5Symbol: '#usspx500',
    mt5Enabled: true,
    openTicketTtlSec: 120,
    maxSlippagePts: 5.0,
    maxDailyTrades: 6,
    minSlPts: 8,
    maxSlPts: 50,
  };
}

function defaultMarketState(): Us500MarketState {
  return {
    symbol: 'US500',
    timeframe: '15m',
    price: null,
    sma40: null,
    smaSlope: 'FLAT',
    rsi14: null,
    atr14: null,
    preNyHigh: null,
    preNyLow: null,
    sessionPhase: 'PRE_NY',
    hasBullDivS3: false,
    hasBearDivS3: false,
    tradesToday: 0,
    lastEvent: null,
    lastBarTime: null,
    lastWebhookAt: null,
    webhookCount: 0,
    liveConnected: false,
  };
}

function defaultMt5Telemetry(): Mt5BridgeTelemetry {
  return {
    connected: false,
    lastPollAt: null,
    accountMode: 'UNKNOWN',
    brokerSymbol: null,
    eaVersion: null,
    balance: null,
    equity: null,
  };
}

/**
 * Motor de estado y ejecución Paper/MT5 para US500 Mini-Desk (TD Master v2.1 · S1+S3).
 * Incluye las 4 salvaguardas de producción para MT5:
 *  1) Deduplicación de webhooks por (event + barTime + clave)
 *  2) Expiración TTL en entradas OPEN_BUY/OPEN_SELL
 *  3) Parámetro maxSlippagePts transmitido al EA de MT5
 *  4) Sincronización automática de TP dinámico S3 (SMA 40) vía MODIFY_TP
 */
export class Us500MiniDeskStore {
  private market: Us500MarketState = defaultMarketState();
  private config: Us500RiskConfig = defaultRiskConfig();
  private activePosition: Us500ActivePosition | null = null;
  private trades: Us500ClosedTrade[] = [];
  private mt5Queue: Mt5OrderTicket[] = [];
  private mt5Telemetry: Mt5BridgeTelemetry = defaultMt5Telemetry();
  private webhookLogs: WebhookLogEntry[] = [];
  private recentEventKeys: string[] = [];
  private lastHeadQuantReport: HeadQuantReport | null = null;
  private updatedAt: string = new Date().toISOString();

  public getCurrentEquity(): number {
    const realized = this.trades.reduce((acc, t) => acc + t.pnlUsd, 0);
    return round2(this.config.initialCapital + realized);
  }

  public computeLots(slPts: number): { lots: number; riskUsd: number } {
    const safeSl = Math.max(slPts, 0.5);
    const ptVal = Math.max(this.config.pointValueUsd, 0.01);
    if (this.config.sizingMode === 'RISK_PCT') {
      const equity = Math.max(this.getCurrentEquity(), 100);
      const riskBudget = equity * (this.config.riskPct / 100);
      const rawLots = riskBudget / (safeSl * ptVal);
      const lots = Math.max(0.01, Math.min(100, Number(rawLots.toFixed(2))));
      return { lots, riskUsd: round2(lots * safeSl * ptVal) };
    }
    const lots = Math.max(0.01, Number(this.config.fixedLots.toFixed(2)));
    return { lots, riskUsd: round2(lots * safeSl * ptVal) };
  }

  public updateConfig(patch: Partial<Us500RiskConfig>): Us500RiskConfig {
    if (typeof patch.initialCapital === 'number' && patch.initialCapital >= 100) {
      this.config.initialCapital = round2(patch.initialCapital);
    }
    if (patch.sizingMode === 'FIXED_LOT' || patch.sizingMode === 'RISK_PCT') {
      this.config.sizingMode = patch.sizingMode;
    }
    if (typeof patch.fixedLots === 'number' && patch.fixedLots >= 0.01) {
      this.config.fixedLots = round2(patch.fixedLots);
    }
    if (typeof patch.riskPct === 'number' && patch.riskPct >= 0.1 && patch.riskPct <= 10) {
      this.config.riskPct = round2(patch.riskPct);
    }
    if (typeof patch.pointValueUsd === 'number' && patch.pointValueUsd > 0) {
      this.config.pointValueUsd = round2(patch.pointValueUsd);
    }
    if (typeof patch.commissionPerLot === 'number' && patch.commissionPerLot >= 0) {
      this.config.commissionPerLot = round2(patch.commissionPerLot);
    }
    if (typeof patch.magicNumber === 'number' && Number.isInteger(patch.magicNumber) && patch.magicNumber > 0) {
      this.config.magicNumber = patch.magicNumber;
    }
    if (typeof patch.mt5Symbol === 'string' && patch.mt5Symbol.trim().length > 0) {
      this.config.mt5Symbol = patch.mt5Symbol.trim().slice(0, 24);
    }
    if (typeof patch.mt5Enabled === 'boolean') {
      this.config.mt5Enabled = patch.mt5Enabled;
    }
    if (typeof patch.openTicketTtlSec === 'number' && patch.openTicketTtlSec >= 15 && patch.openTicketTtlSec <= 3600) {
      this.config.openTicketTtlSec = Math.round(patch.openTicketTtlSec);
    }
    if (typeof patch.maxSlippagePts === 'number' && patch.maxSlippagePts >= 0.5 && patch.maxSlippagePts <= 50) {
      this.config.maxSlippagePts = round2(patch.maxSlippagePts);
    }
    this.updatedAt = new Date().toISOString();
    return { ...this.config };
  }

  private buildDedupKey(raw: TdMasterWebhookPayload): string | null {
    if (raw.event === 'HEARTBEAT_15M') return null;
    if (typeof raw.barTime !== 'number' || !Number.isFinite(raw.barTime)) return null;
    const sub =
      raw.event === 'UPDATE_SL'
        ? `${raw.newStopLoss ?? ''}_${raw.trailMoves ?? ''}`
        : raw.event === 'CLOSE_POSITION'
          ? `${raw.closeReason ?? ''}_${raw.exitPrice ?? ''}`
          : `${raw.setup ?? ''}_${raw.entryPrice ?? ''}`;
    return `${raw.event}|${raw.barTime}|${sub}`;
  }

  public processWebhook(raw: TdMasterWebhookPayload, nowMs = Date.now()): WebhookProcessResult {
    const nowIso = new Date(nowMs).toISOString();
    const origin: TradeOrigin = raw.origin === 'SIM' ? 'SIM' : 'TV_LIVE';
    const event = raw.event;

    // Salvaguarda 1: Deduplicación de reintentos TradingView sobre la misma vela 15m
    if (origin === 'TV_LIVE') {
      const dedupKey = this.buildDedupKey(raw);
      if (dedupKey) {
        if (this.recentEventKeys.includes(dedupKey)) {
          const dupSummary = `Duplicado ignorado (${event} · barTime ${raw.barTime})`;
          this.webhookLogs = [
            {
              id: `WH-${nowMs.toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
              receivedAt: nowIso,
              origin,
              event,
              price: typeof raw.price === 'number' ? round2(raw.price) : this.market.price,
              setup: raw.setup || this.activePosition?.setup || null,
              summary: dupSummary,
            },
            ...this.webhookLogs,
          ].slice(0, MAX_LOGS);
          return {
            accepted: true,
            deduplicated: true,
            event,
            summary: dupSummary,
            isUrgent: false,
          };
        }
        this.recentEventKeys = [dedupKey, ...this.recentEventKeys].slice(0, MAX_DEDUP_KEYS);
      }
    }

    // 1) Actualizar cinta de mercado US500 15m
    if (typeof raw.price === 'number' && Number.isFinite(raw.price)) {
      this.market.price = round2(raw.price);
    }
    if (typeof raw.sma40 === 'number' && Number.isFinite(raw.sma40)) {
      this.market.sma40 = round2(raw.sma40);
    }
    if (raw.smaSlope === 'UP' || raw.smaSlope === 'DOWN' || raw.smaSlope === 'FLAT') {
      this.market.smaSlope = raw.smaSlope;
    }
    if (typeof raw.rsi14 === 'number' && Number.isFinite(raw.rsi14)) {
      this.market.rsi14 = round2(raw.rsi14);
    }
    if (typeof raw.atr14 === 'number' && Number.isFinite(raw.atr14)) {
      this.market.atr14 = round2(raw.atr14);
    }
    if (raw.preNyHigh !== undefined) {
      this.market.preNyHigh = typeof raw.preNyHigh === 'number' ? round2(raw.preNyHigh) : null;
    }
    if (raw.preNyLow !== undefined) {
      this.market.preNyLow = typeof raw.preNyLow === 'number' ? round2(raw.preNyLow) : null;
    }
    if (raw.sessionPhase === 'NY_ENTRY' || raw.sessionPhase === 'NY_MANAGE' || raw.sessionPhase === 'PRE_NY') {
      this.market.sessionPhase = raw.sessionPhase;
    }
    if (typeof raw.hasBullDivS3 === 'boolean') this.market.hasBullDivS3 = raw.hasBullDivS3;
    if (typeof raw.hasBearDivS3 === 'boolean') this.market.hasBearDivS3 = raw.hasBearDivS3;
    if (typeof raw.tradesToday === 'number' && Number.isFinite(raw.tradesToday)) {
      this.market.tradesToday = raw.tradesToday;
    }
    if (typeof raw.barTime === 'number' && Number.isFinite(raw.barTime)) {
      this.market.lastBarTime = raw.barTime;
    }

    this.market.lastEvent = event;
    this.market.lastWebhookAt = nowIso;
    this.market.webhookCount += 1;
    if (origin === 'TV_LIVE') this.market.liveConnected = true;

    if (this.activePosition && this.market.price !== null) {
      this.updateActiveMarkToMarket(this.market.price);
    }

    let result: WebhookProcessResult = {
      accepted: true,
      event,
      summary: `Latido 15m US500 @ ${this.market.price ?? '—'}`,
      isUrgent: false,
    };

    if (event === 'OPEN_LONG' || event === 'OPEN_SHORT') {
      const direction: Us500Direction = event === 'OPEN_LONG' ? 'LONG' : 'SHORT';
      const entryPrice = round2(
        typeof raw.entryPrice === 'number' ? raw.entryPrice : (this.market.price ?? 0),
      );
      const stopLoss = round2(
        typeof raw.stopLoss === 'number'
          ? raw.stopLoss
          : direction === 'LONG'
            ? entryPrice - 15
            : entryPrice + 15,
      );
      const slPts = round2(
        typeof raw.slPts === 'number' && raw.slPts > 0
          ? raw.slPts
          : Math.abs(entryPrice - stopLoss),
      );
      const setup = raw.setup || (raw.setupFamily === 'S3' ? 'S3_DBL_FRAC_DIV' : 'S1_BASE_TP');
      const setupFamily: Us500SetupFamily =
        raw.setupFamily === 'S3' || setup.startsWith('S3') ? 'S3' : 'S1';
      const takeProfit =
        typeof raw.takeProfit === 'number' && Number.isFinite(raw.takeProfit)
          ? round2(raw.takeProfit)
          : null;

      if (this.activePosition) {
        this.closeActiveInternal(entryPrice, 'REPLACED_BY_NEW_SIGNAL', nowIso);
      }

      const { lots, riskUsd } = this.computeLots(slPts);
      const tradeId = `US500-${nowMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const mt5Ticket = buildMt5Ticket({
        tradeId,
        action: direction === 'LONG' ? 'OPEN_BUY' : 'OPEN_SELL',
        price: entryPrice,
        stopLoss,
        takeProfit,
        lots,
        setup,
        origin,
        config: this.config,
        nowMs,
      });
      this.mt5Queue = pushMt5Ticket(this.mt5Queue, mt5Ticket);

      const entryTimeIso =
        typeof raw.barTime === 'number' && raw.barTime > 1_000_000_000_000
          ? new Date(raw.barTime).toISOString()
          : nowIso;

      const pos: Us500ActivePosition = {
        id: tradeId,
        origin,
        setup,
        setupFamily,
        direction,
        entryTime: entryTimeIso,
        entryHourEt: formatEtTime(entryTimeIso),
        entryPrice,
        initialSL: stopLoss,
        currentSL: stopLoss,
        takeProfit,
        tpDynamicSma: Boolean(raw.tpDynamicSma || setupFamily === 'S3'),
        slPts,
        lots,
        riskUsd,
        trailMoves: 0,
        mfePts: 0,
        maePts: 0,
        unrealizedPts: 0,
        unrealizedUsd: 0,
        unrealizedR: 0,
        mt5TicketId: mt5Ticket.ticketId,
      };
      this.activePosition = pos;
      this.market.tradesToday += 1;

      result = {
        accepted: true,
        event,
        summary: `${direction === 'LONG' ? '▲ LONG' : '▼ SHORT'} ${setup} @ ${entryPrice} | SL ${stopLoss} (${slPts} pts) | ${lots} lotes`,
        isUrgent: true,
        openedPosition: { ...pos },
        mt5Ticket,
      };
    } else if (event === 'UPDATE_SL') {
      if (this.activePosition && typeof raw.newStopLoss === 'number') {
        const oldSl = this.activePosition.currentSL;
        this.activePosition.currentSL = round2(raw.newStopLoss);
        this.activePosition.trailMoves =
          typeof raw.trailMoves === 'number'
            ? raw.trailMoves
            : this.activePosition.trailMoves + 1;

        const mt5Ticket = buildMt5Ticket({
          tradeId: this.activePosition.id,
          action: 'MODIFY_SL',
          price: this.market.price,
          stopLoss: this.activePosition.currentSL,
          takeProfit: this.activePosition.takeProfit,
          lots: this.activePosition.lots,
          setup: this.activePosition.setup,
          origin,
          config: this.config,
          note: `Trailing SL #${this.activePosition.trailMoves}: ${oldSl} → ${this.activePosition.currentSL}`,
          nowMs,
        });
        this.mt5Queue = pushMt5Ticket(this.mt5Queue, mt5Ticket);

        result = {
          accepted: true,
          event,
          summary: `Trailing SL #${this.activePosition.trailMoves} (${this.activePosition.direction}): ${oldSl} → ${this.activePosition.currentSL}`,
          isUrgent: true,
          updatedPosition: { ...this.activePosition },
          mt5Ticket,
        };
      } else {
        result = {
          accepted: true,
          event,
          summary: 'UPDATE_SL recibido sin posición abierta local',
          isUrgent: false,
        };
      }
    } else if (event === 'CLOSE_POSITION') {
      if (this.activePosition) {
        const exitPrice = round2(
          typeof raw.exitPrice === 'number' ? raw.exitPrice : (this.market.price ?? this.activePosition.entryPrice),
        );
        const closeReason = raw.closeReason || 'CLOSE_SIGNAL';
        const exitTimeIso =
          typeof raw.barTime === 'number' && raw.barTime > 1_000_000_000_000
            ? new Date(raw.barTime).toISOString()
            : nowIso;
        const closed = this.closeActiveInternal(exitPrice, closeReason, exitTimeIso, raw.pnlPts, raw.rMultiple);

        const mt5Ticket = buildMt5Ticket({
          tradeId: closed.id,
          action: 'CLOSE_POSITION',
          price: exitPrice,
          stopLoss: null,
          takeProfit: null,
          lots: closed.lots,
          setup: closed.setup,
          origin,
          config: this.config,
          note: `Cierre ${closeReason} (${closed.pnlPts >= 0 ? '+' : ''}${closed.pnlPts} pts)`,
          nowMs,
        });
        this.mt5Queue = pushMt5Ticket(this.mt5Queue, mt5Ticket);

        result = {
          accepted: true,
          event,
          summary: `CIERRE ${closed.direction} (${closeReason}) @ ${exitPrice} | ${closed.pnlPts >= 0 ? '+' : ''}${closed.pnlPts} pts (${closed.pnlUsd >= 0 ? '+' : ''}$${closed.pnlUsd})`,
          isUrgent: true,
          closedTrade: closed,
          mt5Ticket,
        };
      } else {
        result = {
          accepted: true,
          event,
          summary: `CLOSE_POSITION (${raw.closeReason || 'SIGNAL'}) recibido sin posición activa`,
          isUrgent: false,
        };
      }
    } else if (event === 'HEARTBEAT_15M') {
      // Salvaguarda 4: Sincronizar TP dinámico S3 (SMA 40) con MT5 si se movió >= 1.0 pt
      let tpTicket: Mt5OrderTicket | undefined;
      if (
        this.activePosition &&
        this.activePosition.tpDynamicSma &&
        this.market.sma40 !== null &&
        this.market.price !== null
      ) {
        const sma = this.market.sma40;
        const curPx = this.market.price;
        const validSide =
          this.activePosition.direction === 'LONG' ? sma > curPx + 0.5 : sma < curPx - 0.5;
        const prevTp = this.activePosition.takeProfit;
        const movedEnough =
          prevTp === null || Math.abs(sma - prevTp) >= S3_DYNAMIC_TP_MIN_DELTA_PTS;

        if (validSide && movedEnough) {
          this.activePosition.takeProfit = sma;
          tpTicket = buildMt5Ticket({
            tradeId: this.activePosition.id,
            action: 'MODIFY_TP',
            price: curPx,
            stopLoss: this.activePosition.currentSL,
            takeProfit: sma,
            lots: this.activePosition.lots,
            setup: this.activePosition.setup,
            origin,
            config: this.config,
            note: `TP Dinámico S3 (SMA 40): ${prevTp ?? '—'} → ${sma}`,
            nowMs,
          });
          this.mt5Queue = pushMt5Ticket(this.mt5Queue, tpTicket);
        }
      }

      result = {
        accepted: true,
        event,
        summary: tpTicket
          ? `Latido 15m · TP Dinámico S3 actualizado a SMA 40 (${this.market.sma40})`
          : `Latido 15m · US500 ${this.market.price ?? '—'} · SMA40 ${this.market.sma40 ?? '—'} (${this.market.smaSlope}) · RSI ${this.market.rsi14 ?? '—'} · ${this.market.sessionPhase}`,
        isUrgent: Boolean(tpTicket),
        mt5Ticket: tpTicket,
      };
    }

    this.webhookLogs = [
      {
        id: `WH-${nowMs.toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
        receivedAt: nowIso,
        origin,
        event,
        price: this.market.price,
        setup: raw.setup || this.activePosition?.setup || null,
        summary: result.summary,
      },
      ...this.webhookLogs,
    ].slice(0, MAX_LOGS);

    this.updatedAt = nowIso;
    return result;
  }

  private updateActiveMarkToMarket(price: number): void {
    if (!this.activePosition) return;
    const pos = this.activePosition;
    const pts = pos.direction === 'LONG' ? price - pos.entryPrice : pos.entryPrice - price;
    pos.unrealizedPts = round2(pts);
    pos.unrealizedUsd = round2(pts * pos.lots * this.config.pointValueUsd);
    pos.unrealizedR = pos.slPts > 0 ? round2(pts / pos.slPts) : 0;
    if (pts > pos.mfePts) pos.mfePts = round2(pts);
    if (pts < 0 && Math.abs(pts) > pos.maePts) pos.maePts = round2(Math.abs(pts));
  }

  private closeActiveInternal(
    exitPrice: number,
    closeReason: string,
    exitTimeIso: string,
    overridePts?: number | null,
    overrideR?: number | null,
  ): Us500ClosedTrade {
    const pos = this.activePosition!;
    this.updateActiveMarkToMarket(exitPrice);

    const calcPts = pos.direction === 'LONG' ? exitPrice - pos.entryPrice : pos.entryPrice - exitPrice;
    const pnlPts =
      typeof overridePts === 'number' && Number.isFinite(overridePts) ? round2(overridePts) : round2(calcPts);
    const commissionUsd = round2(this.config.commissionPerLot * pos.lots * 2);
    const pnlUsd = round2(pnlPts * pos.lots * this.config.pointValueUsd - commissionUsd);
    const rMultiple =
      typeof overrideR === 'number' && Number.isFinite(overrideR)
        ? round2(overrideR)
        : pos.slPts > 0
          ? round2(pnlPts / pos.slPts)
          : 0;
    const durationMin = Math.max(
      1,
      Math.round((new Date(exitTimeIso).getTime() - new Date(pos.entryTime).getTime()) / 60000),
    );

    const closed: Us500ClosedTrade = {
      id: pos.id,
      origin: pos.origin,
      setup: pos.setup,
      setupFamily: pos.setupFamily,
      direction: pos.direction,
      entryTime: pos.entryTime,
      exitTime: exitTimeIso,
      entryHourEt: pos.entryHourEt,
      durationMin,
      entryPrice: pos.entryPrice,
      exitPrice,
      initialSL: pos.initialSL,
      finalSL: pos.currentSL,
      takeProfit: pos.takeProfit,
      slPts: pos.slPts,
      lots: pos.lots,
      pnlPts,
      pnlUsd,
      commissionUsd,
      rMultiple,
      mfePts: Math.max(pos.mfePts, pnlPts > 0 ? pnlPts : 0),
      maePts: Math.max(pos.maePts, pnlPts < 0 ? Math.abs(pnlPts) : 0),
      trailMoves: pos.trailMoves,
      closeReason,
    };

    this.trades = [closed, ...this.trades].slice(0, MAX_TRADES);
    this.activePosition = null;
    this.lastHeadQuantReport = buildHeadQuantReport(this.trades, this.config.initialCapital, 'ALL');
    return closed;
  }

  public closeActiveManually(exitPrice?: number, reason = 'MANUAL_CLOSE'): Us500ClosedTrade | null {
    if (!this.activePosition) return null;
    const px =
      typeof exitPrice === 'number' && Number.isFinite(exitPrice)
        ? exitPrice
        : (this.market.price ?? this.activePosition.entryPrice);
    const res = this.processWebhook({
      event: 'CLOSE_POSITION',
      price: px,
      exitPrice: px,
      closeReason: reason,
      origin: this.activePosition.origin,
    });
    return res.closedTrade ?? null;
  }

  /**
   * Genera un ticket de prueba REAL en cola MT5 (0.01 lote por defecto o CLOSE_POSITION)
   * para verificar la ejecución punta a punta en cuenta Demo sin esperar la sesión NY.
   */
  public enqueueMt5DemoTestTicket(action: 'OPEN_BUY' | 'CLOSE_POSITION', lots = 0.01): Mt5OrderTicket {
    const px = this.market.price;
    const sl = action === 'OPEN_BUY' && px !== null ? round2(px - 20) : null;
    const tp = action === 'OPEN_BUY' && px !== null ? round2(px + 25) : null;
    const ticket = buildMt5Ticket({
      tradeId: `DEMO-TEST-${Date.now().toString(36).toUpperCase()}`,
      action,
      price: px,
      stopLoss: sl,
      takeProfit: tp,
      lots: Math.max(0.01, round2(lots)),
      setup: 'MT5_DEMO_TEST',
      origin: 'TV_LIVE',
      config: { ...this.config, mt5Enabled: true },
      note: 'Prueba manual de conectividad hacia MT5 Demo',
    });
    this.mt5Queue = pushMt5Ticket(this.mt5Queue, ticket);
    this.updatedAt = new Date().toISOString();
    return ticket;
  }

  public recordMt5Poll(info: {
    accountMode?: string;
    brokerSymbol?: string;
    eaVersion?: string;
    balance?: number;
    equity?: number;
  }): void {
    const nowIso = new Date().toISOString();
    const modeRaw = (info.accountMode || '').toUpperCase();
    const accountMode: Mt5BridgeTelemetry['accountMode'] =
      modeRaw === 'DEMO' ? 'DEMO' : modeRaw === 'REAL' ? 'REAL' : this.mt5Telemetry.accountMode;
    this.mt5Telemetry = {
      connected: true,
      lastPollAt: nowIso,
      accountMode,
      brokerSymbol: info.brokerSymbol?.trim() || this.mt5Telemetry.brokerSymbol,
      eaVersion: info.eaVersion?.trim() || this.mt5Telemetry.eaVersion,
      balance: typeof info.balance === 'number' && Number.isFinite(info.balance) ? round2(info.balance) : this.mt5Telemetry.balance,
      equity: typeof info.equity === 'number' && Number.isFinite(info.equity) ? round2(info.equity) : this.mt5Telemetry.equity,
    };
  }

  public getMt5Telemetry(nowMs = Date.now()): Mt5BridgeTelemetry {
    const lastMs = this.mt5Telemetry.lastPollAt ? Date.parse(this.mt5Telemetry.lastPollAt) : 0;
    const connected = lastMs > 0 && nowMs - lastMs <= MT5_ONLINE_WINDOW_MS;
    return { ...this.mt5Telemetry, connected };
  }

  public clearSimulatedData(): { removedTrades: number; removedTickets: number } {
    const beforeT = this.trades.length;
    const beforeQ = this.mt5Queue.length;
    this.trades = this.trades.filter((t) => t.origin !== 'SIM');
    this.mt5Queue = this.mt5Queue.filter((q) => q.origin !== 'SIM');
    this.webhookLogs = this.webhookLogs.filter((l) => l.origin !== 'SIM');
    if (this.activePosition?.origin === 'SIM') {
      this.activePosition = null;
    }
    this.lastHeadQuantReport = buildHeadQuantReport(this.trades, this.config.initialCapital, 'ALL');
    this.updatedAt = new Date().toISOString();
    return {
      removedTrades: beforeT - this.trades.length,
      removedTickets: beforeQ - this.mt5Queue.length,
    };
  }

  public getPendingMt5Tickets(nowMs = Date.now()): { pending: Mt5OrderTicket[]; expiredCount: number } {
    const expiredCount = expireStaleMt5Tickets(this.mt5Queue, nowMs);
    if (expiredCount > 0) this.updatedAt = new Date(nowMs).toISOString();
    return {
      pending: this.mt5Queue.filter((t) => t.status === 'PENDING_MT5'),
      expiredCount,
    };
  }

  public ackMt5Ticket(
    ticketId: string,
    payload: { mt5OrderNumber?: string; mt5FillPrice?: number; note?: string; status?: 'ACK_MT5' | 'EXPIRED' },
  ): Mt5OrderTicket | null {
    const updated = acknowledgeMt5Ticket(this.mt5Queue, ticketId, payload);
    if (updated) this.updatedAt = new Date().toISOString();
    return updated;
  }

  public runHeadQuant(
    scope: 'ALL' | 'TV_LIVE' | 'SIM' = 'ALL',
    aiNarrative: string | null = null,
    aiModel: string | null = null,
  ): HeadQuantReport {
    const report = buildHeadQuantReport(
      this.trades,
      this.config.initialCapital,
      scope,
      aiNarrative,
      aiModel,
    );
    this.lastHeadQuantReport = report;
    this.updatedAt = new Date().toISOString();
    return report;
  }

  public exportTradesCsv(scope: 'ALL' | 'TV_LIVE' | 'SIM' = 'ALL'): string {
    const list = scope === 'ALL' ? this.trades : this.trades.filter((t) => t.origin === scope);
    const headers = [
      'id',
      'origin',
      'setupFamily',
      'setup',
      'direction',
      'entryTime',
      'exitTime',
      'entryHourEt',
      'durationMin',
      'entryPrice',
      'exitPrice',
      'initialSL',
      'finalSL',
      'takeProfit',
      'slPts',
      'lots',
      'pnlPts',
      'pnlUsd',
      'commissionUsd',
      'rMultiple',
      'mfePts',
      'maePts',
      'trailMoves',
      'closeReason',
    ];
    const rows = list.map((t) =>
      headers
        .map((h) => {
          const val = (t as unknown as Record<string, unknown>)[h];
          const str = val === null || val === undefined ? '' : String(val);
          return str.includes(',') || str.includes('"') ? `"${str.replace(/"/g, '""')}"` : str;
        })
        .join(','),
    );
    return [headers.join(','), ...rows].join('\n');
  }

  public getSnapshot(): Us500DeskStateSnapshot {
    expireStaleMt5Tickets(this.mt5Queue);
    return {
      strategyVersion: 'TD Master v2.1 (S1+S3)',
      market: { ...this.market },
      config: { ...this.config },
      activePosition: this.activePosition ? { ...this.activePosition } : null,
      trades: this.trades.map((t) => ({ ...t })),
      mt5Queue: this.mt5Queue.map((q) => ({ ...q })),
      mt5Telemetry: this.getMt5Telemetry(),
      webhookLogs: this.webhookLogs.map((l) => ({ ...l })),
      lastHeadQuantReport:
        this.lastHeadQuantReport ?? buildHeadQuantReport(this.trades, this.config.initialCapital, 'ALL'),
      updatedAt: this.updatedAt,
    };
  }

  public hydrateFromState(raw: Partial<Us500DeskStateSnapshot> | null | undefined): void {
    if (!raw || typeof raw !== 'object') return;
    if (raw.market && typeof raw.market === 'object') {
      this.market = { ...defaultMarketState(), ...raw.market };
    }
    if (raw.config && typeof raw.config === 'object') {
      this.config = { ...defaultRiskConfig(), ...raw.config };
      // Migrar símbolo por defecto US500 -> #usspx500 si aún estaba en el default inicial
      if (this.config.mt5Symbol === 'US500') {
        this.config.mt5Symbol = '#usspx500';
      }
    }
    if (raw.activePosition && typeof raw.activePosition === 'object') {
      this.activePosition = { ...raw.activePosition };
    } else {
      this.activePosition = null;
    }
    if (Array.isArray(raw.trades)) {
      this.trades = raw.trades.slice(0, MAX_TRADES);
    }
    if (Array.isArray(raw.mt5Queue)) {
      this.mt5Queue = raw.mt5Queue.slice(0, 120);
    }
    if (raw.mt5Telemetry && typeof raw.mt5Telemetry === 'object') {
      this.mt5Telemetry = { ...defaultMt5Telemetry(), ...raw.mt5Telemetry };
    }
    if (Array.isArray(raw.webhookLogs)) {
      this.webhookLogs = raw.webhookLogs.slice(0, MAX_LOGS);
    }
    if (raw.lastHeadQuantReport && typeof raw.lastHeadQuantReport === 'object') {
      this.lastHeadQuantReport = raw.lastHeadQuantReport;
    }
    if (typeof raw.updatedAt === 'string') {
      this.updatedAt = raw.updatedAt;
    }
  }
}
