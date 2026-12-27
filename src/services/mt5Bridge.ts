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
}

const MAX_MT5_QUEUE = 120;

/**
 * Puente de ejecución idempotente hacia MetaTrader 5 (MT5).
 * Genera tickets normalizados con magicNumber, lotes, SL/TP y comentario de setup
 * listos para ser consumidos por un Expert Advisor (EA) vía HTTP polling o webhook.
 */
export function buildMt5Ticket(input: CreateMt5TicketInput): Mt5OrderTicket {
  const shortSetup = input.setup.replace(/[^A-Za-z0-9_]/g, '').slice(0, 20);
  const ticketId = `MT5-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const isLiveMt5 = input.origin === 'TV_LIVE' && input.config.mt5Enabled;

  return {
    ticketId,
    tradeId: input.tradeId,
    action: input.action,
    symbol: input.config.mt5Symbol || 'US500',
    magicNumber: input.config.magicNumber || 50021,
    lots: Number(Math.max(0.01, input.lots).toFixed(2)),
    price: input.price !== null ? Number(input.price.toFixed(2)) : null,
    stopLoss: input.stopLoss !== null ? Number(input.stopLoss.toFixed(2)) : null,
    takeProfit: input.takeProfit !== null ? Number(input.takeProfit.toFixed(2)) : null,
    comment: `TDv21_${shortSetup}`.slice(0, 31),
    setup: input.setup,
    origin: input.origin,
    status: isLiveMt5 ? 'PENDING_MT5' : 'SIMULATED',
    createdAt: new Date().toISOString(),
    ackedAt: null,
    mt5OrderNumber: null,
    mt5FillPrice: null,
    mt5Note: input.note ?? (isLiveMt5 ? 'Listo para EA MT5' : 'Modo Paper/Simulación'),
  };
}

export function pushMt5Ticket(queue: Mt5OrderTicket[], ticket: Mt5OrderTicket): Mt5OrderTicket[] {
  const next = [ticket, ...queue];
  if (next.length > MAX_MT5_QUEUE) {
    return next.slice(0, MAX_MT5_QUEUE);
  }
  return next;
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
