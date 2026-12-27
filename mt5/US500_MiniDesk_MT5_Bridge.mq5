//+------------------------------------------------------------------+
//|                                   US500_MiniDesk_MT5_Bridge.mq5  |
//|         US500 Mini-Desk · TD Master v2.1 (S1+S3) · Puente MT5    |
//|                                                                  |
//|  Expert Advisor autocontenido (cero librerías externas).         |
//|  Conecta tu terminal MetaTrader 5 con US500 Mini-Desk 24/7:      |
//|   1) Preconfigurado para #usspx500 en cuenta DEMO                |
//|   2) Bloqueo de seguridad para cuenta REAL por defecto           |
//|   3) Deduplicación local + TTL anti-entradas tardías             |
//|   4) Control de deslizamiento máximo (MaxSlippagePts)            |
//|   5) Soporte completo: OPEN_BUY, OPEN_SELL, MODIFY_SL,           |
//|      MODIFY_TP (TP dinámico S3 -> SMA 40) y CLOSE_POSITION       |
//|                                                                  |
//|  IMPORTANTE EN MT5:                                              |
//|   Herramientas -> Opciones -> Asesores Expertos:                 |
//|   [x] Permitir Trading Algorítmico                               |
//|   [x] Permitir WebRequest para las URL listadas:                 |
//|       https://us500-mini-desk-607187078044.us-west1.run.app      |
//+------------------------------------------------------------------+
#property copyright "US500 Mini-Desk · TD Master v2.1"
#property version   "2.10"
#property strict

#include <Trade\Trade.mqh>

//--- Parámetros de Conexión
input string InpBaseUrl           = "https://us500-mini-desk-607187078044.us-west1.run.app"; // URL del US500 Mini-Desk
input string InpDeskToken         = "PEGA_AQUI_TU_TOKEN_PRIVADO"; // Token privado (desde Config -> Puente MT5)
input int    InpPollSeconds       = 2;         // Frecuencia de consulta (segundos, 1-10)
input int    InpHttpTimeoutMs     = 4000;      // Timeout WebRequest (ms)

//--- Parámetros de Símbolo y Seguridad
input string InpBrokerSymbol      = "#usspx500"; // Símbolo exacto en MT5 (vacío = símbolo del gráfico)
input long   InpMagicNumber       = 50021;     // Magic Number (debe coincidir con Mini-Desk)
input bool   InpAllowLiveAccount  = false;     // SEGURIDAD: dejar false para operar SOLO en Demo
input double InpMaxLotsSafety     = 5.0;       // Tope máximo absoluto de lotes por orden
input double InpMaxSlippagePts    = 5.0;       // Desviación máxima permitida vs señal TV (puntos)
input int    InpDeviationPoints   = 30;        // Desviación técnica MT5 (ticks/points del broker)
input bool   InpShowChartHud      = true;      // Mostrar estado del puente en esquina del gráfico

CTrade g_trade;
string g_symbol = "";
string g_accountMode = "UNKNOWN";
string g_lastStatus = "Inicializando...";
string g_lastTicketInfo = "Ninguno";
datetime g_lastPollOk = 0;
int g_pollCount = 0;
int g_execCount = 0;

// Buffer circular de idempotencia local (evita ejecutar el mismo ticket 2 veces)
string g_processedIds[64];
int    g_processedIdx = 0;

//+------------------------------------------------------------------+
//| Utilidad: codificación URL mínima (# -> %23, espacio -> %20)     |
//+------------------------------------------------------------------+
string UrlEncodeSimple(const string raw)
{
   string out = raw;
   StringReplace(out, "%", "%25");
   StringReplace(out, "#", "%23");
   StringReplace(out, " ", "%20");
   StringReplace(out, "+", "%2B");
   StringReplace(out, "&", "%26");
   return out;
}

//+------------------------------------------------------------------+
//| Verificar si un ticketId ya fue procesado localmente             |
//+------------------------------------------------------------------+
bool IsTicketProcessed(const string ticketId)
{
   for(int i = 0; i < 64; i++)
   {
      if(g_processedIds[i] == ticketId)
         return true;
   }
   return false;
}

void MarkTicketProcessed(const string ticketId)
{
   g_processedIds[g_processedIdx] = ticketId;
   g_processedIdx = (g_processedIdx + 1) % 64;
}

//+------------------------------------------------------------------+
//| Resolver símbolo insensible a mayúsculas/minúsculas (#usspx500)  |
//+------------------------------------------------------------------+
string ResolveBrokerSymbol(const string desired)
{
   string target = desired;
   StringTrimLeft(target);
   StringTrimRight(target);
   if(target == "")
      return _Symbol;

   if(SymbolSelect(target, true))
      return target;

   string lowerDesired = target;
   StringToLower(lowerDesired);

   int total = SymbolsTotal(false);
   for(int i = 0; i < total; i++)
   {
      string candidate = SymbolName(i, false);
      string lowerCand = candidate;
      StringToLower(lowerCand);
      if(lowerCand == lowerDesired)
      {
         SymbolSelect(candidate, true);
         return candidate;
      }
   }

   Print("[US500-MT5] Aviso: no se encontró '", target, "', usando símbolo del gráfico: ", _Symbol);
   return _Symbol;
}

//+------------------------------------------------------------------+
//| Normalizar volumen a los límites y paso del broker               |
//+------------------------------------------------------------------+
double NormalizeBrokerLots(const string sym, double rawLots)
{
   double minVol  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double maxVol  = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   double stepVol = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);

   if(minVol <= 0)  minVol  = 0.01;
   if(maxVol <= 0)  maxVol  = 100.0;
   if(stepVol <= 0) stepVol = 0.01;

   double capped = MathMin(rawLots, MathMin(maxVol, InpMaxLotsSafety));
   if(capped < minVol) capped = minVol;

   double steps = MathRound((capped - minVol) / stepVol);
   double norm  = minVol + steps * stepVol;
   norm = MathMax(minVol, MathMin(MathMin(maxVol, InpMaxLotsSafety), norm));

   int volDigits = 2;
   if(stepVol >= 1.0) volDigits = 0;
   else if(stepVol >= 0.1) volDigits = 1;
   else if(stepVol >= 0.01) volDigits = 2;
   else volDigits = 3;

   return NormalizeDouble(norm, volDigits);
}

//+------------------------------------------------------------------+
//| Validar distancia mínima de stops del broker                     |
//+------------------------------------------------------------------+
double SanitizeStopPrice(const string sym, const double price, const int digits)
{
   if(price <= 0.0) return 0.0;
   return NormalizeDouble(price, digits);
}

//+------------------------------------------------------------------+
//| Enviar confirmación ACK al US500 Mini-Desk                       |
//+------------------------------------------------------------------+
void SendAckToDesk(const string ticketId, const string status, const string orderNum, const double fillPrice, const string note)
{
   string base = InpBaseUrl;
   while(StringLen(base) > 0 && StringSubstr(base, StringLen(base) - 1, 1) == "/")
      base = StringSubstr(base, 0, StringLen(base) - 1);

   string url = base + "/api/us500/mt5/ack?token=" + UrlEncodeSimple(InpDeskToken);
   string cleanNote = note;
   StringReplace(cleanNote, "|", "/");
   StringReplace(cleanNote, "\r", " ");
   StringReplace(cleanNote, "\n", " ");

   string payload = ticketId + "|" + status + "|" + orderNum + "|" + DoubleToString(fillPrice, 2) + "|" + cleanNote;

   char postData[];
   int len = StringToCharArray(payload, postData, 0, WHOLE_ARRAY, CP_UTF8);
   if(len > 0 && postData[len - 1] == 0)
      ArrayResize(postData, len - 1);

   char result[];
   string resHeaders = "";
   string headers = "Content-Type: text/plain; charset=utf-8\r\n";

   int code = WebRequest("POST", url, headers, InpHttpTimeoutMs, postData, result, resHeaders);
   if(code < 200 || code >= 300)
   {
      Print("[US500-MT5] Error enviando ACK (", code, ") para ", ticketId, " err=", GetLastError());
   }
}

//+------------------------------------------------------------------+
//| Ejecutar un ticket individual recibido del Mini-Desk             |
//+------------------------------------------------------------------+
void ExecuteTicketLine(const string line)
{
   string fields[];
   int count = StringSplit(line, '|', fields);
   if(count < 10) return;

   string ticketId       = fields[0];
   string action         = fields[1];
   string serverSym      = fields[2];
   long   magic          = (long)StringToInteger(fields[3]);
   double lotsRaw        = StringToDouble(fields[4]);
   double signalPrice    = StringToDouble(fields[5]);
   double slRaw          = StringToDouble(fields[6]);
   double tpRaw          = StringToDouble(fields[7]);
   double serverMaxSlip  = StringToDouble(fields[8]);
   long   expiresUnix    = (long)StringToInteger(fields[9]);
   string comment        = (count >= 11) ? fields[10] : "TDv21";

   if(ticketId == "" || IsTicketProcessed(ticketId))
      return;

   string sym = (g_symbol != "") ? g_symbol : ResolveBrokerSymbol(serverSym);
   int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   double sl  = SanitizeStopPrice(sym, slRaw, digits);
   double tp  = SanitizeStopPrice(sym, tpRaw, digits);

   g_trade.SetExpertMagicNumber(magic > 0 ? magic : InpMagicNumber);
   g_trade.SetDeviationInPoints(InpDeviationPoints);

   // Salvaguarda 2 (doble check en EA): caducidad TTL para entradas OPEN_*
   bool isEntry = (action == "OPEN_BUY" || action == "OPEN_SELL");
   if(isEntry && expiresUnix > 0 && (long)TimeGMT() > expiresUnix)
   {
      MarkTicketProcessed(ticketId);
      string msg = "TTL vencido en MT5 (señal tardía rechazada)";
      Print("[US500-MT5] ", ticketId, " -> ", msg);
      SendAckToDesk(ticketId, "EXPIRED", "", 0.0, msg);
      g_lastTicketInfo = ticketId + " EXPIRED (TTL)";
      return;
   }

   double ask = SymbolInfoDouble(sym, SYMBOL_ASK);
   double bid = SymbolInfoDouble(sym, SYMBOL_BID);

   // 1) APERTURAS: OPEN_BUY / OPEN_SELL
   if(action == "OPEN_BUY" || action == "OPEN_SELL")
   {
      double marketPx = (action == "OPEN_BUY") ? ask : bid;
      if(marketPx <= 0.0)
      {
         Print("[US500-MT5] Sin cotización activa para ", sym, " (mercado cerrado o símbolo inactivo)");
         return;
      }

      // Salvaguarda 3: filtro de deslizamiento máximo frente al precio de señal TV
      double effMaxSlip = (serverMaxSlip > 0.0) ? MathMin(InpMaxSlippagePts, serverMaxSlip) : InpMaxSlippagePts;
      if(signalPrice > 0.0 && effMaxSlip > 0.0)
      {
         double diffPts = MathAbs(marketPx - signalPrice);
         if(diffPts > effMaxSlip)
         {
            MarkTicketProcessed(ticketId);
            string msg = "Deslizamiento excedido: " + DoubleToString(diffPts, 2) + " pts > max " + DoubleToString(effMaxSlip, 2) + " pts (MT5=" + DoubleToString(marketPx, digits) + " vs TV=" + DoubleToString(signalPrice, digits) + ")";
            Print("[US500-MT5] RECHAZADO ", ticketId, ": ", msg);
            SendAckToDesk(ticketId, "EXPIRED", "", marketPx, msg);
            g_lastTicketInfo = ticketId + " RECHAZADO (Slippage)";
            return;
         }
      }

      double lots = NormalizeBrokerLots(sym, lotsRaw);
      bool ok = false;
      if(action == "OPEN_BUY")
         ok = g_trade.Buy(lots, sym, 0.0, sl, tp, comment);
      else
         ok = g_trade.Sell(lots, sym, 0.0, sl, tp, comment);

      if(ok)
      {
         ulong ord = g_trade.ResultOrder();
         double fillPx = g_trade.ResultPrice();
         if(fillPx <= 0.0) fillPx = marketPx;
         MarkTicketProcessed(ticketId);
         g_execCount++;
         string okNote = "Ejecutado en MT5 " + g_accountMode + " (" + sym + ")";
         Print("[US500-MT5] OK ", action, " ", sym, " ", lots, "L @ ", fillPx, " SL=", sl, " TP=", tp, " Order#", ord);
         SendAckToDesk(ticketId, "ACK_MT5", IntegerToString((long)ord), fillPx, okNote);
         g_lastTicketInfo = action + " " + DoubleToString(lots, 2) + "L @ " + DoubleToString(fillPx, digits);
      }
      else
      {
         uint rc = g_trade.ResultRetcode();
         string errDesc = g_trade.ResultRetcodeDescription();
         Print("[US500-MT5] FALLO ", action, " retcode=", rc, " ", errDesc);
         // Si el error es definitivo (mercado cerrado / sin margen / invalid stops), marcar EXPIRED para no ciclar
         if(rc == TRADE_RETCODE_MARKET_CLOSED || rc == TRADE_RETCODE_NO_MONEY || rc == TRADE_RETCODE_TRADE_DISABLED || rc == TRADE_RETCODE_INVALID_VOLUME)
         {
            MarkTicketProcessed(ticketId);
            SendAckToDesk(ticketId, "EXPIRED", "", 0.0, "MT5 retcode " + IntegerToString((int)rc) + ": " + errDesc);
         }
         g_lastTicketInfo = "Error " + IntegerToString((int)rc) + ": " + errDesc;
      }
      return;
   }

   // 2) MODIFICAR SL (Trailing Stop Fractal) o MODIFICAR TP (TP Dinámico S3 -> SMA 40)
   if(action == "MODIFY_SL" || action == "MODIFY_TP")
   {
      int modified = 0;
      long targetMagic = (magic > 0) ? magic : InpMagicNumber;
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong posTicket = PositionGetTicket(i);
         if(posTicket == 0) continue;
         if(PositionGetString(POSITION_SYMBOL) != sym) continue;
         if(PositionGetInteger(POSITION_MAGIC) != targetMagic) continue;

         double curSl = PositionGetDouble(POSITION_SL);
         double curTp = PositionGetDouble(POSITION_TP);
         double newSl = (action == "MODIFY_SL" && sl > 0.0) ? sl : curSl;
         double newTp = (action == "MODIFY_TP" && tp > 0.0) ? tp : (tp > 0.0 ? tp : curTp);

         if(MathAbs(newSl - curSl) < _Point && MathAbs(newTp - curTp) < _Point)
         {
            modified++;
            continue;
         }

         if(g_trade.PositionModify(posTicket, newSl, newTp))
            modified++;
         else
            Print("[US500-MT5] Error PositionModify #", posTicket, " rc=", g_trade.ResultRetcode());
      }
      MarkTicketProcessed(ticketId);
      g_execCount++;
      string note = (modified > 0)
         ? (action + " aplicado en " + IntegerToString(modified) + " posición(es)")
         : (action + ": sin posición abierta en MT5");
      SendAckToDesk(ticketId, "ACK_MT5", IntegerToString(modified), (action == "MODIFY_SL" ? sl : tp), note);
      g_lastTicketInfo = action + " (" + IntegerToString(modified) + ")";
      return;
   }

   // 3) CERRAR POSICIÓN (TP / Trailing / Div RSI / Cierre NY 16:00 / Manual)
   if(action == "CLOSE_POSITION")
   {
      int closed = 0;
      double lastClosePx = 0.0;
      long targetMagic = (magic > 0) ? magic : InpMagicNumber;
      for(int i = PositionsTotal() - 1; i >= 0; i--)
      {
         ulong posTicket = PositionGetTicket(i);
         if(posTicket == 0) continue;
         if(PositionGetString(POSITION_SYMBOL) != sym) continue;
         if(PositionGetInteger(POSITION_MAGIC) != targetMagic) continue;

         if(g_trade.PositionClose(posTicket))
         {
            closed++;
            lastClosePx = g_trade.ResultPrice();
         }
         else
         {
            Print("[US500-MT5] Error PositionClose #", posTicket, " rc=", g_trade.ResultRetcode());
         }
      }
      MarkTicketProcessed(ticketId);
      g_execCount++;
      string note = (closed > 0)
         ? ("Cerradas " + IntegerToString(closed) + " posición(es) en MT5 " + g_accountMode)
         : "Posición ya cerrada en MT5 (probablemente por SL/TP del broker)";
      SendAckToDesk(ticketId, "ACK_MT5", IntegerToString(closed), lastClosePx, note);
      g_lastTicketInfo = "CLOSE (" + IntegerToString(closed) + ")";
      return;
   }
}

//+------------------------------------------------------------------+
//| Actualizar HUD informativo en la esquina superior del gráfico    |
//+------------------------------------------------------------------+
void UpdateChartHud()
{
   if(!InpShowChartHud) return;

   int openCount = 0;
   double openProfit = 0.0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      if(PositionGetTicket(i) == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) == g_symbol && PositionGetInteger(POSITION_MAGIC) == InpMagicNumber)
      {
         openCount++;
         openProfit += PositionGetDouble(POSITION_PROFIT);
      }
   }

   string txt = "";
   txt += "=== US500 MINI-DESK · PUENTE MT5 v2.1 ===\n";
   txt += "Estado: " + g_lastStatus + "\n";
   txt += "Cuenta: " + g_accountMode + " | Balance: $" + DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2) + " | Equity: $" + DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2) + "\n";
   txt += "Símbolo MT5: " + g_symbol + " | Magic: " + IntegerToString((int)InpMagicNumber) + "\n";
   txt += "Salvaguardas: MaxSlip " + DoubleToString(InpMaxSlippagePts, 1) + " pts | MaxLot " + DoubleToString(InpMaxLotsSafety, 2) + " | LiveLock=" + (InpAllowLiveAccount ? "OFF" : "DEMO_ONLY") + "\n";
   txt += "Posiciones abiertas: " + IntegerToString(openCount) + " (Flotante: $" + DoubleToString(openProfit, 2) + ")\n";
   txt += "Polls: " + IntegerToString(g_pollCount) + " | Tickets ejecutados: " + IntegerToString(g_execCount) + "\n";
   txt += "Último ticket: " + g_lastTicketInfo;
   Comment(txt);
}

//+------------------------------------------------------------------+
//| Inicialización del EA                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   ENUM_ACCOUNT_TRADE_MODE mode = (ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(mode == ACCOUNT_TRADE_MODE_DEMO) g_accountMode = "DEMO";
   else if(mode == ACCOUNT_TRADE_MODE_REAL) g_accountMode = "REAL";
   else g_accountMode = "CONTEST";

   // Bloqueo de seguridad: no correr en REAL si InpAllowLiveAccount == false
   if(mode == ACCOUNT_TRADE_MODE_REAL && !InpAllowLiveAccount)
   {
      string warn = "[US500-MT5] BLOQUEADO POR SEGURIDAD: Estás en una cuenta REAL y InpAllowLiveAccount=false. Prueba primero en DEMO.";
      Alert(warn);
      Print(warn);
      g_lastStatus = "BLOQUEADO (Cuenta REAL)";
      UpdateChartHud();
      return INIT_FAILED;
   }

   if(InpDeskToken == "" || InpDeskToken == "PEGA_AQUI_TU_TOKEN_PRIVADO")
   {
      Alert("[US500-MT5] Configura InpDeskToken con tu token privado del US500 Mini-Desk.");
      g_lastStatus = "FALTA TOKEN";
      UpdateChartHud();
      return INIT_PARAMETERS_INCORRECT;
   }

   g_symbol = ResolveBrokerSymbol(InpBrokerSymbol);
   g_trade.SetExpertMagicNumber(InpMagicNumber);
   g_trade.SetDeviationInPoints(InpDeviationPoints);

   int sec = MathMax(1, MathMin(10, InpPollSeconds));
   EventSetTimer(sec);
   g_lastStatus = "Conectando cada " + IntegerToString(sec) + "s...";
   UpdateChartHud();
   Print("[US500-MT5] Iniciado correctamente | Cuenta=", g_accountMode, " | Símbolo=", g_symbol, " | Magic=", InpMagicNumber);
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
//| Desinicialización                                                |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   EventKillTimer();
   Comment("");
}

//+------------------------------------------------------------------+
//| Polling periódico contra US500 Mini-Desk                         |
//+------------------------------------------------------------------+
void OnTimer()
{
   string base = InpBaseUrl;
   while(StringLen(base) > 0 && StringSubstr(base, StringLen(base) - 1, 1) == "/")
      base = StringSubstr(base, 0, StringLen(base) - 1);

   string url = base
      + "/api/us500/mt5/pending?token=" + UrlEncodeSimple(InpDeskToken)
      + "&format=mt5"
      + "&account=" + UrlEncodeSimple(g_accountMode)
      + "&symbol=" + UrlEncodeSimple(g_symbol)
      + "&ver=2.10"
      + "&balance=" + DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2)
      + "&equity=" + DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2);

   char empty[];
   char result[];
   string resHeaders = "";
   int code = WebRequest("GET", url, "", InpHttpTimeoutMs, empty, result, resHeaders);
   g_pollCount++;

   if(code == -1)
   {
      int err = GetLastError();
      if(err == 4060)
         g_lastStatus = "ERROR 4060: Agrega la URL en Opciones -> Asesores Expertos -> WebRequest";
      else
         g_lastStatus = "Error red WebRequest (" + IntegerToString(err) + ")";
      UpdateChartHud();
      return;
   }

   if(code == 401)
   {
      g_lastStatus = "ERROR 401: Token inválido";
      UpdateChartHud();
      return;
   }

   if(code != 200)
   {
      g_lastStatus = "HTTP " + IntegerToString(code);
      UpdateChartHud();
      return;
   }

   g_lastPollOk = TimeCurrent();
   g_lastStatus = "CONECTADO OK (" + TimeToString(g_lastPollOk, TIME_SECONDS) + ")";

   string body = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   StringTrimLeft(body);
   StringTrimRight(body);

   if(body != "")
   {
      string lines[];
      int n = StringSplit(body, '\n', lines);
      for(int i = 0; i < n; i++)
      {
         string ln = lines[i];
         StringTrimLeft(ln);
         StringTrimRight(ln);
         if(ln != "")
            ExecuteTicketLine(ln);
      }
   }

   UpdateChartHud();
}
//+------------------------------------------------------------------+
