# US500 Mini-Desk · TD Master v2.1 (S1+S3)

Pod especialista monoproducto 24/7 para **US500 15m** operando exclusivamente la estrategia campeona **TD Master v2.1 (`S1 + S3`, `S2` OFF)**, con:

- **Pine Script v6 Backtest Pro** (`pinescript/03_td_master_v2_1_pro_backtest.pine`): réplica 1:1 del campeón de 11 meses (`313 trades`, `WR 57.83%`, `PF 1.559`, `+1,156.5 pts`, `MaxDD 2.07%`) + selector Lote Fijo vs `% Riesgo` + etiquetas de auditoría visual.
- **Pine Script v6 Live Webhook** (`pinescript/04_us500_mini_desk_live_webhook.pine`): 1 sola alerta TradingView enviando `OPEN_LONG`, `OPEN_SHORT`, `UPDATE_SL`, `CLOSE_POSITION` y `HEARTBEAT_15M`.
- **Puente MetaTrader 5 (MT5)**: cola de tickets idempotentes (`OPEN_BUY`, `OPEN_SELL`, `MODIFY_SL`, `CLOSE_POSITION`) listos para consumo por Expert Advisor vía `GET /api/us500/mt5/pending?token=...` y `POST /api/us500/mt5/ack?token=...`.
- **Agente US500 Head Quant (Observador / Optimizador)**: audita continuamente S1 vs S3, franjas horarias NY, dirección, tamaño de SL, MFE/MAE y genera briefings diarios (cuantitativos + narrativa opcional con Gemini IA + envío a Telegram).
- **Persistencia aislada en Firestore Enterprise**: colecciones `us500DeskProfiles` y `us500DeskStates` dentro de `trading-desk-db`, completamente separadas de `trading-desk` (v1) y `trading-desk-v2`.
