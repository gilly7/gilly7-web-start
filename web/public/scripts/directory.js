// MeChat254 — user directory: profile cache, live watchers, user search

import { state } from './state.js';
import { toMillis } from './utils.js';

const pendingFetches = new Set();
const watching = new Set();

const fns = () => state.fb.firestoreMod;
const db = () => state.fb.db;

export function getProfile(uid) {
  if (!uid) return null;
  if (uid === state.authUser?.uid) {
    return state.profile || state.profiles.get(uid) || null;
  }
  return state.profiles.get(uid) || null;
}

function notify(uids) {
  document.dispatchEvent(new CustomEvent('mechat:profiles-updated', { detail: { uids } }));
}

/**
 * Fetch public profiles for uids that are not cached yet (one-time reads).
 * Results are cached in state.profiles and a profiles-updated event is fired.
 */
export async function ensureProfiles(uids = []) {
  const { doc, getDoc } = fns();
  const toFetch = Array.from(new Set(uids)).filter((uid) => {
    return uid && uid !== state.authUser?.uid && !state.profiles.has(uid) && !pendingFetches.has(uid);
  });
  if (!toFetch.length) return;
  toFetch.forEach((uid) => pendingFetches.add(uid));
  const loaded = [];
  await Promise.all(toFetch.map(async (uid) => {
    try {
      const snap = await getDoc(doc(db(), 'users', uid));
      if (snap.exists()) {
        state.profiles.set(uid, { ...snap.data(), uid });
        loaded.push(uid);
      } else {
        state.profiles.set(uid, {
          uid,
          displayName: 'MeChat254 user',
          username: '',
          photoURL: '',
          about: '',
          privacy: { showOnline: true, showLastSeen: true, discoverable: true },
          _missing: true,
        });
      }
    } catch (err) {
      console.warn('ensureProfiles failed for', uid, err?.code || err);
    } finally {
      pendingFetches.delete(uid);
    }
  }));
  if (loaded.length) notify(loaded);
}

/**
 * Subscribe to live updates for a single profile (used for the active DM partner).
 * Listeners live until resetUserState() cleans state.profileWatchers.
 */
export function watchProfile(uid) {
  if (!uid || uid === state.authUser?.uid || watching.has(uid)) return;
  const { doc, onSnapshot } = fns();
  watching.add(uid);
  const unsub = onSnapshot(
    doc(db(), 'users', uid),
    (snap) => {
      if (snap.exists()) {
        state.profiles.set(uid, { ...snap.data(), uid });
        notify([uid]);
      }
    },
    () => { /* ignore */ }
  );
  state.profileWatchers.set(uid, () => {
    watching.delete(uid);
    try { unsub(); } catch { /* ignore */ }
  });
}

export function resetDirectoryCache() {
  pendingFetches.clear();
  watching.clear();
}

/**
 * Prefix search across usernameLower and displayNameLower (two single-field
 * range queries — no composite index needed). Returns merged public profiles.
 */
export async function searchUsers(rawQuery) {
  const { collection, query, where, limit, getDocs } = fns();
  const me = state.authUser?.uid;
  let q = String(rawQuery || '').trim().toLowerCase();
  if (q.startsWith('@')) q = q.slice(1);
  if (q.length < 2) return [];
  const end = `${q}\uf8ff`;
  const usersCol = collection(db(), 'users');
  const [byUsername, byName] = await Promise.all([
    getDocs(query(usersCol, where('usernameLower', '>=', q), where('usernameLower', '<=', end), limit(8))).catch((err) => {
      console.warn('username search failed', err?.code || err);
      return null;
    }),
    getDocs(query(usersCol, where('displayNameLower', '>=', q), where('displayNameLower', '<=', end), limit(8))).catch((err) => {
      console.warn('name search failed', err?.code || err);
      return null;
    }),
  ]);
  if (byUsername === null && byName === null) {
    throw new Error('User search is unavailable right now.');
  }
  const map = new Map();
  const add = (docSnap) => {
    const data = docSnap.data();
    const uid = docSnap.id;
    if (uid === me) return;
    if (data.privacy?.discoverable === false) return;
    map.set(uid, { ...data, uid });
  };
  byUsername?.forEach(add);
  byName?.forEach(add);
  const results = Array.from(map.values());
  results.forEach((profile) => state.profiles.set(profile.uid, profile));
  return results.sort((a, b) => {
    const aExact = a.usernameLower === q || a.displayNameLower === q ? 0 : 1;
    const bExact = b.usernameLower === q || b.displayNameLower === q ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return String(a.displayName || '').localeCompare(String(b.displayName || ''));
  });
}

export function sortByLastSeen(profiles) {
  return [...profiles].sort((a, b) => toMillis(b.lastChanged) - toMillis(a.lastChanged));
}
