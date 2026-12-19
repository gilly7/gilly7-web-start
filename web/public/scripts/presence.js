// MeChat254 — realtime presence + typing (Firebase Realtime Database)

import { state } from './state.js';

let selfStatusRef = null;
let selfConnectedUnsub = null;
let selfOnDisconnect = null;

// Typing state (one active conversation watched at a time)
let typingCid = null;
let typingUnsub = null;
let typingCallback = null;
let typingTimer = null;
let typingActive = false;
let typingLastWrite = 0;
let typingRef = null;
let typingOnDisconnect = null;

function rtdb() {
  return state.fb?.rtdb || null;
}

function dbFns() {
  return state.fb?.dbMod || null;
}

// ---------------------------------------------------------------------------
// Presence (status/{uid} = { state: 'online' | 'offline', lastChanged: number })
// ---------------------------------------------------------------------------

export function startPresence(uid) {
  stopPresence();
  const db = rtdb();
  const fns = dbFns();
  if (!db || !fns || !uid) return;
  const { ref, onValue, set, onDisconnect, serverTimestamp } = fns;

  selfStatusRef = ref(db, `status/${uid}`);
  selfOnDisconnect = onDisconnect(selfStatusRef);
  selfOnDisconnect.set({ state: 'offline', lastChanged: serverTimestamp() });

  const connectedRef = ref(db, '.info/connected');
  selfConnectedUnsub = onValue(connectedRef, (snap) => {
    if (snap.val() !== true || !selfStatusRef) return;
    // Re-arm onDisconnect on every reconnect, then publish online.
    selfOnDisconnect
      .set({ state: 'offline', lastChanged: serverTimestamp() })
      .then(() => set(selfStatusRef, { state: 'online', lastChanged: serverTimestamp() }))
      .catch(() => { /* rules / offline — ignore */ });
  });
}

export async function setSelfOffline() {
  if (!selfStatusRef) return;
  const fns = dbFns();
  if (!fns) return;
  try {
    await fns.set(selfStatusRef, { state: 'offline', lastChanged: fns.serverTimestamp() });
  } catch {
    // ignore
  }
}

export function stopPresence() {
  if (selfConnectedUnsub) {
    try { selfConnectedUnsub(); } catch { /* ignore */ }
    selfConnectedUnsub = null;
  }
  if (selfOnDisconnect) {
    try { selfOnDisconnect.cancel(); } catch { /* ignore */ }
    selfOnDisconnect = null;
  }
  selfStatusRef = null;
}

/**
 * Subscribe (once) to presence docs for the given uids. Listeners persist for
 * the signed-in session and are cleaned up by resetUserState().
 */
export function watchPresence(uids) {
  const db = rtdb();
  const fns = dbFns();
  if (!db || !fns || !state.authUser) return;
  const { ref, onValue } = fns;
  const myUid = state.authUser.uid;
  uids.forEach((uid) => {
    if (!uid || uid === myUid || state.presenceWatchers.has(uid)) return;
    if (state.presenceWatchers.size >= 80) return; // keep listener count bounded
    const statusRef = ref(db, `status/${uid}`);
    const unsub = onValue(
      statusRef,
      (snap) => {
        const value = snap.val();
        state.presence.set(uid, value || { state: 'offline', lastChanged: 0 });
        document.dispatchEvent(new CustomEvent('mechat:presence', { detail: { uid } }));
      },
      () => {
        state.presence.set(uid, { state: 'offline', lastChanged: 0 });
        document.dispatchEvent(new CustomEvent('mechat:presence', { detail: { uid } }));
      }
    );
    state.presenceWatchers.set(uid, () => {
      try { unsub(); } catch { /* ignore */ }
    });
  });
}

/**
 * Returns the effective presence to display for a user, respecting privacy.
 * Returns null when privacy settings hide presence entirely.
 */
export function getVisiblePresence(uid, profile) {
  if (!uid || !profile) return null;
  const privacy = profile.privacy || {};
  const raw = state.presence.get(uid);
  const online = raw?.state === 'online';
  const lastChanged = raw?.lastChanged || 0;
  if (online) {
    return privacy.showOnline === false ? null : { online: true, lastChanged };
  }
  if (privacy.showLastSeen === false || privacy.showOnline === false) return null;
  return { online: false, lastChanged };
}

export function isOnline(uid) {
  return state.presence.get(uid)?.state === 'online';
}

// ---------------------------------------------------------------------------
// Typing (typing/{conversationId}/{uid} = { at: epochMillis })
// ---------------------------------------------------------------------------

export function watchTyping(cid, callback) {
  stopTyping();
  clearTypingWatch();
  typingRef = null;
  typingOnDisconnect = null;
  typingActive = false;
  const db = rtdb();
  const fns = dbFns();
  if (!cid || !db || !fns || !state.authUser) {
    callback?.([]);
    return;
  }
  const { ref, onValue } = fns;
  typingCid = cid;
  typingCallback = callback;
  const typingRefPath = ref(db, `typing/${cid}`);
  typingUnsub = onValue(
    typingRefPath,
    (snap) => {
      const data = snap.val() || {};
      const now = Date.now();
      const myUid = state.authUser?.uid;
      const active = Object.entries(data)
        .filter(([uid, value]) => uid !== myUid && value && now - Number(value.at || 0) < 6000)
        .map(([uid, value]) => ({ uid, at: Number(value.at || 0) }));
      callback?.(active);
    },
    () => callback?.([])
  );
}

export function clearTypingWatch() {
  if (typingUnsub) {
    try { typingUnsub(); } catch { /* ignore */ }
    typingUnsub = null;
  }
  typingCid = null;
  typingCallback = null;
}

export function signalTyping() {
  if (!typingCid || !state.authUser) return;
  const db = rtdb();
  const fns = dbFns();
  if (!db || !fns) return;
  const { ref, set, onDisconnect } = fns;
  const now = Date.now();
  if (!typingRef) {
    typingRef = ref(db, `typing/${typingCid}/${state.authUser.uid}`);
    typingOnDisconnect = onDisconnect(typingRef);
    typingOnDisconnect.remove();
  }
  // Throttle writes: heartbeat at most once every 2 seconds while typing.
  if (!typingActive || now - typingLastWrite > 2000) {
    typingActive = true;
    typingLastWrite = now;
    set(typingRef, { at: now }).catch(() => {});
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => stopTyping(), 3200);
}

export function stopTyping() {
  clearTimeout(typingTimer);
  typingTimer = null;
  if (typingActive && typingRef) {
    const fns = dbFns();
    if (fns) {
      try { fns.remove(typingRef); } catch { /* ignore */ }
    }
  }
  if (typingOnDisconnect) {
    try { typingOnDisconnect.cancel(); } catch { /* ignore */ }
  }
  typingActive = false;
  typingLastWrite = 0;
  typingRef = null;
  typingOnDisconnect = null;
}
