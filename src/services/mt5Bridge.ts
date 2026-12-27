import crypto from 'node:crypto';
import {
  Mt5OrderAction,
  Mt5OrderTicket,
  TradeOrigin,
  Us500RiskConfig,
} from '../types/us500.js';

export interface CreateMt5TicketInput {
  tradeId: string;
  action: Mt5OrderAction;
  price: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  lots: number;
  setup: string;
  origin: TradeOrigin;
  config: Us500RiskConfig;
  note?: string;
  nowMs?: number;
}

const MAX_MT5_QUEUE = 120;
const PROTECTIVE_TTL_SEC = 24 * 3600; // MODIFY_SL / MODIFY_TP / CLOSE_POSITION no caducan rápido

/**
 * Puente de ejecución idempotente hacia MetaTrader 5 (MT5).
 * Salvaguardas incluidas:
 *  - TTL estricto (por defecto 120s) para OPEN_BUY / OPEN_SELL (evita entradas tardías si MT5 estuvo offline)
 *  - Formato plano MQL5 (?format=mt5) libre de dependencias externas de JSON
 *  - MagicNumber + símbolo configurable (#usspx500 por defecto)
 */
export function buildMt5Ticket(input: CreateMt5TicketInput): Mt5OrderTicket {
  const shortSetup = input.setup.replace(/[^A-Za-z0-9_]/g, '').slice(0, 20);
  const nowMs = input.nowMs ?? Date.now();
  const ticketId = `MT5-${nowMs.toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const isLiveMt5 = input.origin === 'TV_LIVE' && input.config.mt5Enabled;
  const isEntry = input.action === 'OPEN_BUY' || input.action === 'OPEN_SELL';
  const ttlSec = isEntry
    ? Math.max(15, Math.min(3600, input.config.openTicketTtlSec || 120))
    : PROTECTIVE_TTL_SEC;

  return {
    ticketId,
    tradeId: input.tradeId,
    action: input.action,
    symbol: input.config.mt5Symbol || '#usspx500',
    magicNumber: input.config.magicNumber || 50021,
    lots: Number(Math.max(0.01, input.lots).toFixed(2)),
    price: input.price !== null ? Number(input.price.toFixed(2)) : null,
    stopLoss: input.stopLoss !== null ? Number(input.stopLoss.toFixed(2)) : null,
    takeProfit: input.takeProfit !== null ? Number(input.takeProfit.toFixed(2)) : null,
    comment: `TDv21_${shortSetup}`.slice(0, 31),
    setup: input.setup,
    origin: input.origin,
    status: isLiveMt5 ? 'PENDING_MT5' : 'SIMULATED',
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
    ackedAt: null,
    mt5OrderNumber: null,
    mt5FillPrice: null,
    mt5Note:
      input.note ??
      (isLiveMt5
        ? isEntry
          ? `Listo para EA MT5 (TTL ${ttlSec}s)`
          : 'Listo para EA MT5'
        : 'Modo Paper/Simulación'),
  };
}

export function pushMt5Ticket(queue: Mt5OrderTicket[], ticket: Mt5OrderTicket): Mt5OrderTicket[] {
  const next = [ticket, ...queue];
  if (next.length > MAX_MT5_QUEUE) {
    return next.slice(0, MAX_MT5_QUEUE);
  }
  return next;
}

/**
 * Expira automáticamente tickets PENDING_MT5 cuyo expiresAt ya venció.
 * Devuelve cuántos tickets expiraron (para persistir estado si cambió).
 */
export function expireStaleMt5Tickets(queue: Mt5OrderTicket[], nowMs = Date.now()): number {
  let expiredCount = 0;
  for (const t of queue) {
    if (t.status !== 'PENDING_MT5' || !t.expiresAt) continue;
    const expMs = Date.parse(t.expiresAt);
    if (Number.isFinite(expMs) && nowMs > expMs) {
      t.status = 'EXPIRED';
      t.ackedAt = new Date(nowMs).toISOString();
      t.mt5Note = 'Expirado automáticamente por TTL (salvaguarda anti-entrada tardía)';
      expiredCount += 1;
    }
  }
  return expiredCount;
}

export function acknowledgeMt5Ticket(
  queue: Mt5OrderTicket[],
  ticketId: string,
  payload: { mt5OrderNumber?: string; mt5FillPrice?: number; note?: string; status?: 'ACK_MT5' | 'EXPIRED' },
): Mt5OrderTicket | null {
  const ticket = queue.find((t) => t.ticketId === ticketId);
  if (!ticket) return null;
  ticket.status = payload.status ?? 'ACK_MT5';
  ticket.ackedAt = new Date().toISOString();
  if (payload.mt5OrderNumber) ticket.mt5OrderNumber = String(payload.mt5OrderNumber);
  if (typeof payload.mt5FillPrice === 'number' && Number.isFinite(payload.mt5FillPrice)) {
    ticket.mt5FillPrice = Number(payload.mt5FillPrice.toFixed(2));
  }
  if (payload.note) ticket.mt5Note = payload.note;
  return ticket;
}

/**
 * Serializa tickets pendientes en formato plano ultra-ligero para MQL5 WebRequest:
 *   ticketId|action|symbol|magicNumber|lots|price|stopLoss|takeProfit|maxSlippagePts|expiresUnix|comment
 * Orden cronológico (FIFO) para ejecutar siempre en secuencia exacta.
 */
export function formatPendingForMql5(
  pending: Mt5OrderTicket[],
  maxSlippagePts: number,
): string {
  const ordered = [...pending].reverse(); // FIFO: más antiguo primero
  const lines = ordered.map((t) => {
    const expUnix = t.expiresAt ? Math.floor(Date.parse(t.expiresAt) / 1000) : 0;
    const safeComment = (t.comment || 'TDv21').replace(/[|\r\n]/g, '_');
    return [
      t.ticketId,
      t.action,
      t.symbol,
      t.magicNumber,
      t.lots.toFixed(2),
      t.price !== null ? t.price.toFixed(2) : '0',
      t.stopLoss !== null ? t.stopLoss.toFixed(2) : '0',
      t.takeProfit !== null ? t.takeProfit.toFixed(2) : '0',
      Math.max(0.5, maxSlippagePts || 5).toFixed(2),
      expUnix,
      safeComment,
    ].join('|');
  });
  return lines.join('\n');
}
