export type Us500WebhookEventType =
  | 'OPEN_LONG'
  | 'OPEN_SHORT'
  | 'UPDATE_SL'
  | 'CLOSE_POSITION'
  | 'HEARTBEAT_15M';

export type Us500Direction = 'LONG' | 'SHORT';
export type Us500SetupFamily = 'S1' | 'S3';
export type Us500SessionPhase = 'NY_ENTRY' | 'NY_MANAGE' | 'PRE_NY';
export type Us500Slope = 'UP' | 'DOWN' | 'FLAT';
export type TradeOrigin = 'TV_LIVE' | 'SIM';
export type SizingMode = 'FIXED_LOT' | 'RISK_PCT';

export interface TdMasterWebhookPayload {
  source?: string;
  symbol?: string;
  timeframe?: string;
  event: Us500WebhookEventType;
  barTime?: number;
  price?: number | null;
  sma40?: number | null;
  smaSlope?: Us500Slope;
  rsi14?: number | null;
  atr14?: number | null;
  preNyHigh?: number | null;
  preNyLow?: number | null;
  sessionPhase?: Us500SessionPhase;
  hasBullDivS3?: boolean;
  hasBearDivS3?: boolean;
  // OPEN_*
  setup?: string;
  setupFamily?: Us500SetupFamily;
  direction?: Us500Direction;
  entryPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  tpDynamicSma?: boolean;
  slPts?: number | null;
  // UPDATE_SL
  oldStopLoss?: number | null;
  newStopLoss?: number | null;
  trailMoves?: number;
  // CLOSE_POSITION
  closeReason?: string;
  exitPrice?: number | null;
  pnlPts?: number | null;
  rMultiple?: number | null;
  // HEARTBEAT_15M
  positionState?: 'LONG' | 'SHORT' | 'FLAT';
  activeSetup?: string;
  activeSL?: number | null;
  activeTP?: number | null;
  tradesToday?: number;
  // Internal origin tag
  origin?: TradeOrigin;
}

export interface Us500RiskConfig {
  initialCapital: number;
  sizingMode: SizingMode;
  fixedLots: number;
  riskPct: number;
  pointValueUsd: number;
  commissionPerLot: number;
  magicNumber: number;
  mt5Symbol: string;
  mt5Enabled: boolean;
  openTicketTtlSec: number;
  maxSlippagePts: number;
  maxDailyTrades: number;
  minSlPts: number;
  maxSlPts: number;
}

export interface Us500MarketState {
  symbol: string;
  timeframe: string;
  price: number | null;
  sma40: number | null;
  smaSlope: Us500Slope;
  rsi14: number | null;
  atr14: number | null;
  preNyHigh: number | null;
  preNyLow: number | null;
  sessionPhase: Us500SessionPhase;
  hasBullDivS3: boolean;
  hasBearDivS3: boolean;
  tradesToday: number;
  lastEvent: Us500WebhookEventType | null;
  lastBarTime: number | null;
  lastWebhookAt: string | null;
  webhookCount: number;
  liveConnected: boolean;
}

export interface Us500ActivePosition {
  id: string;
  origin: TradeOrigin;
  setup: string;
  setupFamily: Us500SetupFamily;
  direction: Us500Direction;
  entryTime: string;
  entryHourEt: string;
  entryPrice: number;
  initialSL: number;
  currentSL: number;
  takeProfit: number | null;
  tpDynamicSma: boolean;
  slPts: number;
  lots: number;
  riskUsd: number;
  trailMoves: number;
  mfePts: number;
  maePts: number;
  unrealizedPts: number;
  unrealizedUsd: number;
  unrealizedR: number;
  mt5TicketId: string;
}

export interface Us500ClosedTrade {
  id: string;
  origin: TradeOrigin;
  setup: string;
  setupFamily: Us500SetupFamily;
  direction: Us500Direction;
  entryTime: string;
  exitTime: string;
  entryHourEt: string;
  durationMin: number;
  entryPrice: number;
  exitPrice: number;
  initialSL: number;
  finalSL: number;
  takeProfit: number | null;
  slPts: number;
  lots: number;
  pnlPts: number;
  pnlUsd: number;
  commissionUsd: number;
  rMultiple: number;
  mfePts: number;
  maePts: number;
  trailMoves: number;
  closeReason: string;
}

export type Mt5OrderAction = 'OPEN_BUY' | 'OPEN_SELL' | 'MODIFY_SL' | 'MODIFY_TP' | 'CLOSE_POSITION';
export type Mt5TicketStatus = 'PENDING_MT5' | 'ACK_MT5' | 'SIMULATED' | 'EXPIRED';

export interface Mt5OrderTicket {
  ticketId: string;
  tradeId: string;
  action: Mt5OrderAction;
  symbol: string;
  magicNumber: number;
  lots: number;
  price: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  comment: string;
  setup: string;
  origin: TradeOrigin;
  status: Mt5TicketStatus;
  createdAt: string;
  expiresAt: string | null;
  ackedAt: string | null;
  mt5OrderNumber: string | null;
  mt5FillPrice: number | null;
  mt5Note: string | null;
}

export interface Mt5BridgeTelemetry {
  connected: boolean;
  lastPollAt: string | null;
  accountMode: 'DEMO' | 'REAL' | 'UNKNOWN';
  brokerSymbol: string | null;
  eaVersion: string | null;
  balance: number | null;
  equity: number | null;
}

export interface WebhookLogEntry {
  id: string;
  receivedAt: string;
  origin: TradeOrigin;
  event: Us500WebhookEventType;
  price: number | null;
  setup: string | null;
  summary: string;
}

export interface QuantBucketStats {
  key: string;
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPts: number;
  netUsd: number;
  profitFactor: number;
  avgR: number;
  avgSlPts: number;
  avgMfePts: number;
  avgMaePts: number;
}

export interface HeadQuantFinding {
  severity: 'STRENGTH' | 'WATCH' | 'ACTION';
  category: 'SETUP' | 'DIRECTION' | 'SESSION_HOUR' | 'STOP_LOSS' | 'EXIT' | 'RISK';
  title: string;
  detail: string;
  suggestedAction: string;
}

export interface HeadQuantReport {
  generatedAt: string;
  scope: 'ALL' | 'TV_LIVE' | 'SIM';
  sampleSize: number;
  sampleStatus: 'SEEDING' | 'EMERGING' | 'STATISTICALLY_VALID';
  targetSampleSize: number;
  baselineRef: {
    label: string;
    trades: number;
    winRatePct: number;
    profitFactor: number;
    netPts: number;
    maxDdPct: number;
    returnOverDd: number;
  };
  summary: {
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    profitFactor: number;
    netPts: number;
    netUsd: number;
    expectancyPts: number;
    expectancyR: number;
    avgWinPts: number;
    avgLossPts: number;
    maxDrawdownUsd: number;
    maxDrawdownPct: number;
    currentEquity: number;
    bestStreak: number;
    worstStreak: number;
    avgMfePts: number;
    avgMaePts: number;
    mfeCapturePct: number;
  };
  byFamily: QuantBucketStats[];
  bySetup: QuantBucketStats[];
  byDirection: QuantBucketStats[];
  byHourEt: QuantBucketStats[];
  bySlBucket: QuantBucketStats[];
  byCloseReason: QuantBucketStats[];
  findings: HeadQuantFinding[];
  dailyBriefingText: string;
  aiNarrative: string | null;
  aiModel: string | null;
}

export interface Us500DeskStateSnapshot {
  strategyVersion: string;
  market: Us500MarketState;
  config: Us500RiskConfig;
  activePosition: Us500ActivePosition | null;
  trades: Us500ClosedTrade[];
  mt5Queue: Mt5OrderTicket[];
  mt5Telemetry: Mt5BridgeTelemetry;
  webhookLogs: WebhookLogEntry[];
  lastHeadQuantReport: HeadQuantReport | null;
  updatedAt: string;
}
