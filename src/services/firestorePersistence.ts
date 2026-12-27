import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { Us500DeskStateSnapshot } from '../types/us500.js';
import { Us500MiniDeskStore } from './us500Store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = fs.existsSync(path.resolve(__dirname, '../../firebase-applet-config.json'))
  ? path.resolve(__dirname, '../..')
  : path.resolve(__dirname, '../../..');

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

export interface VerifiedUs500User {
  uid: string;
  email: string | null;
  name: string | null;
}

export interface Us500SecretsPatch {
  geminiApiKey?: string;
  clearGeminiKey?: boolean;
  geminiModel?: string;
  telegramBotToken?: string;
  clearTelegram?: boolean;
  telegramChatId?: string;
}

export interface Us500UserContext {
  uid: string;
  webhookToken: string;
  geminiApiKey: string | null;
  geminiModel: string;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  store: Us500MiniDeskStore;
  pendingFlushTimer: ReturnType<typeof setTimeout> | null;
  lastFlushAtMs: number;
  dirty: boolean;
}

const PROFILES_COL = 'us500DeskProfiles';
const STATES_COL = 'us500DeskStates';
const URGENT_FLUSH_DEBOUNCE_MS = 2500;
const ROUTINE_FLUSH_MIN_INTERVAL_MS = 30 * 60 * 1000; // 30 min para HEARTBEAT_15M
const QUOTA_BACKOFF_MS = 15 * 60 * 1000;

/**
 * Persistencia aislada en Firestore Enterprise (colecciones us500DeskProfiles / us500DeskStates)
 * dentro de trading-desk-db + verificación de Firebase Auth (Google Sign-In).
 */
export class Us500CloudManager {
  private db: Firestore | null = null;
  private authEnabled = false;
  private users = new Map<string, Us500UserContext>();
  private tokenToUid = new Map<string, string>();
  private loadingPromises = new Map<string, Promise<Us500UserContext>>();
  private quotaPausedUntilMs = 0;

  private demoStore: Us500MiniDeskStore;
  private demoGeminiKey: string | null = process.env.GEMINI_API_KEY || null;
  private demoGeminiModel: string = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  private demoTelegramBotToken: string | null = process.env.TELEGRAM_BOT_TOKEN || null;
  private demoTelegramChatId: string | null = process.env.TELEGRAM_CHAT_ID || null;

  constructor(customDemoStore?: Us500MiniDeskStore, opts?: { skipCloudInit?: boolean }) {
    this.demoStore = customDemoStore ?? new Us500MiniDeskStore();
    if (!opts?.skipCloudInit) {
      this.initFirebaseAdmin();
    }
  }

  private initFirebaseAdmin(): void {
    const cfgPath = path.join(PROJECT_ROOT, 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return;
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as FirebaseAppletConfig;
      if (!cfg.projectId || !cfg.firestoreDatabaseId) return;
      const app =
        getApps().length > 0
          ? getApps()[0]
          : initializeApp({
              credential: applicationDefault(),
              projectId: cfg.projectId,
            });
      this.db = getFirestore(app, cfg.firestoreDatabaseId);
      this.authEnabled = true;
      void this.warmupProfiles();
    } catch {
      this.db = null;
      this.authEnabled = false;
    }
  }

  private async warmupProfiles(): Promise<void> {
    if (!this.db) return;
    try {
      const snap = await this.db.collection(PROFILES_COL).limit(20).get();
      for (const doc of snap.docs) {
        const data = doc.data() as Record<string, unknown>;
        if (typeof data.webhookToken === 'string' && data.webhookToken.length >= 12) {
          this.tokenToUid.set(data.webhookToken, doc.id);
        }
        void this.getUserContext(doc.id, data).catch(() => undefined);
      }
    } catch {
      // Silencioso en entornos locales sin ADC (tests)
    }
  }

  public isCloudEnabled(): boolean {
    return this.authEnabled && this.db !== null;
  }

  public getDemoStore(): Us500MiniDeskStore {
    return this.demoStore;
  }

  public getDemoCreds() {
    return {
      geminiApiKey: this.demoGeminiKey,
      geminiModel: this.demoGeminiModel,
      telegramBotToken: this.demoTelegramBotToken,
      telegramChatId: this.demoTelegramChatId,
    };
  }

  public updateDemoSecrets(patch: Us500SecretsPatch): void {
    if (patch.clearGeminiKey) this.demoGeminiKey = null;
    else if (typeof patch.geminiApiKey === 'string' && patch.geminiApiKey.trim()) {
      this.demoGeminiKey = patch.geminiApiKey.trim();
    }
    if (typeof patch.geminiModel === 'string' && patch.geminiModel.trim()) {
      this.demoGeminiModel = patch.geminiModel.trim();
    }
    if (patch.clearTelegram) {
      this.demoTelegramBotToken = null;
      this.demoTelegramChatId = null;
    } else {
      if (typeof patch.telegramBotToken === 'string' && patch.telegramBotToken.trim()) {
        this.demoTelegramBotToken = patch.telegramBotToken.trim();
      }
      if (typeof patch.telegramChatId === 'string' && patch.telegramChatId.trim()) {
        this.demoTelegramChatId = patch.telegramChatId.trim();
      }
    }
  }

  public async verifyAuthHeader(authHeader: string | undefined): Promise<VerifiedUs500User | null> {
    if (!this.authEnabled || !authHeader) return null;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return null;
    try {
      const decoded = await getAuth().verifyIdToken(match[1]);
      return {
        uid: decoded.uid,
        email: decoded.email ?? null,
        name: typeof decoded.name === 'string' ? decoded.name : null,
      };
    } catch {
      return null;
    }
  }

  public async getUserContext(
    uid: string,
    prefetchedProfile?: Record<string, unknown>,
  ): Promise<Us500UserContext> {
    const existing = this.users.get(uid);
    if (existing) return existing;

    const inFlight = this.loadingPromises.get(uid);
    if (inFlight) return inFlight;

    const loader = this.loadOrCreateUserContext(uid, prefetchedProfile).finally(() => {
      this.loadingPromises.delete(uid);
    });
    this.loadingPromises.set(uid, loader);
    return loader;
  }

  private async loadOrCreateUserContext(
    uid: string,
    prefetchedProfile?: Record<string, unknown>,
  ): Promise<Us500UserContext> {
    const store = new Us500MiniDeskStore();
    let webhookToken = `u5_${crypto.randomBytes(12).toString('hex')}`;
    let geminiApiKey: string | null = null;
    let geminiModel = 'gemini-2.5-flash';
    let telegramBotToken: string | null = null;
    let telegramChatId: string | null = null;

    if (this.db) {
      try {
        const profileRef = this.db.collection(PROFILES_COL).doc(uid);
        let pData = prefetchedProfile;
        if (!pData) {
          const snap = await profileRef.get();
          pData = snap.exists ? (snap.data() as Record<string, unknown>) : undefined;
        }
        if (pData && typeof pData.webhookToken === 'string' && pData.webhookToken.length >= 12) {
          webhookToken = pData.webhookToken;
          if (typeof pData.geminiApiKey === 'string' && pData.geminiApiKey) geminiApiKey = pData.geminiApiKey;
          if (typeof pData.geminiModel === 'string' && pData.geminiModel) geminiModel = pData.geminiModel;
          if (typeof pData.telegramBotToken === 'string' && pData.telegramBotToken) {
            telegramBotToken = pData.telegramBotToken;
          }
          if (typeof pData.telegramChatId === 'string' && pData.telegramChatId) {
            telegramChatId = pData.telegramChatId;
          }
        } else {
          await profileRef.set(
            {
              uid,
              webhookToken,
              geminiModel,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            { merge: true },
          );
        }

        const stateSnap = await this.db.collection(STATES_COL).doc(uid).get();
        if (stateSnap.exists) {
          const sData = stateSnap.data() as { snapshot?: Partial<Us500DeskStateSnapshot> };
          if (sData?.snapshot) {
            store.hydrateFromState(sData.snapshot);
          }
        }
      } catch (err) {
        this.checkQuotaError(err);
      }
    }

    const ctx: Us500UserContext = {
      uid,
      webhookToken,
      geminiApiKey,
      geminiModel,
      telegramBotToken,
      telegramChatId,
      store,
      pendingFlushTimer: null,
      lastFlushAtMs: Date.now(),
      dirty: false,
    };
    this.users.set(uid, ctx);
    this.tokenToUid.set(webhookToken, uid);
    return ctx;
  }

  public async findContextByWebhookToken(token: string): Promise<Us500UserContext | null> {
    const clean = token.trim();
    if (!clean) return null;

    const cachedUid = this.tokenToUid.get(clean);
    if (cachedUid) {
      return this.getUserContext(cachedUid);
    }

    if (!this.db) return null;
    try {
      const snap = await this.db
        .collection(PROFILES_COL)
        .where('webhookToken', '==', clean)
        .limit(1)
        .get();
      if (snap.empty) return null;
      const doc = snap.docs[0];
      const data = doc.data() as Record<string, unknown>;
      this.tokenToUid.set(clean, doc.id);
      return this.getUserContext(doc.id, data);
    } catch (err) {
      this.checkQuotaError(err);
      return null;
    }
  }

  public async updateUserSecrets(uid: string, patch: Us500SecretsPatch): Promise<Us500UserContext> {
    const ctx = await this.getUserContext(uid);
    if (patch.clearGeminiKey) ctx.geminiApiKey = null;
    else if (typeof patch.geminiApiKey === 'string' && patch.geminiApiKey.trim()) {
      ctx.geminiApiKey = patch.geminiApiKey.trim();
    }
    if (typeof patch.geminiModel === 'string' && patch.geminiModel.trim()) {
      ctx.geminiModel = patch.geminiModel.trim();
    }
    if (patch.clearTelegram) {
      ctx.telegramBotToken = null;
      ctx.telegramChatId = null;
    } else {
      if (typeof patch.telegramBotToken === 'string' && patch.telegramBotToken.trim()) {
        ctx.telegramBotToken = patch.telegramBotToken.trim();
      }
      if (typeof patch.telegramChatId === 'string' && patch.telegramChatId.trim()) {
        ctx.telegramChatId = patch.telegramChatId.trim();
      }
    }

    if (this.db && Date.now() >= this.quotaPausedUntilMs) {
      try {
        await this.db.collection(PROFILES_COL).doc(uid).set(
          {
            uid,
            webhookToken: ctx.webhookToken,
            geminiApiKey: ctx.geminiApiKey,
            geminiModel: ctx.geminiModel,
            telegramBotToken: ctx.telegramBotToken,
            telegramChatId: ctx.telegramChatId,
            updatedAt: new Date().toISOString(),
          },
          { merge: true },
        );
      } catch (err) {
        this.checkQuotaError(err);
      }
    }
    return ctx;
  }

  public schedulePersist(uid: string, urgent = false): void {
    const ctx = this.users.get(uid);
    if (!ctx || !this.db) return;
    ctx.dirty = true;

    const now = Date.now();
    if (now < this.quotaPausedUntilMs) return;

    const elapsed = now - ctx.lastFlushAtMs;
    if (!urgent && elapsed < ROUTINE_FLUSH_MIN_INTERVAL_MS) {
      return;
    }

    if (ctx.pendingFlushTimer) {
      if (!urgent) return;
      clearTimeout(ctx.pendingFlushTimer);
      ctx.pendingFlushTimer = null;
    }

    ctx.pendingFlushTimer = setTimeout(() => {
      ctx.pendingFlushTimer = null;
      void this.flushUserNow(uid);
    }, URGENT_FLUSH_DEBOUNCE_MS);
  }

  public async flushUserNow(uid: string): Promise<void> {
    const ctx = this.users.get(uid);
    if (!ctx || !this.db || !ctx.dirty) return;
    if (Date.now() < this.quotaPausedUntilMs) return;

    if (ctx.pendingFlushTimer) {
      clearTimeout(ctx.pendingFlushTimer);
      ctx.pendingFlushTimer = null;
    }

    try {
      const snapshot = ctx.store.getSnapshot();
      await this.db.collection(STATES_COL).doc(uid).set(
        {
          uid,
          snapshot,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );
      ctx.dirty = false;
      ctx.lastFlushAtMs = Date.now();
    } catch (err) {
      this.checkQuotaError(err);
    }
  }

  public async flushAllDirty(): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const [uid, ctx] of this.users.entries()) {
      if (ctx.dirty) {
        tasks.push(this.flushUserNow(uid));
      }
    }
    await Promise.allSettled(tasks);
  }

  private checkQuotaError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota exceeded') || msg.includes('429')) {
      this.quotaPausedUntilMs = Date.now() + QUOTA_BACKOFF_MS;
    }
  }
}
