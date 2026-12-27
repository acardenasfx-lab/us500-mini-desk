import { HeadQuantReport } from '../types/us500.js';

export interface GeminiQuantResult {
  ok: boolean;
  narrative: string | null;
  model: string;
  error?: string;
}

/**
 * Capa de razonamiento opcional con Gemini IA para el agente US500 Head Quant.
 * Recibe las métricas cuantitativas ya calculadas (sin alucinar datos) y devuelve
 * un diagnóstico ejecutivo en español con hipótesis concretas para TD Master v2.1 (S1+S3).
 */
export async function generateHeadQuantAiNarrative(
  report: HeadQuantReport,
  apiKey: string | null,
  model = 'gemini-2.5-flash',
): Promise<GeminiQuantResult> {
  if (!apiKey || !apiKey.trim()) {
    return {
      ok: false,
      narrative: null,
      model,
      error: 'Configura tu clave Gemini API Key en Ajustes para habilitar la narrativa IA del Head Quant.',
    };
  }

  const prompt = [
    'Eres el Head Quant del US500 Mini-Desk, especialista exclusivo en la estrategia TD Master v2.1 (S1 + S3) sobre #USSPX500 15m (sesión NY 09:30–16:00 ET, entradas 09:30–11:30 ET, Pre-NY 16:00–09:30 ET, minRrPreNY 0.50, SL 8–50 pts).',
    'Benchmark histórico validado en 26 meses reales de FxPro #USSPX500 con spread real (oct 2024 – dic 2026): 480 trades, Win Rate 52.5%, Profit Factor 1.40, +1,537.4 pts netos, Retorno/DD 5.87×, 3/3 años positivos (t-stat 2.82, p=0.005).',
    'Regla estricta de rigor estadístico: si la muestra real tiene menos de 50 trades cerrados, enfatiza que cualquier ajuste propuesto es SOLO una hipótesis a monitorear y NO debe cambiarse en producción todavía.',
    'Responde en español, conciso, claro y accionable (máximo 180 palabras) con 3 bloques:',
    '1) Diagnóstico frente al benchmark histórico.',
    '2) Principal fortaleza y principal fuga detectada (por setup S1/S3, horario NY, dirección o tamaño de SL).',
    '3) Próximo experimento recomendado para validar en backtest.',
    '',
    'DATOS CUANTITATIVOS REALES DEL DESK:',
    JSON.stringify({
      scope: report.scope,
      sampleSize: report.sampleSize,
      sampleStatus: report.sampleStatus,
      summary: report.summary,
      byFamily: report.byFamily,
      bySetup: report.bySetup.slice(0, 6),
      byDirection: report.byDirection,
      byHourEt: report.byHourEt,
      bySlBucket: report.bySlBucket,
      byCloseReason: report.byCloseReason,
      findings: report.findings,
    }),
  ].join('\n');

  try {
    const cleanModel = model.trim() || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.25, maxOutputTokens: 600 },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, narrative: null, model: cleanModel, error: `Gemini HTTP ${res.status}: ${body.slice(0, 180)}` };
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('').trim() || '';
    if (!text) {
      return { ok: false, narrative: null, model: cleanModel, error: 'Respuesta vacía de Gemini' };
    }
    return { ok: true, narrative: text, model: cleanModel };
  } catch (err: unknown) {
    return {
      ok: false,
      narrative: null,
      model,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
