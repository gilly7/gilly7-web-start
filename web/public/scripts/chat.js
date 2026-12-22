// MeChat254 — conversation view, messages, composer, media actions

import { state, persistHiddenMessages } from './state.js';
import {
  $, $$, escapeHtml, escapeAttr, icon, avatarHtml, linkify, domainOf,
  toDate, toMillis, formatTime, formatFullDate, formatDayLabel, dayKey,
  formatDuration, formatBytes, formatListTime, formatLastSeen, toast, openModal, closeModal,
  confirmDialog, openContextMenu, closeContextMenu, REACTION_EMOJIS,
  autoGrow, sanitizeFilename, copyText, isMobileView,
} from './utils.js';
import {
  watchPresence, watchTyping, signalTyping, stopTyping, clearTypingWatch,
  getVisiblePresence,
} from './presence.js';
import {
  compressImage, uploadToStorage, chatMediaPath, validateImageFile,
  validateDocFile, validateChatMediaBlob, VoiceRecorder, documentContentType,
} from './media.js';

const fns = () => state.fb.firestoreMod;
const db = () => state.fb.db;
const uid = () => state.authUser?.uid;

let bound = false;
let messagesUnsub = null;
let recordingTimer = null;
let recorder = null;
let uploadBusy = false;
let lastTypingAt = 0;
let searchTimer = null;
let messagesInitialized = false;
let highlightTimeout = null;

// Single global voice-note player
const player = {
  audio: null,
  mid: null,
  raf: null,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function currentConv() {
  return state.activeConv;
}

export function conversationPartner(conv) {
  if (!conv || conv.type !== 'dm') return null;
  return (conv.memberIds || []).find((id) => id !== uid()) || null;
}

export function conversationTitle(conv) {
  if (!conv) return '';
  if (conv.type === 'group') return conv.name || 'Group';
  const otherId = conversationPartner(conv);
  return state.profiles.get(otherId)?.displayName || 'MeChat254 user';
}

export function conversationPhoto(conv) {
  if (!conv) return '';
  if (conv.type === 'group') return conv.photoURL || '';
  const otherId = conversationPartner(conv);
  return state.profiles.get(otherId)?.photoURL || '';
}

function profileOf(userId) {
  if (userId === uid()) {
    return state.profile || { displayName: state.authUser?.displayName || 'You', photoURL: state.authUser?.photoURL || '', username: '' };
  }
  return state.profiles.get(userId) || null;
}

function displayNameOf(userId) {
  return profileOf(userId)?.displayName || 'MeChat254 user';
}

function replyToPayload(reply) {
  if (!reply) return null;
  return {
    id: reply.id || '',
    senderName: (reply.senderName || '').slice(0, 60),
    text: (reply.text || '').slice(0, 140),
    type: reply.type || 'text',
  };
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function friendlyError(err) {
  const code = err?.code || '';
  if (code.includes('permission-denied')) return 'You do not have permission to do that.';
  if (code.includes('unauthenticated')) return 'Your session expired. Please sign in again.';
  if (code.includes('unavailable')) return 'You appear to be offline. Check your connection and try again.';
  if (code.includes('storage/unauthorized')) return 'Storage rejected the upload (check type and size).';
  if (code.includes('storage/quota-exceeded')) return 'Storage quota exceeded.';
  if (code.includes('storage/canceled')) return 'Upload cancelled.';
  if (code.includes('failed-precondition')) return 'This needs a Firestore index that has not been deployed yet.';
  return err?.message || 'Something went wrong. Please try again.';
}

function scrollToBottom(smooth = false) {
  const scroller = $('#messages-scroll');
  if (!scroller) return;
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

const SNAPSHOT_DATA = { serverTimestamps: 'estimate' };

function readMessageDoc(docSnap) {
  const prev = state.messageMap.get(docSnap.id);
  const data = docSnap.data(SNAPSHOT_DATA) || {};
  return {
    id: docSnap.id,
    ...data,
    _pending: Boolean(docSnap.metadata?.hasPendingWrites),
    _clientAt: prev?._clientAt || Date.now(),
  };
}

function messageSortTime(msg) {
  return toMillis(msg?.createdAt) || Number(msg?._clientAt) || 0;
}

function isNearBottom() {
  const scroller = $('#messages-scroll');
  if (!scroller) return true;
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
}

// ---------------------------------------------------------------------------
// Opening / closing conversations
// ---------------------------------------------------------------------------

export async function openConversation(cid) {
  if (!cid || !state.authUser) return;
  if (state.activeConvId === cid) {
    document.body.classList.add('chat-open');
    return;
  }
  await cleanupConversation();

  const { doc, getDoc } = fns();
  let conv = state.conversations.find((c) => c.id === cid) || null;
  if (!conv) {
    try {
      const snap = await getDoc(doc(db(), 'conversations', cid));
      if (!snap.exists()) throw new Error('Conversation not found');
      conv = { id: snap.id, ...snap.data() };
    } catch (err) {
      toast('Conversation not found or access denied.', 'error');
      return;
    }
  }
  if (!conv.memberIds?.includes(uid())) {
    toast('You are not a member of this conversation.', 'error');
    return;
  }

  state.activeConvId = cid;
  state.activeConv = conv;
  state.pendingReply = null;
  state.editingMessageId = null;
  state.chatSearch = '';
  state.messageMap = new Map();
  state.orderedMessageIds = [];
  state.oldMessageDocs = new Map();
  state.oldestLoadedDoc = null;
  state.hasMoreMessages = true;
  state.loadingOlder = false;
  state.typingUsers = [];
  messagesInitialized = false;

  document.body.classList.add('chat-open');
  try {
    const url = new URL(location.href);
    url.searchParams.set('c', cid);
    history.replaceState(null, '', url);
  } catch { /* ignore */ }

  const searchInput = $('#chat-search-input');
  if (searchInput) searchInput.value = '';
  $('#chat-search-bar')?.classList.add('hidden');

  // Reset composer
  const input = $('#message-input');
  if (input) {
    input.value = '';
    autoGrow(input);
  }
  renderComposerBanners();
  renderUploadIdle();
  renderMessagesLoading();

  document.dispatchEvent(new CustomEvent('mechat:active-conversation', { detail: { conv } }));
  watchPresence(conv.memberIds || []);
  watchTyping(cid, (active) => {
    state.typingUsers = active;
    renderTypingIndicator();
    renderActiveHeader();
  });

  renderActiveHeader();
  renderPinnedBanner();
  subscribeMessages(cid);
  markConversationRead(cid);
  updateSendButton();
  if (isMobileView()) input?.focus({ preventScroll: true });
}

async function cleanupConversation() {
  if (messagesUnsub) {
    try { messagesUnsub(); } catch { /* ignore */ }
    messagesUnsub = null;
  }
  clearTypingWatch();
  stopTyping();
  pauseAudio(true);
  cancelRecording();
  hideUploadBar();
  uploadBusy = false;
  if (highlightTimeout) {
    clearTimeout(highlightTimeout);
    highlightTimeout = null;
  }
  if (state.activeConvId) {
    state.activeConvId = null;
    state.activeConv = null;
  }
}

export async function closeConversation() {
  await cleanupConversation();
  state.pendingReply = null;
  state.editingMessageId = null;
  state.chatSearch = '';
  state.typingUsers = [];
  state.messageMap = new Map();
  state.orderedMessageIds = [];
  document.body.classList.remove('chat-open');
  try {
    const url = new URL(location.href);
    url.searchParams.delete('c');
    history.replaceState(null, '', url);
  } catch { /* ignore */ }
  document.dispatchEvent(new CustomEvent('mechat:closed-conversation'));
}

/** Called by app.js whenever the conversations listener receives an update. */
export function onActiveConversationUpdate(conv) {
  if (!conv || conv.id !== state.activeConvId) return;
  state.activeConv = conv;
  renderActiveHeader();
  renderPinnedBanner();
  markConversationRead(conv.id);
}

/** Called by app.js after profiles were fetched for active members. */
export function onProfilesUpdated() {
  if (!state.activeConvId) return;
  renderActiveHeader();
  const stick = isNearBottom();
  renderMessages({ preserveScroll: !stick, stickToBottom: stick });
  renderTypingIndicator();
}

export function initChat() {
  if (bound) return;
  bound = true;

  const form = $('#composer');
  const input = $('#message-input');
  const attachBtn = $('#attach-btn');
  const attachMenu = $('#attach-menu');
  const fileImage = $('#file-image');
  const fileDoc = $('#file-doc');

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitComposer();
  });

  // Keep the caret in the composer so tapping Send does not blur the field
  // and collapse the mobile keyboard while the write is in flight.
  $('#send-btn')?.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });

  input?.addEventListener('input', () => {
    autoGrow(input);
    updateSendButton();
    if (state.editingMessageId) return;
    const now = Date.now();
    if (input.value.trim()) {
      if (now - lastTypingAt > 900) {
        lastTypingAt = now;
        signalTyping();
      }
    } else {
      stopTyping();
    }
  });

  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      if (!coarse) {
        e.preventDefault();
        submitComposer();
      }
    }
    if (e.key === 'Escape' && state.editingMessageId) {
      cancelEdit();
    }
  });

  input?.addEventListener('blur', () => {
    // Typing indicator expires on its own; no need to write on blur.
  });

  attachBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    attachMenu?.classList.toggle('hidden');
  });
  document.addEventListener('mousedown', (e) => {
    if (!attachMenu || attachMenu.classList.contains('hidden')) return;
    if (attachMenu.contains(e.target) || attachBtn?.contains(e.target)) return;
    attachMenu.classList.add('hidden');
  });

  attachMenu?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-attach]');
    if (!btn) return;
    attachMenu.classList.add('hidden');
    const kind = btn.dataset.attach;
    if (kind === 'photo') {
      fileImage.value = '';
      fileImage.click();
    } else if (kind === 'doc') {
      fileDoc.value = '';
      fileDoc.click();
    } else if (kind === 'voice') {
      startRecording();
    }
  });

  fileImage?.addEventListener('change', () => {
    const file = fileImage.files?.[0];
    if (file) sendImageFile(file);
    fileImage.value = '';
  });

  fileDoc?.addEventListener('change', () => {
    const file = fileDoc.files?.[0];
    if (file) sendDocumentFile(file);
    fileDoc.value = '';
  });

  $('#reply-preview')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="cancel-reply"]')) cancelReply();
  });
  $('#edit-preview')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="cancel-edit"]')) cancelEdit();
  });
  $('#upload-progress')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="dismiss-upload"]')) hideUploadBar();
  });
  $('#recording-bar')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="stop-recording"]')) finishRecording(true);
    if (e.target.closest('[data-action="cancel-recording"]')) cancelRecording();
  });

  $('#load-older')?.addEventListener('click', loadOlderMessages);

  $('#pinned-banner')?.addEventListener('click', (e) => {
    const unpin = e.target.closest('[data-action="unpin-banner"]');
    if (unpin) {
      unpinMessage(unpin.dataset.mid);
      return;
    }
    const jump = e.target.closest('[data-action="jump-pinned"]');
    if (jump) scrollToMessage(jump.dataset.mid);
  });

  $('#messages-list')?.addEventListener('click', onMessageListClick);
  $('#messages-list')?.addEventListener('click', onAudioSeekClick);

  $('#chat-search-toggle')?.addEventListener('click', toggleChatSearch);
  $('#chat-search-input')?.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const value = e.target.value;
    searchTimer = setTimeout(() => {
      state.chatSearch = value.trim().toLowerCase();
      renderMessages({ preserveScroll: true });
    }, 140);
  });
  $('#chat-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideChatSearch();
  });
  $('#chat-search-clear')?.addEventListener('click', hideChatSearch);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      attachMenu?.classList.add('hidden');
      closeContextMenu();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.activeConvId) markConversationRead(state.activeConvId);
  });
}

function updateSendButton() {
  const input = $('#message-input');
  const btn = $('#send-btn');
  if (!input || !btn) return;
  btn.disabled = !input.value.trim();
  btn.classList.toggle('editing', Boolean(state.editingMessageId));
}

function submitComposer() {
  const input = $('#message-input');
  if (!input) return;
  if (state.editingMessageId) {
    saveEdit();
  } else {
    sendTextMessage();
  }
}

// ---------------------------------------------------------------------------
// Header / presence / typing
// ---------------------------------------------------------------------------

export function renderActiveHeader() {
  const conv = currentConv();
  if (!conv) return;
  const titleEl = $('#chat-title');
  const subEl = $('#chat-subtitle');
  const avatarEl = $('#chat-avatar');
  const title = conversationTitle(conv);
  if (titleEl) titleEl.textContent = title;
  if (avatarEl) avatarEl.innerHTML = avatarHtml(conversationPhoto(conv), title, 'avatar-md');

  const typing = state.typingUsers || [];
  if (typing.length) {
    const names = typing.slice(0, 2).map((t) => displayNameOf(t.uid)).join(', ');
    const label = typing.length === 1 ? `${names} is typing` : `${names}${typing.length > 2 ? ` +${typing.length - 2}` : ''} are typing`;
    if (subEl) subEl.innerHTML = `<span class="typing-text">${escapeHtml(label)}<span class="typing-dots"><i></i><i></i><i></i></span></span>`;
  } else if (conv.type === 'group') {
    const admins = new Set(conv.adminIds || []);
    const members = conv.memberIds || [];
    const onlineCount = members.filter((id) => id !== uid() && state.presence.get(id)?.state === 'online').length;
    if (subEl) {
      subEl.textContent = `${members.length} member${members.length === 1 ? '' : 's'}${onlineCount ? ` · ${onlineCount} online` : ''}${admins.size ? '' : ''}`;
    }
  } else {
    const otherId = conversationPartner(conv);
    const profile = profileOf(otherId);
    const visible = getVisiblePresence(otherId, profile);
    if (!visible) {
      if (subEl) subEl.textContent = '';
    } else if (visible.online) {
      if (subEl) subEl.innerHTML = '<span class="online-label"><span class="presence-dot online"></span>Online</span>';
    } else {
      if (subEl) subEl.textContent = visible.lastChanged ? formatLastSeen(new Date(visible.lastChanged), false) : 'Offline';
    }
  }
  document.title = `${title} · MeChat254`;
}

function renderTypingIndicator() {
  const node = $('#typing-indicator');
  if (!node) return;
  const typing = state.typingUsers || [];
  if (!typing.length) {
    node.classList.add('hidden');
    node.innerHTML = '';
    return;
  }
  const names = typing.slice(0, 2).map((t) => displayNameOf(t.uid)).join(', ');
  const text = typing.length === 1 ? `${names} is typing` : `${names}${typing.length > 2 ? ` +${typing.length - 2}` : ''} are typing`;
  node.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(text)}</span>`;
  node.classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Messages subscription & pagination
// ---------------------------------------------------------------------------

function renderMessagesLoading() {
  const list = $('#messages-list');
  if (list) {
    list.innerHTML = `
      <div class="messages-loading" role="status" aria-live="polite">
        <div class="skeleton-line w-45"></div>
        <div class="skeleton-line w-60"></div>
        <div class="skeleton-line w-35 end"></div>
        <span class="sr-only">Loading messages…</span>
      </div>`;
  }
  const loadMore = $('#load-more-wrap');
  if (loadMore) loadMore.classList.add('hidden');
}

function subscribeMessages(cid) {
  if (messagesUnsub) {
    try { messagesUnsub(); } catch { /* ignore */ }
    messagesUnsub = null;
  }
  const { collection, query, orderBy, limit, onSnapshot } = fns();
  const q = query(collection(db(), 'conversations', cid, 'messages'), orderBy('createdAt', 'desc'), limit(50));
  messagesUnsub = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snap) => {
      if (state.activeConvId !== cid) return;
      const initial = !messagesInitialized;
      // An empty cache snapshot arrives before the server result. Keep the
      // loading skeleton instead of flashing "No messages yet".
      if (initial && snap.metadata.fromCache && snap.empty) return;
      const wasNearBottom = isNearBottom();
      let hasNewOwn = false;

      snap.docChanges({ includeMetadataChanges: true }).forEach((change) => {
        const id = change.doc.id;
        if (change.type === 'removed') {
          state.messageMap.delete(id);
          state.oldMessageDocs.delete(id);
          return;
        }
        const msg = readMessageDoc(change.doc);
        state.messageMap.set(id, msg);
        state.oldMessageDocs.set(id, change.doc);
        if (change.type === 'added' && msg.senderId === uid()) hasNewOwn = true;
      });

      // Metadata-only updates still need estimated timestamps on existing docs.
      snap.docs.forEach((docSnap) => {
        if (!state.messageMap.has(docSnap.id)) return;
        state.messageMap.set(docSnap.id, readMessageDoc(docSnap));
        state.oldMessageDocs.set(docSnap.id, docSnap);
      });

      messagesInitialized = true;
      recomputeOrder();
      if (initial) {
        state.oldestLoadedDoc = snap.docs[snap.docs.length - 1] || null;
        state.hasMoreMessages = snap.docs.length >= 50;
      }
      const stick = initial || hasNewOwn || wasNearBottom;
      renderMessages({ preserveScroll: !stick, stickToBottom: stick });
      if (document.visibilityState === 'visible') markConversationRead(cid);
    },
    (err) => {
      console.error('messages listener error', err);
      if (state.activeConvId !== cid) return;
      const list = $('#messages-list');
      if (list) {
        list.innerHTML = `
          <div class="empty-state small">
            ${icon('alert')}
            <h3>Could not load messages</h3>
            <p>${escapeHtml(friendlyError(err))}</p>
          </div>`;
      }
    }
  );
}

function recomputeOrder() {
  const list = Array.from(state.messageMap.values());
  list.sort((a, b) => {
    const delta = messageSortTime(a) - messageSortTime(b);
    if (delta !== 0) return delta;
    return String(a.id).localeCompare(String(b.id));
  });
  state.orderedMessageIds = list.map((m) => m.id);
}

export async function loadOlderMessages() {
  const cid = state.activeConvId;
  if (!cid || state.loadingOlder || !state.hasMoreMessages || !state.oldestLoadedDoc) return;
  state.loadingOlder = true;
  updateLoadOlderButton();
  const { collection, query, orderBy, limit, startAfter, getDocs } = fns();
  try {
    const q = query(
      collection(db(), 'conversations', cid, 'messages'),
      orderBy('createdAt', 'desc'),
      startAfter(state.oldestLoadedDoc),
      limit(50)
    );
    const res = await getDocs(q);
    if (state.activeConvId !== cid) return;
    const scroller = $('#messages-scroll');
    const prevHeight = scroller?.scrollHeight || 0;
    const prevTop = scroller?.scrollTop || 0;

    res.docs.forEach((d) => {
      if (!state.messageMap.has(d.id)) {
        state.messageMap.set(d.id, { id: d.id, ...d.data() });
      }
      state.oldMessageDocs.set(d.id, d);
    });
    if (res.docs.length) state.oldestLoadedDoc = res.docs[res.docs.length - 1];
    state.hasMoreMessages = res.docs.length >= 50;
    recomputeOrder();
    renderMessages({ preserveScroll: true });
    if (scroller) scroller.scrollTop = prevTop + (scroller.scrollHeight - prevHeight);
  } catch (err) {
    toast(friendlyError(err), 'error');
  } finally {
    state.loadingOlder = false;
    updateLoadOlderButton();
  }
}

function updateLoadOlderButton() {
  const wrap = $('#load-more-wrap');
  const btn = $('#load-older');
  if (!wrap || !btn) return;
  const show = state.hasMoreMessages && state.orderedMessageIds.length > 0 && !state.chatSearch;
  wrap.classList.toggle('hidden', !show);
  btn.disabled = state.loadingOlder;
  btn.textContent = state.loadingOlder ? 'Loading…' : 'Load older messages';
}

// ---------------------------------------------------------------------------
// Rendering messages
// ---------------------------------------------------------------------------

function messageStatus(msg) {
  const conv = currentConv();
  if (!conv) return null;
  const created = toMillis(msg.createdAt);
  if (msg._pending || !created) return { icon: 'clock', label: 'Sending', cls: 'pending' };
  const others = (conv.memberIds || []).filter((id) => id !== uid());
  if (!others.length) return { icon: 'check', label: 'Sent', cls: '' };
  const readAll = others.every((id) => toMillis(conv.lastRead?.[id]) >= created);
  if (readAll) return { icon: 'checkCheck', label: 'Read', cls: 'read' };
  const delivered = others.some((id) => toMillis(conv.lastDelivered?.[id]) >= created);
  if (delivered) return { icon: 'checkCheck', label: 'Delivered', cls: '' };
  return { icon: 'check', label: 'Sent', cls: '' };
}

function replySnippetFor(msg) {
  if (!msg) return '';
  if (msg.deletedForEveryone) return 'This message was deleted';
  if (msg.text) return truncate(msg.text, 120);
  if (msg.type === 'image') return 'Photo';
  if (msg.type === 'audio') return 'Voice note';
  if (msg.type === 'video') return 'Video';
  if (msg.type === 'file') return msg.fileName || 'Document';
  return 'Message';
}

function renderReplyQuote(msg) {
  const reply = msg.replyTo;
  if (!reply) return '';
  return `
    <button type="button" class="msg-reply-quote" data-action="jump" data-target="${escapeAttr(reply.id || '')}">
      <span class="reply-bar"></span>
      <span class="reply-body">
        <span class="reply-name">${escapeHtml(reply.senderName || 'Message')}</span>
        <span class="reply-text">${escapeHtml(reply.text || '')}</span>
      </span>
    </button>`;
}

function renderLinkPreview(text) {
  const match = String(text || '').match(/https?:\/\/[^\s<]+/);
  if (!match) return '';
  const url = match[0].replace(/[.,;:!?)\]]+$/, '');
  let href = url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  } catch {
    return '';
  }
  const domain = domainOf(href);
  return `
    <a class="link-preview" href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer nofollow">
      <span class="link-preview-icon">${icon('globe')}</span>
      <span class="link-preview-body">
        <span class="link-preview-domain">${escapeHtml(domain)}</span>
        <span class="link-preview-url">${escapeHtml(truncate(url.replace(/^https?:\/\//, ''), 64))}</span>
      </span>
    </a>`;
}

function renderReactions(msg) {
  const reactions = msg.reactions || {};
  const entries = Object.entries(reactions).filter(([, users]) => Array.isArray(users) && users.length > 0);
  if (!entries.length) return '';
  const mine = uid();
  return `<div class="reactions">${entries.map(([emoji, users]) => `
    <button type="button" class="reaction-chip ${users.includes(mine) ? 'mine' : ''}" data-action="react" data-emoji="${escapeAttr(emoji)}" aria-label="React ${escapeAttr(emoji)} (${users.length})" title="${users.map((id) => escapeHtml(displayNameOf(id))).join(', ')}">
      <span class="reaction-emoji">${escapeHtml(emoji)}</span><span class="reaction-count">${users.length}</span>
    </button>`).join('')}</div>`;
}

function renderMessageContent(msg, conv, own) {
  if (msg.deletedForEveryone) {
    return `<div class="msg-deleted">${icon('ban')}<span>This message was deleted</span></div>`;
  }
  const parts = [];
  if (msg.type === 'image' && msg.mediaUrl) {
    parts.push(`
      <button type="button" class="msg-media-btn" data-action="view-image" data-src="${escapeAttr(msg.mediaUrl)}" data-name="${escapeAttr(msg.fileName || 'Shared image')}" aria-label="Open image">
        <img class="msg-image" src="${escapeAttr(msg.mediaUrl)}" alt="${escapeAttr(msg.fileName || 'Shared image')}" loading="lazy" decoding="async">
      </button>`);
  } else if (msg.type === 'video' && msg.mediaUrl) {
    parts.push(`<video class="msg-video" src="${escapeAttr(msg.mediaUrl)}" controls preload="metadata" playsinline></video>`);
  } else if (msg.type === 'audio' && msg.mediaUrl) {
    parts.push(`
      <div class="voice-note" data-mid="${escapeAttr(msg.id)}" data-src="${escapeAttr(msg.mediaUrl)}" data-duration="${Number(msg.durationMs) || 0}">
        <button type="button" class="voice-play" data-action="audio-toggle" aria-label="Play voice note">${icon('play')}</button>
        <div class="voice-body">
          <button type="button" class="voice-track" data-action="audio-seek" aria-label="Seek voice note"><span class="voice-fill"></span></button>
          <div class="voice-meta"><span class="voice-time">0:00</span><span class="voice-dur">${escapeHtml(formatDuration(msg.durationMs || 0))}</span></div>
        </div>
      </div>`);
  } else if ((msg.type === 'file' || msg.type === 'video') && msg.mediaUrl) {
    parts.push(`
      <a class="file-card" href="${escapeAttr(msg.mediaUrl)}" target="_blank" rel="noopener noreferrer" download="${escapeAttr(msg.fileName || 'file')}">
        <span class="file-icon">${icon('file')}</span>
        <span class="file-info">
          <span class="file-name">${escapeHtml(msg.fileName || 'Attachment')}</span>
          <span class="file-size">${escapeHtml(formatBytes(msg.fileSize || 0))}</span>
        </span>
        <span class="file-dl">${icon('download')}</span>
      </a>`);
  }
  if (msg.text) {
    parts.push(`<div class="msg-text">${linkify(msg.text)}</div>`);
    parts.push(renderLinkPreview(msg.text));
  }
  return parts.join('');
}

function renderMessageRow(msg, conv) {
  const own = msg.senderId === uid();
  const senderProfile = profileOf(msg.senderId);
  const senderName = senderProfile?.displayName || (own ? state.profile?.displayName : null) || 'MeChat254 user';
  const senderPhoto = senderProfile?.photoURL || '';
  const replyHtml = renderReplyQuote(msg);
  const contentHtml = renderMessageContent(msg, conv, own);
  const reactionsHtml = msg.deletedForEveryone ? '' : renderReactions(msg);
  const status = own && !msg.deletedForEveryone ? messageStatus(msg) : null;
  const pinned = Boolean(conv.pinned?.[msg.id]);
  const edited = msg.editedAt && !msg.deletedForEveryone ? `<span class="msg-edited">edited</span>` : '';
  const created = toDate(msg.createdAt);
  const meta = `
    <div class="msg-meta">
      ${edited}
      ${pinned ? `<span class="msg-pin-indicator" title="Pinned">${icon('pin')}</span>` : ''}
      <span class="msg-time" title="${escapeAttr(created ? formatFullDate(created) : '')}">${created ? formatTime(created) : 'Sending…'}</span>
      ${status ? `<span class="msg-status ${status.cls}" aria-label="${escapeAttr(status.label)}" title="${escapeAttr(status.label)}">${icon(status.icon)}</span>` : ''}
    </div>`;

  return `
    <div class="msg-row ${own ? 'own' : 'other'} ${msg.deletedForEveryone ? 'is-deleted' : ''}" data-mid="${escapeAttr(msg.id)}" data-sender="${escapeAttr(msg.senderId)}">
      ${!own ? avatarHtml(senderPhoto, senderName, 'avatar-sm') : ''}
      <div class="msg-cluster">
        ${!own && conv.type === 'group' ? `<div class="msg-sender-name">${escapeHtml(senderName)}</div>` : ''}
        <div class="msg-bubble">
          ${replyHtml}
          ${contentHtml}
          ${reactionsHtml}
        </div>
        ${meta}
        <div class="msg-tools">
          <button type="button" class="msg-tool icon-btn" data-action="react-more" aria-label="React to message" title="React">${icon('smile')}</button>
          <button type="button" class="msg-tool icon-btn" data-action="msg-menu" aria-label="Message actions" title="More">${icon('more')}</button>
        </div>
      </div>
    </div>`;
}

function visibleMessages(conv) {
  const query = state.chatSearch;
  const clearedAt = toMillis(state.convPrefs.get(conv.id)?.clearedAt || 0);
  const visible = [];
  let hiddenByClear = false;
  for (const id of state.orderedMessageIds) {
    if (state.hiddenForMe.has(id)) continue;
    const msg = state.messageMap.get(id);
    if (!msg) continue;
    const createdAt = messageSortTime(msg);
    if (clearedAt && createdAt && createdAt <= clearedAt) {
      hiddenByClear = true;
      continue;
    }
    if (query) {
      const haystack = [
        msg.text || '',
        msg.fileName || '',
        msg.type || '',
        profileOf(msg.senderId)?.displayName || '',
      ].join(' ').toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    visible.push(msg);
  }
  return { visible, hiddenByClear };
}

function refreshMessageRow(row, msg, conv) {
  const wrap = document.createElement('div');
  wrap.innerHTML = renderMessageRow(msg, conv);
  const next = wrap.firstElementChild;
  if (!next) return;
  const oldBubble = row.querySelector('.msg-bubble')?.innerHTML || '';
  const newBubble = next.querySelector('.msg-bubble')?.innerHTML || '';
  if (oldBubble !== newBubble || row.className !== next.className) {
    row.replaceWith(next);
    return;
  }
  const oldMeta = row.querySelector('.msg-meta');
  const newMeta = next.querySelector('.msg-meta');
  if (oldMeta && newMeta && oldMeta.innerHTML !== newMeta.innerHTML) oldMeta.replaceWith(newMeta);
}

function appendMessageRows(list, visible, conv, startIndex) {
  let lastDay = null;
  if (startIndex > 0) {
    const prev = visible[startIndex - 1];
    lastDay = dayKey(toDate(prev.createdAt) || new Date(messageSortTime(prev) || Date.now()));
  }
  for (let i = startIndex; i < visible.length; i += 1) {
    const msg = visible[i];
    const created = toDate(msg.createdAt) || new Date(messageSortTime(msg) || Date.now());
    const key = dayKey(created);
    if (key !== lastDay) {
      lastDay = key;
      list.insertAdjacentHTML('beforeend', `<div class="day-separator"><span>${escapeHtml(formatDayLabel(created))}</span></div>`);
    }
    list.insertAdjacentHTML('beforeend', renderMessageRow(msg, conv));
  }
}

function patchMessageList(list, visible, conv) {
  if (state.chatSearch) return false;
  const rows = [...list.querySelectorAll('.msg-row')];
  if (!rows.length) return false;
  const currentIds = rows.map((node) => node.dataset.mid);
  const nextIds = visible.map((msg) => msg.id);
  if (nextIds.length < currentIds.length) return false;
  if (!currentIds.every((id, index) => id === nextIds[index])) return false;
  rows.forEach((row, index) => refreshMessageRow(row, visible[index], conv));
  if (nextIds.length > currentIds.length) appendMessageRows(list, visible, conv, currentIds.length);
  return true;
}

function paintMessages(list, visible, conv, hiddenByClear) {
  if (!visible.length) {
    if (state.chatSearch) {
      list.innerHTML = `
        <div class="empty-state small">
          ${icon('search')}
          <h3>No messages found</h3>
          <p>No messages in the loaded history match “${escapeHtml(state.chatSearch)}”.</p>
        </div>`;
    } else if (state.orderedMessageIds.length === 0 || hiddenByClear) {
      const title = conversationTitle(conv);
      list.innerHTML = `
        <div class="empty-state small chat-empty">
          ${avatarHtml(conversationPhoto(conv), title, 'avatar-xl')}
          <h3>${escapeHtml(title)}</h3>
          <p>${conv.type === 'group' ? 'This is the start of the group. Say hello or share something useful.' : 'No messages yet. Start the conversation below.'}</p>
        </div>`;
    } else {
      list.innerHTML = `<div class="empty-state small"><p>All messages in this view were deleted for you.</p></div>`;
    }
    return;
  }
  if (patchMessageList(list, visible, conv)) return;
  let html = '';
  let lastDay = null;
  for (const msg of visible) {
    const created = toDate(msg.createdAt) || new Date(messageSortTime(msg) || Date.now());
    const key = dayKey(created);
    if (key !== lastDay) {
      lastDay = key;
      html += `<div class="day-separator"><span>${escapeHtml(formatDayLabel(created))}</span></div>`;
    }
    html += renderMessageRow(msg, conv);
  }
  list.innerHTML = html;
}

export function renderMessages({ preserveScroll = false, stickToBottom = false } = {}) {
  const list = $('#messages-list');
  const conv = currentConv();
  if (!list) return;
  if (!conv) {
    list.innerHTML = '';
    return;
  }
  const scroller = $('#messages-scroll');
  const prevHeight = scroller?.scrollHeight || 0;
  const prevTop = scroller?.scrollTop || 0;
  const wasNearBottom = isNearBottom();
  const { visible, hiddenByClear } = visibleMessages(conv);
  paintMessages(list, visible, conv, hiddenByClear);

  updateLoadOlderButton();
  if (stickToBottom || (!preserveScroll && wasNearBottom)) {
    scrollToBottom(false);
  } else if (preserveScroll && scroller) {
    scroller.scrollTop = prevTop + (scroller.scrollHeight - prevHeight);
  }
  syncAudioUi();
}

export function refreshMessages(options) {
  renderMessages(options);
}

function scrollToMessage(mid) {
  if (!mid) return;
  const node = $(`.msg-row[data-mid="${CSS.escape(mid)}"]`);
  if (!node) {
    toast('That message is not in the loaded history.', 'info');
    return;
  }
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  node.classList.add('flash');
  clearTimeout(highlightTimeout);
  highlightTimeout = setTimeout(() => node.classList.remove('flash'), 1300);
}

// ---------------------------------------------------------------------------
// Read / delivery receipts
// ---------------------------------------------------------------------------

export async function markConversationRead(cid) {
  const conv = state.activeConv;
  if (!conv || conv.id !== cid || !state.authUser) return;
  const me = uid();
  const last = conv.lastMessage;
  const lastAt = toMillis(last?.at);
  const unreadCount = Math.max(0, Number(conv.unread?.[me]) || 0);
  const readAt = toMillis(conv.lastRead?.[me]);
  const deliveredAt = toMillis(conv.lastDelivered?.[me]);
  const fromOther = Boolean(last && last.senderId && last.senderId !== me && lastAt);
  const updates = {};
  if (fromOther) {
    if (deliveredAt < lastAt) updates[`lastDelivered.${me}`] = fns().serverTimestamp();
    if (document.visibilityState === 'visible' && readAt < lastAt) {
      updates[`lastRead.${me}`] = fns().serverTimestamp();
    }
  }
  // Always clear the unread counter when the conversation is visible — this
  // also covers "Mark as unread" (where lastRead is already past the message).
  if (document.visibilityState === 'visible' && unreadCount !== 0) {
    updates[`unread.${me}`] = 0;
  }
  if (!Object.keys(updates).length) return;
  try {
    await fns().updateDoc(fns().doc(db(), 'conversations', cid), updates);
  } catch {
    // Non-fatal: receipts will retry on the next snapshot/visibility change.
  }
}

// ---------------------------------------------------------------------------
// Composer banners (reply / edit)
// ---------------------------------------------------------------------------

export function renderComposerBanners() {
  const reply = $('#reply-preview');
  if (reply) {
    if (state.pendingReply) {
      const name = state.pendingReply.senderName || 'Message';
      const text = state.pendingReply.text || 'Attachment';
      reply.innerHTML = `
        <span class="banner-icon">${icon('reply')}</span>
        <span class="banner-body"><span class="banner-label">Replying to ${escapeHtml(name)}</span><span class="banner-text">${escapeHtml(text)}</span></span>
        <button type="button" class="icon-btn" data-action="cancel-reply" aria-label="Cancel reply">${icon('x')}</button>`;
      reply.classList.remove('hidden');
    } else {
      reply.classList.add('hidden');
      reply.innerHTML = '';
    }
  }
  const edit = $('#edit-preview');
  if (edit) {
    if (state.editingMessageId) {
      const msg = state.messageMap.get(state.editingMessageId);
      edit.innerHTML = `
        <span class="banner-icon">${icon('edit')}</span>
        <span class="banner-body"><span class="banner-label">Editing message</span><span class="banner-text">${escapeHtml(truncate(msg?.text || '', 120))}</span></span>
        <button type="button" class="icon-btn" data-action="cancel-edit" aria-label="Cancel editing">${icon('x')}</button>`;
      edit.classList.remove('hidden');
    } else {
      edit.classList.add('hidden');
      edit.innerHTML = '';
    }
  }
  updateSendButton();
}

function setReply(msg) {
  if (!msg) return;
  if (msg.deletedForEveryone) {
    toast('You cannot reply to a deleted message.', 'info');
    return;
  }
  state.pendingReply = {
    id: msg.id,
    senderName: displayNameOf(msg.senderId),
    text: replySnippetFor(msg),
    type: msg.type || 'text',
  };
  if (state.editingMessageId) cancelEdit(true);
  renderComposerBanners();
  $('#message-input')?.focus();
}

function cancelReply() {
  state.pendingReply = null;
  renderComposerBanners();
}

function beginEdit(msg) {
  if (!msg || msg.senderId !== uid() || msg.deletedForEveryone || msg.type !== 'text' || !msg.text) {
    toast('Only your own text messages can be edited.', 'info');
    return;
  }
  state.editingMessageId = msg.id;
  state.pendingReply = null;
  const input = $('#message-input');
  if (input) {
    input.value = msg.text;
    autoGrow(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  renderComposerBanners();
}

function cancelEdit(silent = false) {
  state.editingMessageId = null;
  const input = $('#message-input');
  if (input && !silent) {
    input.value = '';
    autoGrow(input);
  }
  renderComposerBanners();
}

async function saveEdit() {
  const input = $('#message-input');
  const mid = state.editingMessageId;
  const cid = state.activeConvId;
  const text = input?.value.trim() || '';
  if (!mid || !cid || !text) return;
  if (text.length > 4000) {
    toast('Message is too long (max 4000 characters).', 'error');
    return;
  }
  const { doc, updateDoc, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid, 'messages', mid), {
      text,
      editedAt: serverTimestamp(),
    });
    const conv = currentConv();
    if (conv?.lastMessage?.id === mid) {
      await updateDoc(doc(db(), 'conversations', cid), {
        lastMessage: { ...conv.lastMessage, text: truncate(text, 140) },
      }).catch(() => {});
    }
    cancelEdit();
    toast('Message updated', 'success', { timeout: 1800 });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

// ---------------------------------------------------------------------------
// Sending messages
// ---------------------------------------------------------------------------

function buildLastMessagePreview(payload, messageId) {
  let preview = '';
  if (payload.type === 'text') preview = truncate(payload.text || '', 140);
  else if (payload.type === 'image') preview = payload.text ? truncate(payload.text, 140) : 'Photo';
  else if (payload.type === 'audio') preview = 'Voice note';
  else if (payload.type === 'video') preview = payload.text ? truncate(payload.text, 140) : 'Video';
  else preview = payload.text ? truncate(payload.text, 140) : (payload.fileName || 'Document');
  return {
    id: messageId,
    text: preview,
    senderId: uid(),
    senderName: state.profile?.displayName || state.authUser?.displayName || 'MeChat254 user',
    type: payload.type,
    at: fns().serverTimestamp(),
  };
}

function conversationForSend(cid) {
  if (state.activeConv?.id === cid) return state.activeConv;
  return state.conversations.find((conv) => conv.id === cid) || null;
}

async function resolveConversationForSend(cid) {
  const local = conversationForSend(cid);
  if (local?.memberIds?.length) return local;
  const { doc, getDoc } = fns();
  const snap = await getDoc(doc(db(), 'conversations', cid));
  if (!snap.exists()) throw new Error('Conversation no longer exists');
  return { id: cid, ...snap.data() };
}

export async function dispatchMessageTo(cid, payload) {
  const { doc, collection, writeBatch, serverTimestamp, increment } = fns();
  const me = uid();
  const conv = await resolveConversationForSend(cid);
  if (!conv.memberIds?.includes(me)) throw new Error('You are not a member of this conversation');

  const convRef = doc(db(), 'conversations', cid);
  const msgRef = doc(collection(db(), 'conversations', cid, 'messages'));

  const message = {
    senderId: me,
    type: payload.type,
    createdAt: serverTimestamp(),
    reactions: {},
  };
  if (payload.text) message.text = String(payload.text).slice(0, 4000);
  if (payload.mediaUrl) message.mediaUrl = payload.mediaUrl;
  if (payload.storagePath) message.storagePath = payload.storagePath;
  if (payload.fileName) message.fileName = String(payload.fileName).slice(0, 160);
  if (payload.fileSize) message.fileSize = Number(payload.fileSize) || 0;
  if (payload.mimeType) message.mimeType = String(payload.mimeType);
  if (payload.durationMs) message.durationMs = Math.round(Number(payload.durationMs) || 0);
  if (payload.replyTo) message.replyTo = payload.replyTo;

  showOutgoingLocally(cid, msgRef.id, message);

  // Batch writes use latency compensation, so the message shows up immediately
  // and can queue offline. A transaction would wait on a server round-trip and
  // freeze the composer until it finished.
  const convUpdate = {
    lastMessage: buildLastMessagePreview(payload, msgRef.id),
    updatedAt: serverTimestamp(),
  };
  (conv.memberIds || []).forEach((memberId) => {
    if (memberId !== me) convUpdate[`unread.${memberId}`] = increment(1);
  });

  const batch = writeBatch(db());
  batch.set(msgRef, message);
  batch.update(convRef, convUpdate);
  try {
    await batch.commit();
  } catch (err) {
    if (state.messageMap.get(msgRef.id)?._pending) {
      state.messageMap.delete(msgRef.id);
      recomputeOrder();
      if (state.activeConvId === cid) renderMessages({ stickToBottom: isNearBottom() });
    }
    throw err;
  }
  return msgRef.id;
}

function showOutgoingLocally(cid, id, message) {
  if (state.activeConvId !== cid || !messagesInitialized) return;
  const local = {
    ...message,
    id,
    createdAt: new Date(),
    _clientAt: Date.now(),
    _pending: true,
  };
  state.messageMap.set(id, local);
  recomputeOrder();
  renderMessages({ stickToBottom: true });
}

async function sendTextMessage() {
  const input = $('#message-input');
  const cid = state.activeConvId;
  if (!input || !cid) return;
  const text = input.value.trim();
  if (!text) return;
  if (text.length > 4000) {
    toast('Message is too long (max 4000 characters).', 'error');
    return;
  }
  const reply = state.pendingReply;
  stopTyping();
  input.value = '';
  autoGrow(input);
  if (state.pendingReply === reply) state.pendingReply = null;
  renderComposerBanners();
  updateSendButton();
  input.focus();
  try {
    await dispatchMessageTo(cid, { type: 'text', text, replyTo: replyToPayload(reply) });
    if (state.activeConvId === cid) scrollToBottom(false);
  } catch (err) {
    toast(friendlyError(err), 'error');
    if (state.activeConvId === cid && !input.value.trim()) {
      input.value = text;
      autoGrow(input);
      if (reply) state.pendingReply = reply;
      renderComposerBanners();
      updateSendButton();
      input.focus();
    }
  }
}

// ---------------------------------------------------------------------------
// Attachments, uploads, voice notes
// ---------------------------------------------------------------------------

function showUploadBar(name, pct, status) {
  const bar = $('#upload-progress');
  if (!bar) return;
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="upload-card">
      <div class="upload-top">
        <span class="upload-name">${escapeHtml(name)}</span>
        <span class="upload-pct">${pct}%</span>
        <button type="button" class="icon-btn upload-dismiss hidden" data-action="dismiss-upload" aria-label="Dismiss">${icon('x')}</button>
      </div>
      <div class="progress"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="upload-status">${escapeHtml(status)}</div>
    </div>`;
}

function updateUploadBar(pct, status) {
  const bar = $('#upload-progress');
  if (!bar) return;
  const fill = bar.querySelector('.progress-fill');
  const label = bar.querySelector('.upload-pct');
  const st = bar.querySelector('.upload-status');
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = `${pct}%`;
  if (st && status) st.textContent = status;
}

function showUploadError(name, message, retry) {
  const bar = $('#upload-progress');
  if (!bar) return;
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="upload-card error">
      <div class="upload-top">
        <span class="upload-name">${escapeHtml(name)}</span>
        <button type="button" class="icon-btn" data-action="dismiss-upload" aria-label="Dismiss">${icon('x')}</button>
      </div>
      <div class="upload-status">${escapeHtml(message)}</div>
      <div class="upload-actions">
        <button type="button" class="btn btn-primary btn-sm" data-role="retry">${icon('refresh')} Retry</button>
      </div>
    </div>`;
  bar.querySelector('[data-role="retry"]')?.addEventListener('click', () => {
    hideUploadBar();
    retry();
  });
}

function hideUploadBar() {
  const bar = $('#upload-progress');
  if (bar) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
  }
}

function renderUploadIdle() {
  hideUploadBar();
}

export async function runUpload({ cid, blob, contentType, filename, kind, extra = {}, reply = null }) {
  if (uploadBusy) {
    toast('Please wait for the current upload to finish.', 'info');
    return;
  }
  if (!cid) return;
  uploadBusy = true;
  const myUid = uid();
  const path = chatMediaPath(cid, myUid, filename);
  showUploadBar(filename, 0, 'Uploading…');
  try {
    const res = await uploadToStorage(path, blob, {
      contentType,
      onProgress: (pct) => updateUploadBar(pct, pct >= 100 ? 'Finishing…' : 'Uploading…'),
    });
    await dispatchMessageTo(cid, {
      type: kind,
      mediaUrl: res.url,
      storagePath: path,
      fileName: filename,
      fileSize: blob.size || res.size || 0,
      mimeType: contentType,
      ...extra,
      replyTo: replyToPayload(reply),
    });
    uploadBusy = false;
    hideUploadBar();
    if (state.activeConvId === cid) {
      if (state.pendingReply === reply && reply) state.pendingReply = null;
      renderComposerBanners();
      scrollToBottom(false);
    } else {
      toast('Attachment sent', 'success', { timeout: 1800 });
    }
  } catch (err) {
    console.error('upload failed', err);
    uploadBusy = false;
    showUploadError(filename, friendlyError(err), () => {
      runUpload({ cid, blob, contentType, filename, kind, extra, reply });
    });
  }
}

async function sendImageFile(file) {
  const err = validateImageFile(file);
  if (err) {
    toast(err, 'error');
    return;
  }
  const cid = state.activeConvId;
  if (!cid) return;
  if (uploadBusy) {
    toast('Please wait for the current upload to finish.', 'info');
    return;
  }
  stopTyping();
  const reply = state.pendingReply;
  showUploadBar(file.name || 'Photo', 0, 'Optimising image…');
  let blob = file;
  try {
    blob = await compressImage(file);
  } catch {
    blob = file;
  }
  const contentType = blob.type || file.type || 'image/jpeg';
  const base = sanitizeFilename((file.name || 'photo').replace(/\.[^.]+$/, '')) || 'photo';
  const ext = contentType === 'image/png' ? '.png' : contentType === 'image/gif' ? '.gif' : contentType === 'image/webp' ? '.webp' : '.jpg';
  hideUploadBar();
  await runUpload({
    cid,
    blob,
    contentType,
    filename: base + ext,
    kind: 'image',
    extra: { mimeType: contentType, fileSize: blob.size },
    reply,
  });
}

async function sendDocumentFile(file) {
  const err = validateDocFile(file);
  if (err) {
    toast(err, 'error');
    return;
  }
  const cid = state.activeConvId;
  if (!cid) return;
  stopTyping();
  const reply = state.pendingReply;
  const contentType = documentContentType(file);
  const kind = contentType.startsWith('video/') ? 'video' : 'file';
  await runUpload({
    cid,
    blob: file,
    contentType,
    filename: sanitizeFilename(file.name || 'document'),
    kind,
    extra: { mimeType: contentType, fileSize: file.size },
    reply,
  });
}

// --- Voice recording -------------------------------------------------------

function showRecordingBar() {
  const bar = $('#recording-bar');
  if (!bar) return;
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <span class="rec-dot" aria-hidden="true"></span>
    <span class="rec-label">Recording</span>
    <span class="rec-timer" id="rec-timer">0:00</span>
    <span class="rec-spacer"></span>
    <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-recording">Cancel</button>
    <button type="button" class="btn btn-primary btn-sm" data-action="stop-recording">${icon('send')} Send</button>`;
}

function hideRecordingBar() {
  const bar = $('#recording-bar');
  if (bar) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
  }
}

async function startRecording() {
  if (recorder) return;
  if (!VoiceRecorder.isSupported()) {
    toast('Voice notes are not supported in this browser.', 'error');
    return;
  }
  stopTyping();
  const rec = new VoiceRecorder();
  try {
    await rec.start();
  } catch (err) {
    const message = err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
      ? 'Microphone permission was denied.'
      : err?.name === 'NotFoundError'
        ? 'No microphone was found on this device.'
        : `Could not start recording${err?.message ? `: ${err.message}` : '.'}`;
    toast(message, 'error');
    return;
  }
  recorder = rec;
  showRecordingBar();
  recordingTimer = setInterval(() => {
    const timer = $('#rec-timer');
    if (timer && recorder) timer.textContent = formatDuration(recorder.elapsedMs);
    if (recorder && recorder.elapsedMs >= 300000) finishRecording(true);
  }, 200);
}

async function finishRecording(send) {
  if (!recorder) return;
  const rec = recorder;
  recorder = null;
  clearInterval(recordingTimer);
  recordingTimer = null;
  hideRecordingBar();
  if (!send) {
    rec.cancel();
    return;
  }
  const cid = state.activeConvId;
  if (!cid) {
    rec.cancel();
    return;
  }
  const reply = state.pendingReply;
  let result;
  try {
    result = await rec.stop();
  } catch (err) {
    toast('Could not finish recording.', 'error');
    return;
  }
  const { blob, durationMs, mimeType } = result;
  const err = validateChatMediaBlob(blob);
  if (err) {
    toast(err, 'error');
    return;
  }
  const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
  await runUpload({
    cid,
    blob,
    contentType: mimeType || 'audio/webm',
    filename: `voice_${Date.now()}.${ext}`,
    kind: 'audio',
    extra: { durationMs, mimeType: mimeType || 'audio/webm', fileSize: blob.size },
    reply,
  });
}

function cancelRecording() {
  clearInterval(recordingTimer);
  recordingTimer = null;
  hideRecordingBar();
  if (recorder) {
    try { recorder.cancel(); } catch { /* ignore */ }
    recorder = null;
  }
}

// ---------------------------------------------------------------------------
// Voice note playback
// ---------------------------------------------------------------------------

function syncAudioUi() {
  $$('.voice-note', $('#messages-list') || document).forEach((node) => {
    const mid = node.dataset.mid;
    const playing = player.audio && player.mid === mid && !player.audio.paused;
    const btn = node.querySelector('.voice-play');
    if (btn) btn.innerHTML = icon(playing ? 'pause' : 'play');
    if (btn) btn.setAttribute('aria-label', playing ? 'Pause voice note' : 'Play voice note');
    if (player.audio && player.mid === mid) {
      const duration = player.audio.duration && Number.isFinite(player.audio.duration)
        ? player.audio.duration * 1000
        : Number(node.dataset.duration) || 0;
      const current = player.audio.currentTime * 1000;
      const pct = duration ? Math.min(100, (current / duration) * 100) : 0;
      const fill = node.querySelector('.voice-fill');
      if (fill) fill.style.width = `${pct}%`;
      const time = node.querySelector('.voice-time');
      if (time) time.textContent = formatDuration(current);
    }
  });
}

function stopAudioLoop() {
  if (player.raf) cancelAnimationFrame(player.raf);
  player.raf = null;
}

function pauseAudio(reset = false) {
  if (player.audio) {
    try { player.audio.pause(); } catch { /* ignore */ }
    if (reset) {
      stopAudioLoop();
      player.audio = null;
      player.mid = null;
    }
  }
  syncAudioUi();
}

function toggleVoicePlayback(node) {
  const mid = node.dataset.mid;
  const src = node.dataset.src;
  if (!src) return;
  if (player.audio && player.mid === mid) {
    if (player.audio.paused) {
      player.audio.play().catch(() => toast('Unable to play this voice note.', 'error'));
    } else {
      player.audio.pause();
    }
    syncAudioUi();
    return;
  }
  pauseAudio(true);
  const audio = new Audio(src);
  player.audio = audio;
  player.mid = mid;
  const tick = () => {
    syncAudioUi();
    if (player.audio === audio && !audio.paused && !audio.ended) {
      player.raf = requestAnimationFrame(tick);
    }
  };
  audio.addEventListener('ended', () => {
    audio.currentTime = 0;
    syncAudioUi();
  });
  audio.addEventListener('error', () => {
    toast('Unable to play this voice note.', 'error');
    pauseAudio(true);
  });
  audio.play().then(() => {
    player.raf = requestAnimationFrame(tick);
  }).catch(() => {
    toast('Unable to play this voice note.', 'error');
    pauseAudio(true);
  });
}

function onAudioSeekClick(e) {
  const track = e.target.closest('[data-action="audio-seek"]');
  if (!track) return;
  const node = track.closest('.voice-note');
  if (!node || !player.audio || player.mid !== node.dataset.mid) return;
  const rect = track.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  if (player.audio.duration && Number.isFinite(player.audio.duration)) {
    player.audio.currentTime = ratio * player.audio.duration;
    syncAudioUi();
  }
}

// ---------------------------------------------------------------------------
// Message actions
// ---------------------------------------------------------------------------

function onMessageListClick(e) {
  if (e.target.closest('a[href], video, audio')) return;
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;
  const row = actionEl.closest('.msg-row');
  const mid = row?.dataset.mid;
  const action = actionEl.dataset.action;
  if (action === 'view-image') {
    viewImage(actionEl.dataset.src, actionEl.dataset.name || 'Image');
    return;
  }
  if (action === 'jump') {
    scrollToMessage(actionEl.dataset.target);
    return;
  }
  if (action === 'audio-toggle') {
    const node = actionEl.closest('.voice-note');
    if (node) toggleVoicePlayback(node);
    return;
  }
  if (!mid) return;
  const msg = state.messageMap.get(mid);
  if (!msg) return;
  if (action === 'react') {
    toggleReaction(msg, actionEl.dataset.emoji);
    return;
  }
  if (action === 'react-more') {
    const rect = actionEl.getBoundingClientRect();
    openReactionMenu(msg, rect.right, rect.bottom + 4);
    return;
  }
  if (action === 'msg-menu') {
    const rect = actionEl.getBoundingClientRect();
    openMessageMenu(msg, rect.right, rect.bottom + 4);
  }
}

function viewImage(src, name) {
  const safe = /^https?:\/\//.test(src) ? src : '';
  if (!safe) return;
  openModal({
    title: name || 'Image',
    className: 'modal-image',
    content: `<div class="lightbox"><img src="${escapeAttr(safe)}" alt="${escapeAttr(name || 'Image')}"></div>
      <div class="modal-actions"><a class="btn btn-ghost" href="${escapeAttr(safe)}" target="_blank" rel="noopener noreferrer" download>${icon('download')} Open / download</a></div>`,
  });
}

function openReactionMenu(msg, x, y) {
  const mine = uid();
  const items = REACTION_EMOJIS.map((emoji) => {
    const users = Array.isArray(msg.reactions?.[emoji]) ? msg.reactions[emoji] : [];
    const active = users.includes(mine);
    return {
      label: `${emoji}  ${active ? 'Remove reaction' : 'React'}`,
      onClick: () => toggleReaction(msg, emoji),
    };
  });
  openContextMenu(items, x, y);
}

function openMessageMenu(msg, x, y) {
  const own = msg.senderId === uid();
  const conv = currentConv();
  const pinned = Boolean(conv?.pinned?.[msg.id]);
  const deleted = Boolean(msg.deletedForEveryone);
  const items = [];
  if (!deleted) {
    items.push({ label: 'Reply', icon: 'reply', onClick: () => setReply(msg) });
    if (msg.text) items.push({ label: 'Copy text', icon: 'copy', onClick: async () => {
      const ok = await copyText(msg.text);
      toast(ok ? 'Copied to clipboard' : 'Could not copy', ok ? 'success' : 'error', { timeout: 1800 });
    } });
    items.push({ label: 'Forward', icon: 'forward', onClick: () => openForwardModal(msg) });
    if (own && msg.type === 'text') {
      items.push({ label: 'Edit', icon: 'edit', onClick: () => beginEdit(msg) });
    }
    if (!own) {
      items.push({
        label: 'Report message',
        icon: 'flag',
        onClick: () => document.dispatchEvent(new CustomEvent('mechat:report-message', {
          detail: {
            conversationId: state.activeConvId,
            message: { id: msg.id, senderId: msg.senderId, type: msg.type, text: msg.text || '' },
          },
        })),
      });
    }
  }
  if (!deleted || pinned) {
    items.push({
      label: pinned ? 'Unpin message' : 'Pin message',
      icon: pinned ? 'pinOff' : 'pin',
      onClick: () => (pinned ? unpinMessage(msg.id) : pinMessage(msg)),
    });
  }
  if (deleted && !conv?.pinned?.[msg.id] && !msg.text) {
    // only local delete remains available for tombstones
  }
  items.push({ divider: true });
  items.push({
    label: 'Delete for me',
    icon: 'trash',
    onClick: () => deleteForMe(msg),
  });
  if (own && !deleted) {
    items.push({
      label: 'Delete for everyone',
      icon: 'trash',
      danger: true,
      onClick: () => deleteForEveryone(msg),
    });
  }
  openContextMenu(items, x, y);
}

async function toggleReaction(msg, emoji) {
  const cid = state.activeConvId;
  if (!cid || !emoji) return;
  const me = uid();
  const current = { ...(msg.reactions || {}) };
  const users = Array.isArray(current[emoji]) ? [...current[emoji]] : [];
  const idx = users.indexOf(me);
  if (idx >= 0) users.splice(idx, 1);
  else users.push(me);
  if (users.length) current[emoji] = users;
  else delete current[emoji];
  // optimistic local update
  const original = msg.reactions;
  msg.reactions = current;
  renderMessages({ preserveScroll: true });
  try {
    await fns().updateDoc(fns().doc(db(), 'conversations', cid, 'messages', msg.id), { reactions: current });
  } catch (err) {
    msg.reactions = original;
    renderMessages({ preserveScroll: true });
    toast(friendlyError(err), 'error');
  }
}

function deleteForMe(msg) {
  const me = uid();
  state.hiddenForMe.add(msg.id);
  persistHiddenMessages(me);
  renderMessages({ preserveScroll: true });
  toast('Message deleted for you', 'info', {
    timeout: 5000,
    actionLabel: 'Undo',
    onAction: () => {
      state.hiddenForMe.delete(msg.id);
      persistHiddenMessages(me);
      renderMessages({ preserveScroll: true });
    },
  });
}

async function deleteForEveryone(msg) {
  const cid = state.activeConvId;
  if (!cid || msg.senderId !== uid()) return;
  const ok = await confirmDialog({
    title: 'Delete for everyone?',
    message: 'This message will be replaced with “This message was deleted” for all participants.',
    confirmText: 'Delete for everyone',
    danger: true,
  });
  if (!ok) return;
  const { doc, updateDoc, deleteField, serverTimestamp } = fns();
  const updates = {
    deletedForEveryone: true,
    deletedAt: serverTimestamp(),
    text: '',
  };
  ['mediaUrl', 'storagePath', 'fileName', 'fileSize', 'mimeType', 'durationMs'].forEach((key) => {
    if (key in msg) updates[key] = deleteField();
  });
  try {
    await updateDoc(doc(db(), 'conversations', cid, 'messages', msg.id), updates);
    const conv = currentConv();
    if (conv?.lastMessage?.id === msg.id) {
      await updateDoc(doc(db(), 'conversations', cid), {
        lastMessage: { ...conv.lastMessage, text: 'This message was deleted' },
      }).catch(() => {});
    }
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

// --- Pin / forward ---------------------------------------------------------

async function pinMessage(msg) {
  const conv = currentConv();
  const cid = state.activeConvId;
  if (!conv || !cid || msg.deletedForEveryone) return;
  const pinned = { ...(conv.pinned || {}) };
  pinned[msg.id] = {
    id: msg.id,
    text: replySnippetFor(msg),
    senderName: displayNameOf(msg.senderId),
    type: msg.type || 'text',
    at: fns().serverTimestamp(),
  };
  try {
    await fns().updateDoc(fns().doc(db(), 'conversations', cid), { pinned });
    toast('Message pinned', 'success', { timeout: 1800 });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

async function unpinMessage(mid) {
  const conv = currentConv();
  const cid = state.activeConvId;
  if (!conv || !cid || !mid) return;
  const pinned = { ...(conv.pinned || {}) };
  if (!(mid in pinned)) return;
  delete pinned[mid];
  try {
    await fns().updateDoc(fns().doc(db(), 'conversations', cid), { pinned });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

function renderPinnedBanner() {
  const banner = $('#pinned-banner');
  if (!banner) return;
  const conv = currentConv();
  const entries = conv?.pinned ? Object.values(conv.pinned) : [];
  if (!entries.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  entries.sort((a, b) => toMillis(b.at) - toMillis(a.at));
  const latest = entries[0];
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <button type="button" class="pinned-main" data-action="jump-pinned" data-mid="${escapeAttr(latest.id)}">
      <span class="pinned-icon">${icon('pin')}</span>
      <span class="pinned-body">
        <span class="pinned-label">Pinned message${entries.length > 1 ? ` · ${entries.length}` : ''}</span>
        <span class="pinned-text">${escapeHtml(latest.text || '')}</span>
      </span>
    </button>
    <button type="button" class="icon-btn pinned-close" data-action="unpin-banner" data-mid="${escapeAttr(latest.id)}" aria-label="Unpin message">${icon('x')}</button>`;
}

function openForwardModal(msg) {
  const convs = state.conversations.filter((c) => c.id !== state.activeConvId || true);
  if (!convs.length) {
    toast('You do not have another conversation to forward to yet.', 'info');
    return;
  }
  const rows = convs.map((conv) => {
    const title = conversationTitle(conv);
    return `
      <button type="button" class="person-row" data-target="${escapeAttr(conv.id)}">
        ${avatarHtml(conversationPhoto(conv), title, 'avatar-md')}
        <span class="person-info">
          <span class="person-name">${escapeHtml(title)}</span>
          <span class="person-sub">${conv.type === 'group' ? 'Group' : `@${escapeHtml(state.profiles.get(conversationPartner(conv))?.username || 'user')}`}</span>
        </span>
        <span class="row-arrow">${icon('forward')}</span>
      </button>`;
  }).join('');
  const modal = openModal({
    title: 'Forward message',
    className: 'modal-sm',
    content: `
      <div class="forward-preview">
        <span class="forward-preview-label">${escapeHtml(displayNameOf(msg.senderId))}</span>
        <span class="forward-preview-text">${escapeHtml(replySnippetFor(msg))}</span>
      </div>
      <div class="person-list">${rows}</div>`,
  });
  modal.body.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-target]');
    if (!btn) return;
    const targetCid = btn.dataset.target;
    modal.close();
    const payload = {
      type: msg.type || 'text',
      text: msg.text || '',
      replyTo: null,
    };
    if (msg.type !== 'text') {
      payload.mediaUrl = msg.mediaUrl;
      payload.storagePath = msg.storagePath;
      payload.fileName = msg.fileName;
      payload.fileSize = msg.fileSize;
      payload.mimeType = msg.mimeType;
      payload.durationMs = msg.durationMs;
    }
    try {
      await dispatchMessageTo(targetCid, payload);
      toast('Message forwarded', 'success', { timeout: 1800 });
    } catch (err) {
      toast(friendlyError(err), 'error');
    }
  });
}

// ---------------------------------------------------------------------------
// Chat search
// ---------------------------------------------------------------------------

function toggleChatSearch() {
  const bar = $('#chat-search-bar');
  if (!bar) return;
  if (bar.classList.contains('hidden')) {
    bar.classList.remove('hidden');
    $('#chat-search-input')?.focus();
  } else {
    hideChatSearch();
  }
}

function hideChatSearch() {
  const bar = $('#chat-search-bar');
  if (!bar) return;
  bar.classList.add('hidden');
  const input = $('#chat-search-input');
  if (input) input.value = '';
  if (state.chatSearch) {
    state.chatSearch = '';
    renderMessages({ preserveScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Starting conversations, groups (called from app.js)
// ---------------------------------------------------------------------------

export function dmConversationId(uidA, uidB) {
  return `dm_${[uidA, uidB].sort().join('_')}`;
}

export async function startDmWithUser(otherUid) {
  const me = uid();
  if (!me || !otherUid || otherUid === me) return;
  if (state.blocked.has(otherUid)) {
    toast('Unblock this user before starting a conversation.', 'info');
    return;
  }
  const cid = dmConversationId(me, otherUid);
  const { doc, getDoc, setDoc, serverTimestamp } = fns();
  const ref = doc(db(), 'conversations', cid);
  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        type: 'dm',
        createdBy: me,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        memberIds: [me, otherUid].sort(),
        adminIds: [],
        lastMessage: null,
        unread: {},
        lastRead: {},
        lastDelivered: {},
        pinned: {},
      });
    }
    await openConversation(cid);
  } catch (err) {
    console.error('startDm failed', err);
    toast(err?.code === 'permission-denied'
      ? 'Unable to start this conversation. The user may have blocked you.'
      : friendlyError(err), 'error');
  }
}

export async function createGroup({ name, description = '', memberUids = [] }) {
  const me = uid();
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    toast('Group name is required.', 'error');
    return null;
  }
  if (cleanName.length > 80) {
    toast('Group name is too long (max 80 characters).', 'error');
    return null;
  }
  const unique = Array.from(new Set([me, ...memberUids.filter((id) => id && id !== me)]));
  if (unique.length < 2) {
    toast('Add at least one other member to create a group.', 'error');
    return null;
  }
  const { doc, collection, setDoc, serverTimestamp } = fns();
  const ref = doc(collection(db(), 'conversations'));
  try {
    await setDoc(ref, {
      type: 'group',
      name: cleanName,
      description: String(description || '').trim().slice(0, 240),
      photoURL: '',
      createdBy: me,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      memberIds: unique,
      adminIds: [me],
      lastMessage: null,
      unread: {},
      lastRead: {},
      lastDelivered: {},
      pinned: {},
    });
    await openConversation(ref.id);
    toast('Group created', 'success', { timeout: 2000 });
    return ref.id;
  } catch (err) {
    console.error('createGroup failed', err);
    toast(friendlyError(err), 'error');
    return null;
  }
}

export async function addGroupMembers(cid, uidsToAdd) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return;
  const additions = uidsToAdd.filter((id) => id && !conv.memberIds.includes(id));
  if (!additions.length) return;
  if (conv.memberIds.length + additions.length > 50) {
    toast('Groups can have at most 50 members.', 'error');
    return;
  }
  const { doc, updateDoc, arrayUnion, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), {
      memberIds: arrayUnion(...additions),
      updatedAt: serverTimestamp(),
    });
    toast(`Added ${additions.length} member${additions.length === 1 ? '' : 's'}`, 'success', { timeout: 1800 });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

export async function removeGroupMember(cid, targetUid) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return;
  const { doc, updateDoc, arrayRemove, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), {
      memberIds: arrayRemove(targetUid),
      adminIds: arrayRemove(targetUid),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

export async function toggleGroupAdmin(cid, targetUid) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return;
  const isAdmin = (conv.adminIds || []).includes(targetUid);
  const { doc, updateDoc, arrayUnion, arrayRemove, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), {
      adminIds: isAdmin ? arrayRemove(targetUid) : arrayUnion(targetUid),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    toast(friendlyError(err), 'error');
  }
}

export async function updateGroupInfo(cid, { name, description }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    toast('Group name is required.', 'error');
    return false;
  }
  const { doc, updateDoc, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), {
      name: cleanName.slice(0, 80),
      description: String(description || '').trim().slice(0, 240),
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    toast(friendlyError(err), 'error');
    return false;
  }
}

export async function uploadGroupPhoto(cid, file) {
  const err = validateImageFile(file);
  if (err) {
    toast(err, 'error');
    return;
  }
  try {
    const blob = await compressImage(file, { maxDim: 512, quality: 0.85, maxBytes: 0.8 * 1024 * 1024 });
    const contentType = blob.type || 'image/jpeg';
    const ext = contentType === 'image/png' ? 'png' : 'jpg';
    const res = await uploadToStorage(`groupAvatars/${cid}/${Date.now()}.${ext}`, blob, { contentType });
    await fns().updateDoc(fns().doc(db(), 'conversations', cid), {
      photoURL: res.url,
      updatedAt: fns().serverTimestamp(),
    });
    toast('Group photo updated', 'success', { timeout: 1800 });
  } catch (e) {
    toast(friendlyError(e), 'error');
  }
}

export async function leaveGroup(cid) {
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return false;
  const admins = conv.adminIds || [];
  if (admins.includes(uid()) && admins.length === 1 && (conv.memberIds || []).length > 1) {
    toast('Promote another admin before leaving this group.', 'info');
    return false;
  }
  const ok = await confirmDialog({
    title: 'Leave group?',
    message: `You will stop receiving messages from “${conv.name || 'this group'}”.`,
    confirmText: 'Leave group',
    danger: true,
  });
  if (!ok) return false;
  const { doc, updateDoc, arrayRemove, serverTimestamp } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), {
      memberIds: arrayRemove(uid()),
      adminIds: arrayRemove(uid()),
      updatedAt: serverTimestamp(),
    });
    toast('You left the group', 'info', { timeout: 1800 });
    return true;
  } catch (err) {
    toast(friendlyError(err), 'error');
    return false;
  }
}

/** Called by app.js when the signed-in user's profile changes. */
export function onProfileChanged() {
  if (!state.activeConvId) return;
  renderActiveHeader();
  renderMessages({ preserveScroll: true });
}
