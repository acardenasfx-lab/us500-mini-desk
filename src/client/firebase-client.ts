import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

let currentUser: User | null = null;
let cachedIdToken: string | null = null;
const listeners: Array<(user: User | null) => void> = [];

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  cachedIdToken = user ? await user.getIdToken() : null;
  for (const fn of listeners) {
    try {
      fn(user);
    } catch {
      // ignore listener errors
    }
  }
});

export function onDeskAuthChange(cb: (user: User | null) => void): () => void {
  listeners.push(cb);
  cb(currentUser);
  return () => {
    const idx = listeners.indexOf(cb);
    if (idx >= 0) listeners.splice(idx, 1);
  };
}

export async function getFreshIdToken(): Promise<string | null> {
  if (!auth.currentUser) return null;
  cachedIdToken = await auth.currentUser.getIdToken();
  return cachedIdToken;
}

export function getCachedIdToken(): string | null {
  return cachedIdToken;
}

export function getCurrentUser(): User | null {
  return currentUser;
}

export async function signInWithGoogle(): Promise<{
  ok: boolean;
  user?: User;
  error?: string;
}> {
  try {
    const result = await signInWithPopup(auth, new GoogleAuthProvider());
    cachedIdToken = await result.user.getIdToken();
    return { ok: true, user: result.user };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export async function signOutDesk(): Promise<void> {
  await signOut(auth);
  cachedIdToken = null;
  currentUser = null;
}

(window as unknown as Record<string, unknown>).DeskAuth = {
  onDeskAuthChange,
  getFreshIdToken,
  getCachedIdToken,
  getCurrentUser,
  signInWithGoogle,
  signOutDesk,
};
