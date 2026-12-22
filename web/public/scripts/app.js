// MeChat254 — application shell, session lifecycle, directory and views

import { state, resetUserState, loadHiddenMessages } from './state.js';
import {
  $, $$, icon, hydrateIcons, escapeHtml, escapeAttr, avatarHtml, debounce, toast,
  openModal, closeModal, confirmDialog, openContextMenu, closeContextMenu,
  toMillis, formatListTime, formatLastSeen, copyText, isMobileView,
} from './utils.js';
import { getFb } from './firebase.js';
import {
  startPresence, setSelfOffline, stopPresence, watchPresence, getVisiblePresence,
} from './presence.js';
import {
  ensureProfiles, watchProfile, searchUsers, resetDirectoryCache,
} from './directory.js';
import {
  initChat, openConversation, closeConversation, onActiveConversationUpdate,
  onProfilesUpdated, onProfileChanged, refreshMessages, startDmWithUser, createGroup,
  addGroupMembers, conversationTitle, conversationPartner, conversationPhoto,
  renderActiveHeader,
} from './chat.js';
import { compressImage, uploadToStorage, validateAvatarFile } from './media.js';
import {
  setConvPref, clearConversationForMe, hideConversationForMe, markConversationUnread,
  markConversationReadNow, toggleContact, blockUser, unblockUser, openReportModal,
} from './social.js';
import {
  initInfoPanel, openInfoPanel, closeInfoPanel, refreshInfoPanel, isInfoPanelOpen,
} from './info-panel.js';
import {
  renderNotificationSettings, silentRefreshToken, enableNotifications, disableNotifications,
} from './notifications.js';
import {
  loadPhoneStatus, saveMyPhone, removeMyPhone, openSyncContactsModal,
} from './contact-sync.js';

const LOGO_SVG = `
  <svg class="logo-mark logo-lg" viewBox="0 0 64 64" aria-hidden="true">
    <rect x="2" y="2" width="60" height="60" rx="17" class="logo-bg"/>
    <path d="M13 23a11 11 0 0 1 11-11h16a11 11 0 0 1 11 11v9a11 11 0 0 1-11 11H30l-10 8v-8.6A11 11 0 0 1 13 32Z" class="logo-bubble"/>
    <circle cx="23.5" cy="27.5" r="2.7" class="logo-dot"/>
    <circle cx="32" cy="27.5" r="2.7" class="logo-dot"/>
    <circle cx="40.5" cy="27.5" r="2.7" class="logo-dot"/>
    <path d="M46 50.5a9 9 0 0 0 6-8.5v-3" class="logo-tail" fill="none"/>
  </svg>`;

const THEME_KEY = 'mechat254_theme';
const USERNAME_RE = /^[a-z0-9_]{3,24}$/;

let fb = null;
let sessionUid = null;
let dataUnsubs = [];
let convInitialLoaded = false;
let lastConvPreview = new Map();
let pendingConversationId = null;
let onboardingOpen = false;
let onboardingShownFor = null;
let convSearch = '';
let peopleSearchSeq = 0;
let installPrompt = null;
let uiBound = false;

const uid = () => state.authUser?.uid || '';
const fns = () => fb.firestoreMod;
const db = () => fb.db;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function friendlyError(err) {
  const code = err?.code || '';
  if (code.includes('username-taken')) return 'That username is already taken.';
  if (code === 'invalid-name' || code === 'invalid-username') return err.message;
  if (code.includes('permission-denied')) return 'You do not have permission to do that.';
  if (code.includes('unauthenticated')) return 'Your session expired. Please sign in again.';
  if (code.includes('unavailable')) return 'You appear to be offline. Check your connection and try again.';
  if (code.includes('failed-precondition')) return 'This needs a Firestore index that has not been deployed yet.';
  if (code.includes('storage/unauthorized')) return 'Storage rejected the upload (check type and size).';
  if (code.includes('storage/canceled')) return 'Upload cancelled.';
  return err?.message || 'Something went wrong. Please try again.';
}

function safePhoto(url) {
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : '';
}

function validateDisplayName(raw) {
  const value = String(raw || '').trim().replace(/\s+/g, ' ');
  if (value.length < 1) return { ok: false, message: 'Display name is required.' };
  if (value.length > 60) return { ok: false, message: 'Display name must be 60 characters or fewer.' };
  return { ok: true, value };
}

function normalizeUsername(raw) {
  return String(raw || '').trim().replace(/^@+/, '').toLowerCase();
}

function validateUsername(raw) {
  const value = normalizeUsername(raw);
  if (!USERNAME_RE.test(value)) {
    return { ok: false, value, message: 'Usernames must be 3–24 characters using lowercase letters, numbers and underscores.' };
  }
  return { ok: true, value };
}

function generateUsername(displayName) {
  let base = String(displayName || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9_]/g, '').slice(0, 18);
  if (base.length < 3) base = `user${base}${Math.floor(100 + Math.random() * 900)}`.slice(0, 24);
  return base;
}

function updateNetworkBanner() {
  $('#offline-banner')?.classList.toggle('hidden', navigator.onLine !== false);
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function applyTheme(choice) {
  const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
  const resolved = choice === 'system' ? (prefersLight ? 'light' : 'dark') : choice;
  document.documentElement.dataset.theme = resolved;
  const meta = $('#theme-color-meta');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#edf1f5' : '#070d17');
  $$('.segment[data-theme-choice]').forEach((b) => {
    b.setAttribute('aria-checked', b.dataset.themeChoice === choice ? 'true' : 'false');
  });
  const railIcon = $('#rail-theme-icon');
  if (railIcon) {
    const name = resolved === 'light' ? 'moon' : 'sun';
    railIcon.dataset.icon = name;
    railIcon.innerHTML = icon(name);
  }
}

function initTheme() {
  let choice = 'system';
  try { choice = localStorage.getItem(THEME_KEY) || 'system'; } catch { /* ignore */ }
  if (!['system', 'light', 'dark'].includes(choice)) choice = 'system';
  state.themeChoice = choice;
  applyTheme(choice);
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (state.themeChoice === 'system') applyTheme('system');
    });
  } catch { /* older browsers */ }
}

function setThemeChoice(choice) {
  if (!['system', 'light', 'dark'].includes(choice)) return;
  state.themeChoice = choice;
  try { localStorage.setItem(THEME_KEY, choice); } catch { /* ignore */ }
  applyTheme(choice);
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function showAuthError(message) {
  const el = $('#auth-error');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden');
}

function showAuthScreen() {
  $('#boot-screen')?.classList.add('hidden');
  $('#app-shell')?.classList.add('hidden');
  $('#auth-screen')?.classList.remove('hidden');
  document.body.classList.remove('chat-open', 'modal-open');
}

function showBootError(message) {
  const boot = $('#boot-screen');
  if (!boot) return;
  boot.classList.remove('hidden');
  boot.innerHTML = `
    <svg class="logo-mark logo-xl" viewBox="0 0 64 64" aria-hidden="true">
      <rect x="2" y="2" width="60" height="60" rx="17" class="logo-bg"/>
      <path d="M13 23a11 11 0 0 1 11-11h16a11 11 0 0 1 11 11v9a11 11 0 0 1-11 11H30l-10 8v-8.6A11 11 0 0 1 13 32Z" class="logo-bubble"/>
      <circle cx="23.5" cy="27.5" r="2.7" class="logo-dot"/><circle cx="32" cy="27.5" r="2.7" class="logo-dot"/><circle cx="40.5" cy="27.5" r="2.7" class="logo-dot"/>
    </svg>
    <p class="boot-brand">MeChat<span>254</span></p>
    <p style="max-width:38ch;text-align:center;color:var(--text-muted);font-size:14px;line-height:1.55">${escapeHtml(message)}</p>
    <button type="button" class="btn btn-primary" id="boot-retry">Retry</button>`;
  boot.querySelector('#boot-retry')?.addEventListener('click', () => location.reload());
}

async function handleSignIn() {
  const btn = $('#google-sign-in-btn');
  if (!fb || !btn || btn.disabled) return;
  const errEl = $('#auth-error');
  errEl?.classList.add('hidden');
  btn.disabled = true;
  const provider = new fb.authMod.GoogleAuthProvider();
  try {
    await fb.authMod.signInWithPopup(fb.auth, provider);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      // User closed the popup — not an error worth shouting about.
    } else if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      try {
        await fb.authMod.signInWithRedirect(fb.auth, provider);
      } catch (err2) {
        showAuthError(friendlyError(err2));
      }
    } else if (code === 'auth/account-exists-with-different-credential') {
      showAuthError('An account already exists with this email using a different sign-in method.');
    } else if (code === 'auth/network-request-failed') {
      showAuthError('Network error. Check your connection and try again.');
    } else if (code === 'auth/unauthorized-domain') {
      showAuthError('This domain is not authorised for Google sign-in in Firebase Authentication.');
    } else if (code === 'auth/operation-not-allowed') {
      showAuthError('Google sign-in is not enabled for this Firebase project.');
    } else {
      showAuthError(friendlyError(err));
    }
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Profile bootstrap & updates
// ---------------------------------------------------------------------------

async function ensureProfile(user) {
  const userRef = fns().doc(db(), 'users', user.uid);
  const existing = await fns().getDoc(userRef);
  if (existing.exists()) {
    state.profile = { ...existing.data(), uid: user.uid };
    return;
  }
  const displayName = validateDisplayName(user.displayName || 'MeChat254 user').value || 'MeChat254 user';
  const base = generateUsername(displayName);
  let lastErr = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = attempt === 0
      ? base
      : `${base.slice(0, 20)}${Math.floor(100 + Math.random() * 900)}`.slice(0, 24);
    try {
      const result = await fns().runTransaction(db(), async (tx) => {
        // All reads happen before writes.
        const uSnap = await tx.get(userRef);
        const nRef = fns().doc(db(), 'usernames', candidate);
        const nSnap = await tx.get(nRef);
        if (uSnap.exists()) return { existing: { ...uSnap.data(), uid: user.uid } };
        if (nSnap.exists() && nSnap.data().uid !== user.uid) {
          const err = new Error('taken');
          err.code = 'username-taken';
          throw err;
        }
        const profile = {
          uid: user.uid,
          displayName,
          displayNameLower: displayName.toLowerCase(),
          username: candidate,
          usernameLower: candidate,
          photoURL: safePhoto(user.photoURL),
          about: '',
          onboarded: false,
          privacy: { showOnline: true, showLastSeen: true, discoverable: true },
          createdAt: fns().serverTimestamp(),
          updatedAt: fns().serverTimestamp(),
        };
        if (!nSnap.exists()) {
          tx.set(nRef, { uid: user.uid, username: candidate, createdAt: fns().serverTimestamp() });
        }
        tx.set(userRef, profile);
        return { profile: { ...profile, uid: user.uid } };
      });
      if (result.existing) { state.profile = result.existing; return; }
      if (result.profile) { state.profile = result.profile; return; }
    } catch (err) {
      lastErr = err;
      if (err?.code === 'username-taken' || err?.message === 'taken') continue;
      throw err;
    }
  }
  throw lastErr || new Error('Could not allocate a username. Please try again.');
}

async function checkUsernameAvailability(raw) {
  const check = validateUsername(raw);
  if (!check.ok) return check;
  const current = state.profile?.usernameLower || state.profile?.username || '';
  if (check.value === current) return { ok: true, value: check.value, message: 'This is your current username.' };
  try {
    const snap = await fns().getDoc(fns().doc(db(), 'usernames', check.value));
    if (snap.exists() && snap.data().uid !== uid()) {
      return { ok: false, value: check.value, message: 'That username is already taken.' };
    }
    return { ok: true, value: check.value, message: 'Username is available.' };
  } catch {
    return { ok: true, value: check.value, message: '' };
  }
}

/**
 * Saves profile fields + optional username change atomically via transaction.
 * Also used by onboarding and the avatar upload flow.
 */
async function saveProfileFields({ displayName, username, about, photoURL }) {
  const me = uid();
  if (!me || !state.profile) throw new Error('You need to be signed in to update your profile.');
  const nameCheck = validateDisplayName(displayName);
  if (!nameCheck.ok) { const e = new Error(nameCheck.message); e.code = 'invalid-name'; throw e; }
  const userCheck = validateUsername(username);
  if (!userCheck.ok) { const e = new Error(userCheck.message); e.code = 'invalid-username'; throw e; }
  const nextName = nameCheck.value;
  const nextUsername = userCheck.value;
  const cleanAbout = String(about || '').trim().slice(0, 160);
  const nextPhoto = photoURL !== undefined ? safePhoto(photoURL) : safePhoto(state.profile.photoURL);
  const userRef = fns().doc(db(), 'users', me);

  await fns().runTransaction(db(), async (tx) => {
    const uSnap = await tx.get(userRef);
    if (!uSnap.exists()) throw new Error('Your profile could not be found. Please sign out and back in.');
    const existing = uSnap.data();
    const oldUsername = existing.usernameLower || existing.username || '';
    const usernameChanged = nextUsername !== oldUsername;
    const newRef = fns().doc(db(), 'usernames', nextUsername);
    const oldRef = oldUsername ? fns().doc(db(), 'usernames', oldUsername) : null;
    let newSnap = null;
    let oldSnap = null;
    if (usernameChanged) {
      newSnap = await tx.get(newRef);
      if (oldRef) oldSnap = await tx.get(oldRef);
      if (newSnap.exists() && newSnap.data().uid !== me) {
        const e = new Error('That username is already taken.');
        e.code = 'username-taken';
        throw e;
      }
    }
    if (usernameChanged) {
      if (!newSnap.exists()) {
        tx.set(newRef, { uid: me, username: nextUsername, createdAt: fns().serverTimestamp() });
      }
      if (oldRef && oldSnap?.exists() && oldSnap.data().uid === me) tx.delete(oldRef);
    }
    const privacy = existing.privacy && typeof existing.privacy === 'object'
      ? existing.privacy
      : { showOnline: true, showLastSeen: true, discoverable: true };
    tx.update(userRef, {
      displayName: nextName,
      displayNameLower: nextName.toLowerCase(),
      username: nextUsername,
      usernameLower: nextUsername,
      photoURL: nextPhoto,
      about: cleanAbout,
      onboarded: true,
      privacy,
      updatedAt: fns().serverTimestamp(),
    });
  });

  state.profile = {
    ...state.profile,
    displayName: nextName,
    displayNameLower: nextName.toLowerCase(),
    username: nextUsername,
    usernameLower: nextUsername,
    photoURL: nextPhoto,
    about: cleanAbout,
    onboarded: true,
  };
  return state.profile;
}

async function handleAvatarFile(file) {
  const err = validateAvatarFile(file);
  if (err) { toast(err, 'error'); return; }
  if (!state.profile) return;
  const btn = $('#change-photo-btn');
  if (btn) btn.disabled = true;
  try {
    toast('Optimising photo…', 'info', { timeout: 1200 });
    const blob = await compressImage(file, { maxDim: 320, quality: 0.85, maxBytes: 900 * 1024 });
    const contentType = blob.type || 'image/jpeg';
    const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
    const res = await uploadToStorage(`avatars/${uid()}/${Date.now()}.${ext}`, blob, { contentType });
    await saveProfileFields({
      displayName: state.profile.displayName,
      username: state.profile.username,
      about: state.profile.about || '',
      photoURL: res.url,
    });
    toast('Profile photo updated', 'success', { timeout: 2000 });
  } catch (e) {
    console.error('Avatar upload failed', e);
    toast(friendlyError(e), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle & Firestore listeners
// ---------------------------------------------------------------------------

async function teardownSession() {
  const hadSession = Boolean(sessionUid || state.authUser);
  sessionUid = null;
  dataUnsubs.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  dataUnsubs = [];
  onboardingOpen = false;
  onboardingShownFor = null;
  convInitialLoaded = false;
  lastConvPreview = new Map();
  closeInfoPanel();
  closeContextMenu();
  closeModal();
  if (hadSession && fb && state.authUser) {
    try { await disableNotifications({ silent: true }); } catch { /* ignore */ }
  }
  if (hadSession) {
    try { await setSelfOffline(); } catch { /* ignore */ }
  }
  stopPresence();
  try { await closeConversation(); } catch { /* ignore */ }
  document.body.classList.remove('chat-open', 'chat-open', 'modal-open');
}

function attachProfileListener(userUid) {
  const { doc, onSnapshot } = fns();
  const unsub = onSnapshot(doc(db(), 'users', userUid), (snap) => {
    if (!snap.exists() || sessionUid !== userUid) return;
    state.profile = { ...snap.data(), uid: userUid };
    updateRailProfile();
    onProfileChanged();
    syncSettingsFromProfile();
    renderConversationList();
    refreshInfoPanel();
    if (!state.profile.onboarded) maybeShowOnboarding();
  }, (err) => {
    console.warn('Profile listener error', err?.code || err);
  });
  dataUnsubs.push(unsub);
}

function attachPrefsListener(userUid) {
  const { collection, onSnapshot } = fns();
  const unsub = onSnapshot(collection(db(), 'users', userUid, 'prefs'), (snap) => {
    if (sessionUid !== userUid) return;
    const map = new Map();
    snap.docs.forEach((d) => map.set(d.id, d.data()));
    state.convPrefs = map;
    renderConversationList();
    if (state.activeConvId) refreshMessages({ preserveScroll: true });
    refreshInfoPanel();
  }, (err) => {
    console.warn('Prefs listener error', err?.code || err);
  });
  dataUnsubs.push(unsub);
}

function attachContactsListener(userUid) {
  const { collection, onSnapshot } = fns();
  const unsub = onSnapshot(collection(db(), 'users', userUid, 'contacts'), (snap) => {
    if (sessionUid !== userUid) return;
    const map = new Map();
    snap.docs.forEach((d) => {
      const data = d.data();
      const contactUid = data.uid || d.id;
      if (contactUid) map.set(contactUid, data);
    });
    state.contacts = map;
    renderContacts();
    ensureProfiles(Array.from(map.keys())).then(() => {
      if (sessionUid === userUid) { renderContacts(); renderPeopleResults(); }
    });
    renderPeopleResults();
    refreshInfoPanel();
  }, (err) => {
    console.warn('Contacts listener error', err?.code || err);
  });
  dataUnsubs.push(unsub);
}

function attachBlockedListener(userUid) {
  const { collection, onSnapshot } = fns();
  const unsub = onSnapshot(collection(db(), 'users', userUid, 'blocked'), (snap) => {
    if (sessionUid !== userUid) return;
    state.blocked = new Set(snap.docs.map((d) => d.data().uid || d.id));
    renderConversationList();
    renderContacts();
    renderPeopleResults();
    updateBlockedBanner();
    refreshInfoPanel();
  }, (err) => {
    console.warn('Blocked listener error', err?.code || err);
  });
  dataUnsubs.push(unsub);
}

function attachConversationListener(userUid) {
  const { collection, query, where, orderBy, limit, onSnapshot } = fns();
  const q = query(
    collection(db(), 'conversations'),
    where('memberIds', 'array-contains', userUid),
    orderBy('updatedAt', 'desc'),
    limit(50)
  );
  const unsub = onSnapshot(q, (snap) => {
    if (sessionUid !== userUid) return;
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    handleConversationsSnapshot(list, userUid);
  }, (err) => {
    console.error('Conversations listener error', err);
    if (sessionUid !== userUid) return;
    if (err?.code === 'failed-precondition') {
      toast('Conversation list needs a Firestore index. Deploy firestore.indexes.json (see docs).', 'error', { timeout: 8000 });
    } else if (err?.code === 'permission-denied') {
      toast('You do not have permission to read conversations.', 'error');
    } else {
      toast('Could not load conversations. Check your connection.', 'error');
    }
    renderConversationList();
  });
  dataUnsubs.push(unsub);
}

function notifyForeground(conv, last) {
  const senderName = last.senderName || state.profiles.get(last.senderId)?.displayName || 'New message';
  const title = conv.type === 'group' ? `${conv.name || 'Group'} · ${senderName}` : senderName;
  let body = last.text || 'New message';
  if (last.type === 'image' && !last.text) body = 'Photo';
  else if (last.type === 'audio' && !last.text) body = 'Voice note';
  else if (last.type === 'video' && !last.text) body = 'Video';
  toast(`${title}: ${body}`, 'info', {
    timeout: 5200,
    actionLabel: 'Open',
    onAction: () => {
      setView('chats');
      openConversation(conv.id);
    },
  });
}

function handleConversationsSnapshot(list, userUid) {
  const previous = lastConvPreview;
  const nextPreview = new Map();
  if (convInitialLoaded) {
    for (const conv of list) {
      const last = conv.lastMessage;
      const prevId = previous.get(conv.id);
      if (last?.id) nextPreview.set(conv.id, last.id);
      if (last?.id && last.id !== prevId && last.senderId && last.senderId !== userUid) {
        const pref = state.convPrefs.get(conv.id) || {};
        const isActiveVisible = state.activeConvId === conv.id && document.visibilityState === 'visible';
        if (!pref.muted && !isActiveVisible) notifyForeground(conv, last);
      }
    }
  } else {
    for (const conv of list) if (conv.lastMessage?.id) nextPreview.set(conv.id, conv.lastMessage.id);
  }
  lastConvPreview = nextPreview;
  state.conversations = list;

  const uids = new Set();
  const dmPartners = new Set();
  list.forEach((conv) => {
    (conv.memberIds || []).forEach((id) => { uids.add(id); if (conv.type === 'dm' && id !== userUid) dmPartners.add(id); });
    if (conv.lastMessage?.senderId) uids.add(conv.lastMessage.senderId);
  });
  uids.delete(userUid);
  const uidList = Array.from(uids).filter(Boolean);
  watchPresence(uidList);
  dmPartners.forEach((id) => watchProfile(id));

  const activeId = state.activeConvId;
  if (activeId) {
    const active = list.find((c) => c.id === activeId);
    if (active) onActiveConversationUpdate(active);
    else if (convInitialLoaded) {
      toast('This conversation is no longer available.', 'info');
      closeConversation();
    }
  }

  renderConversationList();
  renderContacts();
  updateBlockedBanner();
  refreshInfoPanel();

  ensureProfiles(uidList).then(() => {
    if (sessionUid !== userUid) return;
    renderConversationList();
    renderContacts();
    renderPeopleResults();
    updateBlockedBanner();
    refreshInfoPanel();
    if (state.activeConvId) onProfilesUpdated();
  });

  if (!convInitialLoaded) {
    convInitialLoaded = true;
    if (pendingConversationId) {
      const cid = pendingConversationId;
      pendingConversationId = null;
      if (list.some((c) => c.id === cid)) openConversation(cid);
      else if (state.conversations.some((c) => c.id === cid) || cid) openConversation(cid);
    }
  }
}

async function startSession(user) {
  sessionUid = user.uid;
  state.authUser = user;
  state.profile = null;
  resetUserState();
  resetDirectoryCache();
  loadHiddenMessages(user.uid);
  convSearch = '';
  lastConvPreview = new Map();
  convInitialLoaded = false;
  onboardingShownFor = null;
  onboardingOpen = false;
  try {
    const url = new URL(location.href);
    pendingConversationId = url.searchParams.get('c') || pendingConversationId || null;
  } catch { pendingConversationId = null; }
  const searchEl = $('#conversation-search');
  if (searchEl) searchEl.value = '';
  $('#conversation-search-clear')?.classList.add('hidden');
  state.chatFilter = 'all';
  $$('.filter-tab').forEach((tab) => {
    const on = tab.dataset.filter === 'all';
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  setView('chats', { silent: true });
  initChat();
  initInfoPanel();

  try {
    await ensureProfile(user);
  } catch (err) {
    console.error('Profile setup failed', err);
    toast(friendlyError(err), 'error', { timeout: 6000 });
    state.profile = state.profile || {
      uid: user.uid,
      displayName: user.displayName || 'MeChat254 user',
      username: '',
      photoURL: user.photoURL || '',
      about: '',
      onboarded: true,
      privacy: { showOnline: true, showLastSeen: true, discoverable: true },
      _localOnly: true,
    };
  }
  if (sessionUid !== user.uid) return;

  updateRailProfile();
  syncSettingsFromProfile(true);
  startPresence(user.uid);
  attachProfileListener(user.uid);
  attachPrefsListener(user.uid);
  attachContactsListener(user.uid);
  attachBlockedListener(user.uid);
  attachConversationListener(user.uid);
  renderNotificationSettings();
  loadPhoneStatus();
  silentRefreshToken();
  if (!state.profile?.onboarded) maybeShowOnboarding();
}

async function onAuthChanged(user) {
  if (!user) {
    await teardownSession();
    resetUserState();
    resetDirectoryCache();
    state.authUser = null;
    state.profile = null;
    state.fb = fb;
    showAuthScreen();
    return;
  }
  $('#boot-screen')?.classList.add('hidden');
  $('#auth-screen')?.classList.add('hidden');
  $('#app-shell')?.classList.remove('hidden');
  state.fb = fb;
  if (sessionUid === user.uid) {
    // Token refresh for the same signed-in user.
    state.authUser = user;
    return;
  }
  await teardownSession();
  await startSession(user);
}

// ---------------------------------------------------------------------------
// Conversation list
// ---------------------------------------------------------------------------

function nameFor(userId) {
  if (!userId) return 'MeChat254 user';
  const profile = userId === uid() ? state.profile : state.profiles.get(userId);
  return profile?.displayName || 'MeChat254 user';
}

function isConversationHidden(conv, pref) {
  const hidden = pref || {};
  if (!hidden.hidden) return false;
  const hiddenAt = hidden.hiddenAt ? toMillis(hidden.hiddenAt) : Date.now();
  const lastAt = toMillis(conv.lastMessage?.at);
  // A new message after "delete for me" brings the conversation back.
  if (lastAt && hiddenAt && lastAt > hiddenAt) return false;
  return true;
}

function conversationPreview(conv) {
  const last = conv.lastMessage;
  if (!last) return 'No messages yet';
  let body = last.text || '';
  if (!body) {
    if (last.type === 'image') body = 'Photo';
    else if (last.type === 'audio') body = 'Voice note';
    else if (last.type === 'video') body = 'Video';
    else if (last.type === 'file') body = 'Document';
    else body = 'Message';
  }
  const mine = last.senderId === uid();
  const prefix = mine ? 'You: ' : (conv.type === 'group' ? `${last.senderName || 'Member'}: ` : '');
  return `${prefix}${body}`;
}

function updateUnreadBadges(total) {
  const label = total > 99 ? '99+' : String(total);
  [['#rail-unread-badge', 'rail-badge'], ['#mobile-unread-badge', 'bottom-badge']].forEach(([selector]) => {
    const el = $(selector);
    if (!el) return;
    el.textContent = label;
    el.classList.toggle('hidden', total <= 0);
  });
  document.querySelectorAll('[data-view="chats"]').forEach((el) => {
    if (total > 0) el.setAttribute('aria-label', `Chats, ${total} unread`);
    else el.setAttribute('aria-label', 'Chats');
  });
  if (!state.activeConvId) {
    document.title = total > 0 ? `(${label}) MeChat254` : 'MeChat254';
  }
}

function conversationRowHtml(conv, pref, unread, isActive) {
  const title = conversationTitle(conv);
  const photo = conversationPhoto(conv);
  const time = formatListTime(conv.lastMessage?.at || conv.updatedAt);
  const preview = conversationPreview(conv);
  const isDm = conv.type === 'dm';
  const otherId = isDm ? conversationPartner(conv) : null;
  const otherProfile = otherId ? state.profiles.get(otherId) : null;
  const presence = isDm && otherProfile ? getVisiblePresence(otherId, otherProfile) : null;
  const online = Boolean(presence?.online);
  const badges = [];
  if (pref.pinned) badges.push(`<span class="conv-flag" title="Pinned">${icon('pin')}</span>`);
  if (pref.muted) badges.push(`<span class="conv-flag" title="Muted">${icon('volumeX')}</span>`);
  const flags = badges.length ? `<span class="conv-flags">${badges.join('')}</span>` : '';
  const unreadBadge = unread > 0
    ? `<span class="conv-badge${pref.muted ? ' muted' : ''}" aria-label="${unread} unread">${unread > 99 ? '99+' : unread}</span>`
    : '';
  return `
    <div class="conv-row${isActive ? ' active' : ''}${unread > 0 ? ' unread' : ''}" role="listitem" data-cid="${escapeAttr(conv.id)}">
      <button type="button" class="conv-main" data-conv-open="${escapeAttr(conv.id)}" aria-label="Open conversation with ${escapeAttr(title)}${unread ? `, ${unread} unread` : ''}">
        <span class="avatar-wrap">
          ${avatarHtml(photo, title)}
          ${isDm && presence ? `<span class="presence-dot ${online ? 'online' : 'offline'}"></span>` : ''}
        </span>
        <span class="conv-content">
          <span class="conv-top">
            <span class="conv-name">${escapeHtml(title)}</span>
            <span class="conv-time">${escapeHtml(time)}</span>
          </span>
          <span class="conv-bottom">
            <span class="conv-preview">${escapeHtml(preview)}</span>
            ${flags}
            ${unreadBadge}
          </span>
        </span>
      </button>
      <button type="button" class="icon-btn icon-btn-sm conv-more" data-conv-menu="${escapeAttr(conv.id)}" aria-label="Options for ${escapeAttr(title)}" title="Conversation options">${icon('more')}</button>
    </div>`;
}

function renderConversationList() {
  const listEl = $('#conversation-list');
  const emptyEl = $('#chats-empty');
  if (!listEl || !emptyEl) return;
  const me = uid();
  if (!me) {
    listEl.innerHTML = '';
    emptyEl.classList.add('hidden');
    return;
  }
  const query = convSearch.trim().toLowerCase();
  const entries = state.conversations
    .map((conv) => {
      const pref = state.convPrefs.get(conv.id) || {};
      const unread = Math.max(0, Number(conv.unread?.[me]) || 0);
      return { conv, pref, unread, title: conversationTitle(conv) };
    })
    .filter(({ conv, pref }) => !isConversationHidden(conv, pref));

  let unreadTotal = 0;
  let unreadConversations = 0;
  entries.forEach(({ pref, unread }) => {
    if (unread > 0 && !pref.archived) unreadConversations += 1;
    if (unread > 0 && !pref.muted) unreadTotal += unread;
  });
  updateUnreadBadges(unreadTotal);

  const tabCount = $('#unread-tab-count');
  if (tabCount) {
    tabCount.textContent = String(unreadConversations);
    tabCount.classList.toggle('hidden', unreadConversations === 0);
  }

  const filter = state.chatFilter || 'all';
  const visible = entries.filter(({ conv, pref, unread, title }) => {
    if (filter === 'archived') {
      if (!pref.archived) return false;
    } else if (pref.archived) {
      return false;
    }
    if (filter === 'unread' && !unread) return false;
    if (query) {
      const haystack = [
        title,
        conv.lastMessage?.text || '',
        conv.lastMessage?.senderName || '',
        conv.type === 'group' ? 'group' : '',
      ].join(' ').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  visible.sort((a, b) => {
    const aPinned = a.pref.pinned ? 1 : 0;
    const bPinned = b.pref.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    const aAt = toMillis(a.conv.updatedAt) || toMillis(a.conv.lastMessage?.at);
    const bAt = toMillis(b.conv.updatedAt) || toMillis(b.conv.lastMessage?.at);
    if (aAt !== bAt) return bAt - aAt;
    return String(a.conv.id).localeCompare(String(b.conv.id));
  });

  listEl.innerHTML = visible
    .map(({ conv, pref, unread }) => conversationRowHtml(conv, pref, unread, state.activeConvId === conv.id))
    .join('');

  if (visible.length) {
    emptyEl.classList.add('hidden');
    emptyEl.innerHTML = '';
  } else {
    let html;
    if (query) {
      html = `${icon('search')}<h3>No conversations found</h3><p>Nothing matches “${escapeHtml(convSearch.trim())}”. Try a different name or clear the search.</p>`;
    } else if (filter === 'archived') {
      html = `${icon('archive')}<h3>No archived conversations</h3><p>Archived chats stay out of your main list until you unarchive them or a new message arrives.</p>`;
    } else if (filter === 'unread') {
      html = `${icon('checkCheck')}<h3>You're all caught up</h3><p>No unread conversations right now.</p>`;
    } else {
      html = `${icon('message')}<h3>No conversations yet</h3><p>Start a private chat with someone or bring a few people together in a group.</p>
        <div class="empty-actions" style="margin:8px 0 0">
          <button type="button" class="btn btn-primary btn-sm" data-empty-action="new-chat">${icon('userPlus')} New conversation</button>
          <button type="button" class="btn btn-ghost btn-sm" data-empty-action="new-group">${icon('users')} New group</button>
        </div>`;
    }
    listEl.innerHTML = '';
    emptyEl.innerHTML = html;
    emptyEl.classList.remove('hidden');
  }

  const activeRow = listEl.querySelector(`.conv-row[data-cid="${CSS.escape(state.activeConvId || '')}"]`);
  if (activeRow) activeRow.setAttribute('aria-current', 'true');
}

async function toggleConversationPref(cid, key, value) {
  try {
    await setConvPref(cid, { [key]: value });
    if (key === 'archived') {
      if (value) {
        toast('Conversation archived', 'info', {
          timeout: 3200,
          actionLabel: 'Undo',
          onAction: () => { setConvPref(cid, { archived: false }).catch(() => toast('Could not unarchive conversation.', 'error')); },
        });
      } else {
        toast('Conversation restored', 'info', { timeout: 1800 });
      }
    } else if (key === 'pinned') {
      toast(value ? 'Conversation pinned' : 'Conversation unpinned', 'success', { timeout: 1600 });
    } else if (key === 'muted') {
      toast(value ? 'Notifications muted for this conversation' : 'Notifications unmuted', 'info', { timeout: 1800 });
    }
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

async function openConversationFromMenu(cid, { info = false } = {}) {
  if (state.view !== 'chats') setView('chats');
  await openConversation(cid);
  if (info && state.activeConvId === cid) openInfoPanel();
}

function openConversationMenu(cid, x, y) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return;
  const pref = state.convPrefs.get(cid) || {};
  const items = [
    {
      label: pref.pinned ? 'Unpin conversation' : 'Pin conversation',
      icon: pref.pinned ? 'pinOff' : 'pin',
      onClick: () => toggleConversationPref(cid, 'pinned', !pref.pinned),
    },
    {
      label: pref.muted ? 'Unmute notifications' : 'Mute notifications',
      icon: pref.muted ? 'volume' : 'volumeX',
      onClick: () => toggleConversationPref(cid, 'muted', !pref.muted),
    },
    {
      label: pref.archived ? 'Unarchive conversation' : 'Archive conversation',
      icon: 'archive',
      onClick: () => toggleConversationPref(cid, 'archived', !pref.archived),
    },
    {
      label: 'Mark as unread',
      icon: 'message',
      onClick: async () => {
        if (state.activeConvId === cid) await closeConversation();
        await markConversationUnread(cid);
      },
    },
    { divider: true },
    {
      label: conv.type === 'group' ? 'Group info' : 'Contact info',
      icon: 'info',
      onClick: () => openConversationFromMenu(cid, { info: true }),
    },
    {
      label: 'Mark as read',
      icon: 'checkCheck',
      onClick: () => markConversationReadNow(cid),
    },
    {
      label: 'Clear messages for me',
      icon: 'trash',
      onClick: () => clearConversationForMe(cid),
    },
    {
      label: 'Delete chat for me',
      icon: 'trash',
      danger: true,
      onClick: () => hideConversationForMe(cid),
    },
  ];
  openContextMenu(items, x, y);
}

// ---------------------------------------------------------------------------
// Workspace sync (header, blocked banner, empty state)
// ---------------------------------------------------------------------------

function syncWorkspaceVisibility() {
  const hasActive = Boolean(state.activeConvId && state.activeConv);
  $('#chat-view')?.classList.toggle('hidden', !hasActive);
  $('#empty-workspace')?.classList.toggle('hidden', hasActive);
  if (!hasActive) {
    document.body.classList.remove('chat-open');
  }
  updateBlockedBanner();
}

function updateBlockedBanner() {
  const banner = $('#blocked-banner');
  const composer = $('#composer');
  const input = $('#message-input');
  const sendBtn = $('#send-btn');
  if (!banner) return;
  const conv = state.activeConv;
  const otherId = conv?.type === 'dm' ? conversationPartner(conv) : null;
  const blocked = Boolean(otherId && state.blocked.has(otherId));
  if (!blocked) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    composer?.classList.remove('disabled');
    if (input && input.disabled) {
      input.disabled = false;
      input.placeholder = 'Write a message…';
    }
    return;
  }
  const name = nameFor(otherId);
  banner.innerHTML = `
    <span style="display:inline-flex;align-items:center;gap:8px;min-width:0">${icon('ban')}<span>You blocked ${escapeHtml(name)}. Unblock them to send messages.</span></span>
    <button type="button" class="btn btn-ghost btn-sm" data-action="unblock-active" data-uid="${escapeAttr(otherId)}">Unblock</button>`;
  banner.classList.remove('hidden');
  composer?.classList.add('disabled');
  if (input) {
    input.disabled = true;
    input.placeholder = 'You blocked this user';
  }
  if (sendBtn) sendBtn.disabled = true;
}

// ---------------------------------------------------------------------------
// People & contacts
// ---------------------------------------------------------------------------

function personCardHtml(profile) {
  const id = profile.uid;
  const name = profile.displayName || 'MeChat254 user';
  const isContact = state.contacts.has(id);
  const isBlocked = state.blocked.has(id);
  const presence = getVisiblePresence(id, profile);
  let presenceHtml = '';
  if (presence) {
    if (presence.online) {
      presenceHtml = '<span class="person-status-tag"><span class="presence-dot online"></span>Online</span>';
    } else if (presence.lastChanged) {
      presenceHtml = `<span class="person-status-tag">${escapeHtml(formatLastSeen(new Date(presence.lastChanged), false))}</span>`;
    }
  }
  const actions = isBlocked
    ? `<button type="button" class="btn btn-primary btn-sm" data-person-action="unblock" data-uid="${escapeAttr(id)}">${icon('check')} Unblock</button>`
    : `<button type="button" class="btn btn-primary btn-sm" data-person-action="message" data-uid="${escapeAttr(id)}">${icon('message')} Message</button>
       <button type="button" class="btn btn-ghost btn-sm" data-person-action="contact" data-uid="${escapeAttr(id)}">${icon(isContact ? 'check' : 'userPlus')} ${isContact ? 'Remove contact' : 'Add contact'}</button>`;
  return `
    <article class="person-card${isBlocked ? ' is-blocked' : ''}" data-uid="${escapeAttr(id)}">
      <div class="person-top">
        <span class="avatar-wrap">
          ${avatarHtml(profile.photoURL, name, 'avatar-lg')}
          ${presence?.online ? '<span class="presence-dot online"></span>' : ''}
        </span>
        <div class="person-info">
          <h3 class="person-name">${escapeHtml(name)}</h3>
          ${profile.username ? `<p class="person-handle">@${escapeHtml(profile.username)}</p>` : ''}
          ${profile.about ? `<p class="person-about">${escapeHtml(profile.about)}</p>` : ''}
          ${presenceHtml}
        </div>
        <div class="person-controls">
          <button type="button" class="icon-btn icon-btn-sm" data-person-menu="${escapeAttr(id)}" aria-label="More options for ${escapeAttr(name)}" title="More options">${icon('more')}</button>
        </div>
      </div>
      <div class="person-actions">${actions}</div>
    </article>`;
}

function renderPeopleResults() {
  const el = $('#people-search-results');
  if (!el) return;
  const results = (state.peopleSearchResults || [])
    .map((p) => state.profiles.get(p.uid) || p)
    .filter((p) => p && p.uid && p.uid !== uid())
    .filter((p) => p.privacy?.discoverable !== false || state.profiles.has(p.uid));
  el.innerHTML = results.map((p) => personCardHtml(p)).join('');
}

function renderContacts() {
  const el = $('#contacts-list');
  const countEl = $('#contacts-count');
  if (!el) return;
  const me = uid();
  const contacts = Array.from(state.contacts.keys()).filter((id) => id && id !== me);
  if (countEl) countEl.textContent = String(contacts.length);
  if (!contacts.length) {
    el.innerHTML = `
      <div class="empty-state small" style="grid-column:1/-1">
        ${icon('users')}
        <h3>No contacts yet</h3>
        <p>Search for people above and choose “Add contact” to keep them here.</p>
      </div>`;
    return;
  }
  const cards = contacts.map((id) => {
    const profile = state.profiles.get(id) || {
      uid: id,
      displayName: 'MeChat254 user',
      username: '',
      photoURL: '',
      about: '',
      _missing: true,
    };
    return personCardHtml(profile);
  });
  el.innerHTML = cards.join('');
}

function openPersonMenu(id, x, y) {
  const profile = state.profiles.get(id);
  if (!profile) return;
  const name = profile.displayName || 'MeChat254 user';
  const isBlocked = state.blocked.has(id);
  const isContact = state.contacts.has(id);
  const items = [
    { label: `Message ${name.split(' ')[0]}`, icon: 'message', onClick: () => openDmFromPerson(id) },
    {
      label: isContact ? 'Remove from contacts' : 'Add to contacts',
      icon: isContact ? 'check' : 'userPlus',
      onClick: async () => { await toggleContact(id); renderContacts(); renderPeopleResults(); },
    },
    { divider: true },
  ];
  if (profile.username) {
    items.push({
      label: `Copy @${profile.username}`,
      icon: 'copy',
      onClick: async () => {
        const ok = await copyText(`@${profile.username}`);
        toast(ok ? 'Username copied' : 'Could not copy username', ok ? 'success' : 'error', { timeout: 1600 });
      },
    });
  }
  items.push({
    label: 'Report user',
    icon: 'flag',
    onClick: () => openReportModal({ targetType: 'user', targetId: id, label: name }),
  });
  items.push(isBlocked
    ? {
        label: 'Unblock user',
        icon: 'check',
        onClick: async () => { await unblockUser(id); renderContacts(); renderPeopleResults(); },
      }
    : {
        label: 'Block user',
        icon: 'ban',
        danger: true,
        onClick: async () => {
          const done = await blockUser(id, name);
          if (done) { renderContacts(); renderPeopleResults(); }
        },
      });
  openContextMenu(items, x, y);
}

async function openDmFromPerson(id) {
  if (state.blocked.has(id)) {
    toast('Unblock this user before starting a conversation.', 'info');
    return;
  }
  if (state.view !== 'chats') setView('chats');
  await startDmWithUser(id);
}

async function runPeopleSearch(rawQuery) {
  const seq = ++peopleSearchSeq;
  const spinner = $('#people-search-spinner');
  const statusEl = $('#people-search-status');
  const query = String(rawQuery || '').trim();
  if (query.replace(/^@/, '').length < 2) {
    state.peopleSearchResults = [];
    state.peopleSearchQuery = '';
    spinner?.classList.add('hidden');
    if (statusEl) statusEl.textContent = query ? 'Type at least 2 characters to search.' : '';
    renderPeopleResults();
    return;
  }
  spinner?.classList.remove('hidden');
  if (statusEl) statusEl.textContent = 'Searching…';
  try {
    const results = await searchUsers(query);
    if (seq !== peopleSearchSeq) return;
    state.peopleSearchResults = results;
    state.peopleSearchQuery = query;
    watchPresence(results.map((r) => r.uid));
    renderPeopleResults();
    if (statusEl) {
      statusEl.textContent = results.length
        ? `${results.length} ${results.length === 1 ? 'person' : 'people'} found for “${query}”.`
        : `No people found for “${query}”. Check the spelling or try a username.`;
    }
  } catch (err) {
    if (seq !== peopleSearchSeq) return;
    console.warn('People search failed', err);
    state.peopleSearchResults = [];
    renderPeopleResults();
    if (statusEl) {
      statusEl.textContent = err?.code === 'permission-denied'
        ? 'You do not have permission to search people.'
        : 'People search is unavailable right now. Check your connection and try again.';
    }
  } finally {
    if (seq === peopleSearchSeq) spinner?.classList.add('hidden');
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function setView(view, { silent = false } = {}) {
  if (!['chats', 'people', 'settings'].includes(view)) view = 'chats';
  const changed = state.view !== view;
  state.view = view;
  ['chats', 'people', 'settings'].forEach((name) => {
    $(`#view-${name}`)?.classList.toggle('hidden', name !== view);
  });
  $$('.rail-btn[data-view], .bottom-nav-btn[data-view]').forEach((btn) => {
    const on = btn.dataset.view === view;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  if (view !== 'chats') {
    closeInfoPanel();
    closeContextMenu();
  }
  if (view === 'people') {
    renderContacts();
    renderPeopleResults();
  } else if (view === 'settings') {
    syncSettingsFromProfile(changed);
    renderNotificationSettings();
    updateInstallButton();
  }
  if (!silent && changed) closeContextMenu();
}

// ---------------------------------------------------------------------------
// Profile: rail, settings form, privacy, onboarding
// ---------------------------------------------------------------------------

function updateRailProfile() {
  const btn = $('#rail-profile-btn');
  const profile = state.profile;
  if (!btn) return;
  const name = profile?.displayName || state.authUser?.displayName || 'Your profile';
  btn.innerHTML = avatarHtml(profile?.photoURL || '', name);
  btn.title = `${name} — settings`;
  btn.setAttribute('aria-label', `Open settings for ${name}`);
}

function defaultPrivacy() {
  return { showOnline: true, showLastSeen: true, discoverable: true, phoneDiscoverable: true };
}

function currentPrivacy() {
  return { ...defaultPrivacy(), ...(state.profile?.privacy || {}) };
}

function setUsernameStatus(message, tone = '') {
  const el = $('#username-status');
  if (!el) return;
  el.textContent = message;
  el.className = `field-hint${tone ? ` ${tone}` : ''}`;
}

function syncSettingsFromProfile(force = false) {
  const profile = state.profile;
  if (!profile) return;
  const name = profile.displayName || 'MeChat254 user';

  const avatarEl = $('#settings-avatar');
  if (avatarEl) avatarEl.innerHTML = avatarHtml(profile.photoURL || '', name);

  const form = $('#profile-form');
  const formFocused = Boolean(form && form.contains(document.activeElement));
  if (force || !formFocused) {
    const nameEl = $('#settings-display-name');
    const userEl = $('#settings-username');
    const aboutEl = $('#settings-about');
    if (nameEl && (force || document.activeElement !== nameEl)) nameEl.value = profile.displayName || '';
    if (userEl && (force || document.activeElement !== userEl)) userEl.value = profile.username || '';
    if (aboutEl && (force || document.activeElement !== aboutEl)) aboutEl.value = profile.about || '';
    if (force) {
      const uname = profile.username || '';
      if (uname) setUsernameStatus(`Your profile link handle is @${uname}.`, '');
    }
  }

  const privacy = currentPrivacy();
  const onlineEl = $('#privacy-show-online');
  const lastSeenEl = $('#privacy-show-last-seen');
  const discoverEl = $('#privacy-discoverable');
  const phoneDiscoverEl = $('#privacy-phone-discoverable');
  if (onlineEl) onlineEl.checked = privacy.showOnline !== false;
  if (lastSeenEl) lastSeenEl.checked = privacy.showLastSeen !== false;
  if (discoverEl) discoverEl.checked = privacy.discoverable !== false;
  if (phoneDiscoverEl) phoneDiscoverEl.checked = privacy.phoneDiscoverable !== false;

  const summary = $('#account-summary');
  if (summary) {
    const email = state.authUser?.email || '';
    summary.textContent = `Signed in as ${name}${profile.username ? ` (@${profile.username})` : ''}${email ? ` · ${email}` : ''}.`;
  }
}

const scheduleUsernameCheck = debounce(async (raw) => {
  if (!state.profile || sessionUid !== uid()) return;
  const check = validateUsername(raw);
  if (!check.ok) {
    setUsernameStatus(check.message, 'bad');
    return;
  }
  const current = state.profile.usernameLower || state.profile.username || '';
  if (check.value === current) {
    setUsernameStatus('This is your current username.', '');
    return;
  }
  setUsernameStatus('Checking availability…', '');
  const result = await checkUsernameAvailability(check.value);
  if (sessionUid !== uid()) return;
  if (!result.ok) {
    setUsernameStatus(result.message || 'That username is not available.', 'bad');
    return;
  }
  const stillCurrent = (state.profile?.usernameLower || state.profile?.username || '') === check.value;
  setUsernameStatus(stillCurrent ? 'This is your current username.' : 'Username is available.', stillCurrent ? '' : 'ok');
}, 350);

async function handleProfileSubmit(e) {
  e.preventDefault();
  if (!state.profile) {
    toast('Sign in to update your profile.', 'error');
    return;
  }
  const nameEl = $('#settings-display-name');
  const userEl = $('#settings-username');
  const aboutEl = $('#settings-about');
  const errEl = $('#settings-profile-error');
  const btn = $('#save-profile-btn');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  const nameCheck = validateDisplayName(nameEl?.value || '');
  if (!nameCheck.ok) {
    if (errEl) { errEl.textContent = nameCheck.message; errEl.classList.remove('hidden'); }
    nameEl?.focus();
    return;
  }
  const userCheck = validateUsername(userEl?.value || '');
  if (!userCheck.ok) {
    if (errEl) { errEl.textContent = userCheck.message; errEl.classList.remove('hidden'); }
    setUsernameStatus(userCheck.message, 'bad');
    userEl?.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    await saveProfileFields({
      displayName: nameCheck.value,
      username: userCheck.value,
      about: aboutEl?.value || '',
    });
    updateRailProfile();
    syncSettingsFromProfile(true);
    setUsernameStatus('Profile saved.', 'ok');
    toast('Profile saved', 'success', { timeout: 2000 });
  } catch (err) {
    console.warn('Profile save failed', err);
    const message = friendlyError(err);
    if (errEl) { errEl.textContent = message; errEl.classList.remove('hidden'); }
    if (err?.code === 'username-taken') setUsernameStatus('That username is already taken.', 'bad');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save profile'; }
  }
}

async function updatePrivacy(patch) {
  if (!state.profile || !uid()) return;
  const previous = currentPrivacy();
  const next = { ...previous, ...patch };
  const { doc, updateDoc, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'users', uid()), {
      privacy: next,
      updatedAt: serverTimestamp(),
    });
    state.profile = { ...state.profile, privacy: next };
    renderConversationList();
    refreshInfoPanel();
    toast('Privacy settings updated', 'success', { timeout: 1600 });
  } catch (err) {
    console.warn('Privacy update failed', err);
    toast(friendlyError(err), 'error');
    syncSettingsFromProfile(true);
  }
}

function maybeShowOnboarding() {
  const me = uid();
  if (!me || !state.profile || state.profile.onboarded) return;
  if (onboardingOpen || onboardingShownFor === me) return;
  onboardingOpen = true;
  onboardingShownFor = me;
  const suggestedName = state.profile.displayName || state.authUser?.displayName || '';
  const suggestedUsername = state.profile.username || generateUsername(suggestedName);
  const modal = openModal({
    title: 'Welcome to MeChat254',
    content: `
      <div class="onboarding-hero">
        ${LOGO_SVG}
        <h3>Set up your profile</h3>
        <p>This is how other people will see you. You can change it any time in Settings.</p>
      </div>
      <form id="onboarding-form" class="form-grid" novalidate>
        <div class="field field-full">
          <label for="onboard-name">Display name</label>
          <input type="text" id="onboard-name" maxlength="60" autocomplete="name" value="${escapeAttr(suggestedName)}" required>
        </div>
        <div class="field field-full">
          <label for="onboard-username">Username</label>
          <div class="input-prefix">
            <span>@</span>
            <input type="text" id="onboard-username" maxlength="24" autocomplete="off" autocapitalize="none" spellcheck="false" value="${escapeAttr(suggestedUsername)}" required>
          </div>
          <p class="field-hint" id="onboard-username-hint">3–24 characters: lowercase letters, numbers and underscores.</p>
        </div>
        <div class="field field-full">
          <label for="onboard-about">About (optional)</label>
          <textarea id="onboard-about" rows="2" maxlength="160" placeholder="A short note about you">${escapeHtml(state.profile.about || '')}</textarea>
        </div>
        <p id="onboard-error" class="form-error hidden field-full" role="alert"></p>
        <div class="modal-actions field-full">
          <button type="submit" class="btn btn-primary">Save and start chatting</button>
        </div>
      </form>`,
    onClose: () => {
      // If dismissed without saving, do not nag again during this session.
      onboardingOpen = false;
    },
  });
  const form = modal.body.querySelector('#onboarding-form');
  const hint = modal.body.querySelector('#onboard-username-hint');
  const usernameInput = modal.body.querySelector('#onboard-username');
  const errorEl = modal.body.querySelector('#onboard-error');
  const submitBtn = form.querySelector('button[type="submit"]');

  usernameInput.addEventListener('input', () => {
    const check = validateUsername(usernameInput.value);
    if (!check.ok) {
      hint.textContent = check.message;
      hint.className = 'field-hint bad';
    } else {
      hint.textContent = '3–24 characters: lowercase letters, numbers and underscores.';
      hint.className = 'field-hint';
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (submitBtn.disabled) return;
    errorEl.classList.add('hidden');
    const nameVal = form.querySelector('#onboard-name').value;
    const nameCheck = validateDisplayName(nameVal);
    if (!nameCheck.ok) {
      errorEl.textContent = nameCheck.message;
      errorEl.classList.remove('hidden');
      form.querySelector('#onboard-name').focus();
      return;
    }
    const userCheck = validateUsername(usernameInput.value);
    if (!userCheck.ok) {
      errorEl.textContent = userCheck.message;
      errorEl.classList.remove('hidden');
      usernameInput.focus();
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving…';
    try {
      await saveProfileFields({
        displayName: nameCheck.value,
        username: userCheck.value,
        about: form.querySelector('#onboard-about').value,
      });
      onboardingOpen = false;
      modal.close();
      updateRailProfile();
      syncSettingsFromProfile(true);
      onProfileChanged();
      toast(`Welcome to MeChat254, ${nameCheck.value.split(' ')[0]}!`, 'success', { timeout: 3200 });
    } catch (err) {
      console.warn('Onboarding save failed', err);
      errorEl.textContent = friendlyError(err);
      errorEl.classList.remove('hidden');
      if (err?.code === 'username-taken') {
        hint.textContent = 'That username is already taken. Try another one.';
        hint.className = 'field-hint bad';
        usernameInput.focus();
      }
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save and start chatting';
    }
  });
}

// ---------------------------------------------------------------------------
// Install prompt & sign out
// ---------------------------------------------------------------------------

function updateInstallButton() {
  const btn = $('#install-app-btn');
  if (btn) btn.classList.toggle('hidden', !installPrompt);
}

async function handleInstallClick() {
  if (!installPrompt) return;
  const promptEvent = installPrompt;
  installPrompt = null;
  updateInstallButton();
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice?.outcome !== 'accepted') {
      toast('Install cancelled. You can install from your browser menu any time.', 'info', { timeout: 2200 });
    }
  } catch (err) {
    console.warn('Install prompt failed', err);
  }
}

async function handleSignOut() {
  if (!fb) return;
  const ok = await confirmDialog({
    title: 'Sign out?',
    message: 'You will need to sign in again to open your chats. Notifications for this device will be turned off.',
    confirmText: 'Sign out',
    danger: true,
  });
  if (!ok) return;
  const btn = $('#sign-out-btn');
  if (btn) btn.disabled = true;
  try {
    await fb.authMod.signOut(fb.auth);
  } catch (err) {
    console.warn('Sign out failed', err);
    toast(friendlyError(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// People picker helpers & conversation modals
// ---------------------------------------------------------------------------

function pickerRowHtml(profile, selected) {
  const id = profile.uid;
  const name = profile.displayName || 'MeChat254 user';
  return `
    <button type="button" class="picker-row${selected ? ' selected' : ''}" role="option" aria-selected="${selected ? 'true' : 'false'}" data-pick-uid="${escapeAttr(id)}">
      ${avatarHtml(profile.photoURL || '', name)}
      <span class="picker-row-info">
        <span class="picker-row-name">${escapeHtml(name)}</span>
        <span class="picker-row-handle">${profile.username ? `@${escapeHtml(profile.username)}` : 'MeChat254 user'}</span>
      </span>
      <span class="picker-check" aria-hidden="true">${icon('check')}</span>
    </button>`;
}

function contactsAsProfiles() {
  return Array.from(state.contacts.keys())
    .map((id) => state.profiles.get(id))
    .filter(Boolean);
}

function createPeoplePicker({ resultsEl, chipsEl, exclude = new Set(), selected = new Set(), selectedProfiles = new Map() }) {
  let seq = 0;
  let lastQuery = '';
  let lastResults = [];

  const profileOf = (id) => selectedProfiles.get(id) || state.profiles.get(id) || {
    uid: id, displayName: 'MeChat254 user', photoURL: '', username: '',
  };

  function renderChips() {
    if (!chipsEl) return;
    chipsEl.innerHTML = Array.from(selected).map((id) => {
      const p = profileOf(id);
      const name = p.displayName || 'MeChat254 user';
      return `<span class="chip"><span>${escapeHtml(name)}</span><button type="button" data-chip-remove="${escapeAttr(id)}" aria-label="Remove ${escapeAttr(name)}">${icon('x')}</button></span>`;
    }).join('');
  }

  function renderRows(profiles) {
    if (!resultsEl) return;
    if (!profiles.length) {
      resultsEl.innerHTML = lastQuery
        ? `<p class="picker-empty">No people found for “${escapeHtml(lastQuery)}”. Try a different name or username.</p>`
        : '<p class="picker-empty">Search by name or @username to find people.</p>';
      return;
    }
    resultsEl.innerHTML = profiles.map((p) => pickerRowHtml(p, selected.has(p.uid))).join('');
  }

  function toggle(id, profile) {
    if (!id || exclude.has(id)) return;
    if (selected.has(id)) {
      selected.delete(id);
    } else {
      selected.add(id);
      const p = profile || state.profiles.get(id);
      if (p) selectedProfiles.set(id, p);
    }
    renderChips();
    if (lastResults.length) renderRows(lastResults);
  }

  async function search(raw) {
    lastQuery = String(raw || '').trim();
    const mySeq = ++seq;
    const q = lastQuery.replace(/^@/, '');
    if (q.length < 2) {
      lastResults = contactsAsProfiles().filter((p) => !exclude.has(p.uid));
      if (lastResults.length) renderRows(lastResults);
      else if (resultsEl) {
        resultsEl.innerHTML = `<p class="picker-empty">${lastQuery ? 'Type at least 2 characters to search.' : 'No contacts yet — search by name or @username to find people.'}</p>`;
      }
      return;
    }
    if (resultsEl) resultsEl.innerHTML = '<p class="picker-empty">Searching…</p>';
    try {
      const results = await searchUsers(lastQuery);
      if (mySeq !== seq) return;
      lastResults = results.filter((p) => !exclude.has(p.uid));
      renderRows(lastResults);
    } catch (err) {
      if (mySeq !== seq) return;
      console.warn('Picker search failed', err);
      lastResults = [];
      if (resultsEl) resultsEl.innerHTML = '<p class="picker-empty">People search is unavailable right now.</p>';
    }
  }

  resultsEl?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-pick-uid]');
    if (!row) return;
    const id = row.dataset.pickUid;
    const profile = state.profiles.get(id) || lastResults.find((p) => p.uid === id) || selectedProfiles.get(id);
    toggle(id, profile);
  });
  chipsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chip-remove]');
    if (btn) toggle(btn.dataset.chipRemove);
  });

  renderChips();
  return { search, selected, selectedProfiles };
}

function openNewChatModal() {
  if (!state.authUser) return;
  let seq = 0;
  const modal = openModal({
    title: 'New conversation',
    className: 'modal-sm',
    content: `
      <div class="field">
        <label class="sr-only" for="new-chat-search">Search people</label>
        <input type="search" id="new-chat-search" placeholder="Search by name or @username" autocomplete="off" aria-describedby="new-chat-status">
      </div>
      <p id="new-chat-status" class="field-hint" aria-live="polite" style="margin:8px 0 0"></p>
      <div id="new-chat-results" class="picker-list" role="listbox" aria-label="People"></div>`,
  });
  const input = modal.body.querySelector('#new-chat-search');
  const status = modal.body.querySelector('#new-chat-status');
  const resultsEl = modal.body.querySelector('#new-chat-results');

  const render = (profiles) => {
    resultsEl.innerHTML = profiles.length
      ? profiles.map((p) => pickerRowHtml(p, false)).join('')
      : '<p class="picker-empty">No people found. Try a different name or username.</p>';
  };

  const doSearch = async (raw) => {
    const query = String(raw || '').trim();
    const mySeq = ++seq;
    if (query.replace(/^@/, '').length < 2) {
      const contacts = contactsAsProfiles();
      status.textContent = contacts.length
        ? 'Your contacts — or search for someone new.'
        : 'Search by name or @username to find someone.';
      if (contacts.length) render(contacts);
      else resultsEl.innerHTML = '<p class="picker-empty">No contacts yet.</p>';
      return;
    }
    status.textContent = 'Searching…';
    try {
      const results = await searchUsers(query);
      if (mySeq !== seq) return;
      render(results);
      status.textContent = results.length
        ? `${results.length} ${results.length === 1 ? 'person' : 'people'} found. Select someone to start chatting.`
        : `No people found for “${query}”.`;
    } catch (err) {
      if (mySeq !== seq) return;
      console.warn('New chat search failed', err);
      render([]);
      status.textContent = 'People search is unavailable right now.';
    }
  };
  const debouncedSearch = debounce(doSearch, 260);
  input.addEventListener('input', () => {
    if (input.value.trim().replace(/^@/, '').length < 2) doSearch(input.value);
    else debouncedSearch(input.value);
  });
  resultsEl.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-pick-uid]');
    if (!row) return;
    const id = row.dataset.pickUid;
    modal.close();
    await openDmFromPerson(id);
  });
  doSearch('');
}

function openNewGroupModal() {
  if (!state.authUser) return;
  const selected = new Set();
  const selectedProfiles = new Map();
  const modal = openModal({
    title: 'New group',
    content: `
      <form id="new-group-form" novalidate>
        <div class="form-grid">
          <div class="field field-full">
            <label for="new-group-name">Group name</label>
            <input type="text" id="new-group-name" maxlength="80" placeholder="e.g. Weekend plans" required>
          </div>
          <div class="field field-full">
            <label for="new-group-description">Description (optional)</label>
            <textarea id="new-group-description" rows="2" maxlength="240" placeholder="What is this group about?"></textarea>
          </div>
        </div>
        <div class="field" style="margin-top:14px">
          <label for="new-group-search">Members</label>
          <input type="search" id="new-group-search" placeholder="Search by name or @username" autocomplete="off">
          <div class="picker-chips" id="new-group-chips" aria-live="polite"></div>
          <div class="picker-list" id="new-group-results" role="listbox" aria-multiselectable="true" aria-label="Choose members"></div>
        </div>
        <p id="new-group-error" class="form-error hidden" role="alert"></p>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-role="cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Create group</button>
        </div>
      </form>`,
  });
  const form = modal.body.querySelector('#new-group-form');
  const searchEl = form.querySelector('#new-group-search');
  const errorEl = form.querySelector('#new-group-error');
  const submitBtn = form.querySelector('button[type="submit"]');
  const picker = createPeoplePicker({
    resultsEl: form.querySelector('#new-group-results'),
    chipsEl: form.querySelector('#new-group-chips'),
    selected,
    selectedProfiles,
  });
  const runPickerSearch = (raw) => {
    if (raw.trim().replace(/^@/, '').length < 2) picker.search(raw);
    else debouncedPickerSearch(raw);
  };
  const debouncedPickerSearch = debounce((raw) => picker.search(raw), 260);
  searchEl.addEventListener('input', () => runPickerSearch(searchEl.value));
  form.querySelector('[data-role="cancel"]').addEventListener('click', () => modal.close());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.classList.add('hidden');
    const name = form.querySelector('#new-group-name').value.trim();
    const description = form.querySelector('#new-group-description').value;
    if (!name) {
      errorEl.textContent = 'Give your group a name.';
      errorEl.classList.remove('hidden');
      form.querySelector('#new-group-name').focus();
      return;
    }
    if (!selected.size) {
      errorEl.textContent = 'Add at least one other member to create a group.';
      errorEl.classList.remove('hidden');
      searchEl.focus();
      return;
    }
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating…';
    const cid = await createGroup({ name, description, memberUids: Array.from(selected) });
    submitBtn.disabled = false;
    submitBtn.textContent = 'Create group';
    if (cid) modal.close();
  });
  picker.search('');
}

function openAddMembersModal(cid) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv || conv.type !== 'group') return;
  if (!(conv.adminIds || []).includes(uid())) {
    toast('Only group admins can add members.', 'info');
    return;
  }
  const exclude = new Set(conv.memberIds || []);
  const selected = new Set();
  const selectedProfiles = new Map();
  const modal = openModal({
    title: `Add members to ${conv.name || 'group'}`,
    content: `
      <form id="add-members-form" novalidate>
        <p class="modal-message" style="margin-bottom:14px">New members can open the group and see its message history.</p>
        <div class="field">
          <label class="sr-only" for="add-members-search">Search people</label>
          <input type="search" id="add-members-search" placeholder="Search by name or @username" autocomplete="off">
          <div class="picker-chips" id="add-members-chips" aria-live="polite"></div>
          <div class="picker-list" id="add-members-results" role="listbox" aria-multiselectable="true" aria-label="Choose people"></div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-ghost" data-role="cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Add members</button>
        </div>
      </form>`,
  });
  const form = modal.body.querySelector('#add-members-form');
  const searchEl = form.querySelector('#add-members-search');
  const submitBtn = form.querySelector('button[type="submit"]');
  const picker = createPeoplePicker({
    resultsEl: form.querySelector('#add-members-results'),
    chipsEl: form.querySelector('#add-members-chips'),
    exclude,
    selected,
    selectedProfiles,
  });
  const debouncedPickerSearch = debounce((raw) => picker.search(raw), 260);
  searchEl.addEventListener('input', () => {
    const raw = searchEl.value;
    if (raw.trim().replace(/^@/, '').length < 2) picker.search(raw);
    else debouncedPickerSearch(raw);
  });
  form.querySelector('[data-role="cancel"]').addEventListener('click', () => modal.close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!selected.size) {
      toast('Choose at least one person to add.', 'info', { timeout: 2200 });
      searchEl.focus();
      return;
    }
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Adding…';
    await addGroupMembers(cid, Array.from(selected));
    modal.close();
    setTimeout(() => refreshInfoPanel(true), 350);
  });
  picker.search('');
}

function openReportFromMenu(detail) {
  const message = detail?.message;
  const conversationId = detail?.conversationId;
  if (!message?.id || !conversationId) return;
  openReportModal({
    targetType: 'message',
    targetId: `${conversationId}/${message.id}`.slice(0, 200),
    label: `a message from ${nameFor(message.senderId)}`,
  });
}

// ---------------------------------------------------------------------------
// Static UI bindings
// ---------------------------------------------------------------------------

function bindStaticUi() {
  if (uiBound) return;
  uiBound = true;

  // Primary navigation (rail + bottom nav + logo)
  document.addEventListener('click', (e) => {
    const navBtn = e.target.closest('[data-view]');
    if (navBtn) {
      setView(navBtn.dataset.view);
      return;
    }
    if (e.target.closest('#rail-logo')) {
      e.preventDefault();
      setView('chats');
    }
  });

  // Theme
  $('#rail-theme-toggle')?.addEventListener('click', () => {
    const resolved = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = resolved === 'light' ? 'dark' : 'light';
    setThemeChoice(next);
    toast(`Switched to ${next} theme`, 'info', { timeout: 1400 });
  });
  $$('.segment[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => setThemeChoice(btn.dataset.themeChoice));
  });

  // Auth & settings
  $('#rail-profile-btn')?.addEventListener('click', () => setView('settings'));
  $('#google-sign-in-btn')?.addEventListener('click', handleSignIn);
  $('#sign-out-btn')?.addEventListener('click', handleSignOut);
  $('#change-photo-btn')?.addEventListener('click', () => $('#avatar-input')?.click());
  $('#avatar-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) handleAvatarFile(file);
  });
  $('#profile-form')?.addEventListener('submit', handleProfileSubmit);
  $('#settings-username')?.addEventListener('input', (e) => scheduleUsernameCheck(e.target.value));
  $('#privacy-show-online')?.addEventListener('change', (e) => updatePrivacy({ showOnline: e.target.checked }));
  $('#privacy-show-last-seen')?.addEventListener('change', (e) => updatePrivacy({ showLastSeen: e.target.checked }));
  $('#privacy-discoverable')?.addEventListener('change', (e) => updatePrivacy({ discoverable: e.target.checked }));
  $('#privacy-phone-discoverable')?.addEventListener('change', (e) => updatePrivacy({ phoneDiscoverable: e.target.checked }));
  $('#save-phone-btn')?.addEventListener('click', () => saveMyPhone($('#settings-phone')?.value || ''));
  $('#remove-phone-btn')?.addEventListener('click', () => removeMyPhone());
  $('#settings-phone')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveMyPhone($('#settings-phone')?.value || '');
    }
  });
  $('#sync-contacts-btn')?.addEventListener('click', () => openSyncContactsModal());
  $('#notify-enable-btn')?.addEventListener('click', () => {
    enableNotifications().catch((err) => {
      console.warn('enableNotifications failed', err);
      state.notifBusy = false;
      renderNotificationSettings();
    });
  });
  $('#notify-disable-btn')?.addEventListener('click', () => {
    disableNotifications().catch((err) => {
      console.warn('disableNotifications failed', err);
      state.notifBusy = false;
      renderNotificationSettings();
    });
  });
  $('#install-app-btn')?.addEventListener('click', handleInstallClick);

  // Network and install lifecycle
  window.addEventListener('online', updateNetworkBanner);
  window.addEventListener('offline', updateNetworkBanner);
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    updateInstallButton();
  });
  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    updateInstallButton();
    toast('MeChat254 was installed on this device.', 'success', { timeout: 2600 });
  });

  // Chat header & composer extras
  $('#chat-back-btn')?.addEventListener('click', () => { closeConversation(); });
  $('#chat-header-profile')?.addEventListener('click', () => { if (state.activeConvId) openInfoPanel(); });
  $('#chat-info-btn')?.addEventListener('click', () => { if (state.activeConvId) openInfoPanel(); });
  $('#chat-menu-btn')?.addEventListener('click', (e) => {
    if (!state.activeConvId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    openConversationMenu(state.activeConvId, rect.right - 220, rect.bottom + 6);
  });
  $('#blocked-banner')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action="unblock-active"]');
    if (!btn) return;
    btn.disabled = true;
    const done = await unblockUser(btn.dataset.uid);
    if (!done) btn.disabled = false;
  });

  // Start-new actions
  $('#new-chat-btn')?.addEventListener('click', openNewChatModal);
  $('#new-group-btn')?.addEventListener('click', openNewGroupModal);
  $('#empty-new-chat')?.addEventListener('click', openNewChatModal);
  $('#empty-new-group')?.addEventListener('click', openNewGroupModal);
  $('#empty-find-people')?.addEventListener('click', () => {
    setView('people');
    requestAnimationFrame(() => $('#people-search-input')?.focus());
  });
  $('#chats-empty')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-empty-action]');
    if (!btn) return;
    if (btn.dataset.emptyAction === 'new-chat') openNewChatModal();
    else openNewGroupModal();
  });

  // Conversation list
  const listEl = $('#conversation-list');
  listEl?.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-conv-open]');
    if (openBtn) {
      openConversation(openBtn.dataset.convOpen);
      return;
    }
    const menuBtn = e.target.closest('[data-conv-menu]');
    if (menuBtn) {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      openConversationMenu(menuBtn.dataset.convMenu, rect.left, rect.bottom + 4);
    }
  });
  listEl?.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.conv-row[data-cid]');
    if (!row) return;
    e.preventDefault();
    openConversationMenu(row.dataset.cid, e.clientX, e.clientY);
  });

  const convSearchInput = $('#conversation-search');
  const convSearchClear = $('#conversation-search-clear');
  convSearchInput?.addEventListener('input', () => {
    convSearch = convSearchInput.value;
    convSearchClear?.classList.toggle('hidden', !convSearch);
    renderConversationList();
  });
  convSearchClear?.addEventListener('click', () => {
    convSearch = '';
    if (convSearchInput) {
      convSearchInput.value = '';
      convSearchInput.focus();
    }
    convSearchClear.classList.add('hidden');
    renderConversationList();
  });
  $('#chat-filters')?.addEventListener('click', (e) => {
    const tab = e.target.closest('.filter-tab');
    if (!tab) return;
    state.chatFilter = tab.dataset.filter || 'all';
    $$('.filter-tab', $('#chat-filters')).forEach((t) => {
      const on = t === tab;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderConversationList();
  });

  // People & contacts
  const peopleInput = $('#people-search-input');
  const debouncedPeopleSearch = debounce((value) => runPeopleSearch(value), 300);
  peopleInput?.addEventListener('input', () => {
    const value = peopleInput.value;
    if (value.trim().replace(/^@/, '').length < 2) runPeopleSearch(value);
    else debouncedPeopleSearch(value);
  });

  $('#view-people')?.addEventListener('click', async (e) => {
    const menuBtn = e.target.closest('[data-person-menu]');
    if (menuBtn) {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      openPersonMenu(menuBtn.dataset.personMenu, rect.right - 220, rect.bottom + 4);
      return;
    }
    const actionBtn = e.target.closest('[data-person-action]');
    if (!actionBtn) return;
    const id = actionBtn.dataset.uid;
    const action = actionBtn.dataset.personAction;
    if (!id) return;
    if (action === 'message') {
      await openDmFromPerson(id);
    } else if (action === 'contact') {
      actionBtn.disabled = true;
      await toggleContact(id);
      renderContacts();
      renderPeopleResults();
    } else if (action === 'unblock') {
      actionBtn.disabled = true;
      const done = await unblockUser(id);
      if (!done) actionBtn.disabled = false;
      renderContacts();
      renderPeopleResults();
    }
  });

  // Cross-module custom events
  document.addEventListener('mechat:profiles-updated', () => {
    if (!state.authUser) return;
    renderConversationList();
    if (state.activeConvId) onProfilesUpdated();
    refreshInfoPanel();
    if (state.view === 'people') {
      renderContacts();
      renderPeopleResults();
    }
  });
  document.addEventListener('mechat:presence', () => {
    if (!state.authUser) return;
    renderConversationList();
    if (state.activeConvId) renderActiveHeader();
    refreshInfoPanel();
    if (state.view === 'people') {
      renderContacts();
      renderPeopleResults();
    }
  });
  document.addEventListener('mechat:active-conversation', () => {
    syncWorkspaceVisibility();
    renderActiveHeader();
    updateBlockedBanner();
    renderConversationList();
    refreshInfoPanel(true);
  });
  document.addEventListener('mechat:closed-conversation', () => {
    syncWorkspaceVisibility();
    updateBlockedBanner();
    renderConversationList();
    closeContextMenu();
  });
  document.addEventListener('mechat:report-message', (e) => openReportFromMenu(e.detail));
  document.addEventListener('mechat:request-add-members', (e) => {
    if (e.detail?.cid) openAddMembersModal(e.detail.cid);
  });

  // Service worker messages (notification clicks / data updates)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type !== 'MECHAT_OPEN_CONVERSATION' || !data.conversationId) return;
      const cid = String(data.conversationId);
      if (state.authUser && sessionUid === state.authUser.uid) {
        setView('chats');
        openConversation(cid);
      } else {
        pendingConversationId = cid;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Service worker & boot
// ---------------------------------------------------------------------------

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
  } catch (err) {
    console.warn('Service worker registration failed:', err?.message || err);
  }
}

async function boot() {
  hydrateIcons();
  initTheme();
  bindStaticUi();
  updateNetworkBanner();
  registerServiceWorker();

  try {
    fb = await getFb();
    state.fb = fb;
  } catch (err) {
    console.error('Firebase init failed', err);
    showBootError('MeChat254 could not start because Firebase failed to load. Check your connection and try again.');
    return;
  }

  try {
    await fb.authMod.getRedirectResult(fb.auth);
  } catch (err) {
    const code = err?.code || '';
    if (code && code !== 'auth/no-auth-event') showAuthError(friendlyError(err));
  }

  fb.authMod.onAuthStateChanged(fb.auth, (user) => {
    onAuthChanged(user).catch((err) => {
      console.error('Auth/session handling failed', err);
      toast('Could not finish loading your session. Please refresh the page.', 'error', { timeout: 6000 });
    });
  });

  // Safety net: if auth restoration hangs (e.g. blocked network), offer a retry.
  setTimeout(() => {
    const bootEl = $('#boot-screen');
    if (bootEl && !bootEl.classList.contains('hidden')) {
      showBootError('Still loading… Check your connection, then retry.');
    }
  }, 15000);
}

boot();
