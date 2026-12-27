import {
  HeadQuantReport,
  Mt5OrderTicket,
  Us500ActivePosition,
  Us500ClosedTrade,
} from '../types/us500.js';

export interface TelegramCreds {
  botToken: string | null;
  chatId: string | null;
}

export async function sendTelegramMessage(
  creds: TelegramCreds,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!creds.botToken || !creds.chatId) {
    return { ok: false, error: 'Telegram no configurado' };
  }
  try {
    const url = `https://api.telegram.org/bot${encodeURIComponent(creds.botToken)}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: creds.chatId,
        text: text.slice(0, 3900),
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 180)}` };
    }
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function formatOpenPositionTelegram(
  pos: Us500ActivePosition,
  ticket?: Mt5OrderTicket,
): string {
  const arrow = pos.direction === 'LONG' ? '🟢 LONG (BUY)' : '🔴 SHORT (SELL)';
  const tpStr = pos.takeProfit !== null ? `${pos.takeProfit}${pos.tpDynamicSma ? ' (SMA 40)' : ''}` : 'Runner (Trailing)';
  return [
    `⚡ US500 MINI-DESK · NUEVA ORDEN (${pos.origin})`,
    `${arrow} · ${pos.setup} [${pos.setupFamily}]`,
    `• Entrada: ${pos.entryPrice} (${pos.entryHourEt} ET)`,
    `• Stop Loss: ${pos.currentSL} (${pos.slPts} pts)`,
    `• Take Profit: ${tpStr}`,
    `• Tamaño: ${pos.lots} lotes (riesgo ~$${pos.riskUsd})`,
    ticket ? `• Ticket MT5: ${ticket.ticketId} [${ticket.status}]` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatTrailSlTelegram(
  pos: Us500ActivePosition,
  oldSl: number,
  ticket?: Mt5OrderTicket,
): string {
  return [
    `🛡️ US500 MINI-DESK · TRAILING SL #${pos.trailMoves}`,
    `${pos.direction} · ${pos.setup}`,
    `• SL movido: ${oldSl} → ${pos.currentSL}`,
    `• Flotante: ${pos.unrealizedPts >= 0 ? '+' : ''}${pos.unrealizedPts} pts (${pos.unrealizedR >= 0 ? '+' : ''}${pos.unrealizedR}R)`,
    ticket ? `• Ticket MT5: ${ticket.ticketId} [${ticket.status}]` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatCloseTradeTelegram(trade: Us500ClosedTrade): string {
  const icon = trade.pnlUsd >= 0 ? '✅' : '❌';
  return [
    `${icon} US500 MINI-DESK · CIERRE (${trade.closeReason})`,
    `${trade.direction} · ${trade.setup} [${trade.setupFamily}]`,
    `• Entrada → Salida: ${trade.entryPrice} → ${trade.exitPrice}`,
    `• Resultado: ${trade.pnlPts >= 0 ? '+' : ''}${trade.pnlPts} pts (${trade.rMultiple >= 0 ? '+' : ''}${trade.rMultiple}R) | ${trade.pnlUsd >= 0 ? '+' : ''}$${trade.pnlUsd}`,
    `• MFE / MAE: +${trade.mfePts} pts / -${trade.maePts} pts · Trailing: ${trade.trailMoves}`,
  ].join('\n');
}

export function formatHeadQuantTelegram(report: HeadQuantReport): string {
  const parts = [report.dailyBriefingText];
  if (report.aiNarrative) {
    parts.push('', '🧠 ANÁLISIS IA HEAD QUANT:', report.aiNarrative.slice(0, 1800));
  }
  return parts.join('\n');
}
