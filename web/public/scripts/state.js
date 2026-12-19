// MeChat254 — shared client state

export const state = {
  fb: null,
  authUser: null,
  profile: null,
  profileUnsub: null,
  userUnsubs: [],

  view: 'chats', // chats | people | settings
  chatFilter: 'all', // all | unread | archived

  conversations: [], // sorted [{id, ...data}]
  convPrefs: new Map(), // conversationId -> pref doc
  contacts: new Map(), // uid -> contact doc
  blocked: new Set(), // blocked uids
  profiles: new Map(), // uid -> public profile
  profileWatchers: new Map(), // uid -> unsubscribe
  presence: new Map(), // uid -> { state, lastChanged }
  presenceWatchers: new Map(),

  activeConvId: null,
  activeConv: null,
  activeConvUnsub: null,
  activeMessagesUnsub: null,
  messageMap: new Map(), // messageId -> message
  orderedMessageIds: [], // ascending by createdAt
  oldMessageDocs: new Map(), // messageId -> raw query doc for pagination cursors
  oldestLoadedDoc: null,
  hasMoreMessages: true,
  loadingOlder: false,

  pendingReply: null, // { id, senderName, text, type }
  editingMessageId: null,
  chatSearch: '',
  typingUsers: [], // [{ uid, at }]
  hiddenForMe: new Set(), // messageIds deleted for self (local per user)

  uploads: new Map(), // uploadId -> { cancel/onProgress etc } (UI state)
  mediaObjectUrls: new Set(),

  peopleSearchResults: [],
  peopleSearchQuery: '',
};

export function resetUserState() {
  state.userUnsubs.forEach((fn) => {
    try { fn(); } catch { /* ignore */ }
  });
  state.userUnsubs = [];
  if (state.profileUnsub) {
    try { state.profileUnsub(); } catch { /* ignore */ }
    state.profileUnsub = null;
  }
  state.profileWatchers.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  state.profileWatchers.clear();
  state.presenceWatchers.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  state.presenceWatchers.clear();
  state.conversations = [];
  state.convPrefs = new Map();
  state.contacts = new Map();
  state.blocked = new Set();
  state.profiles = new Map();
  state.presence = new Map();
  state.activeConvId = null;
  state.activeConv = null;
  state.messageMap = new Map();
  state.orderedMessageIds = [];
  state.oldMessageDocs = new Map();
  state.oldestLoadedDoc = null;
  state.hasMoreMessages = true;
  state.loadingOlder = false;
  state.pendingReply = null;
  state.editingMessageId = null;
  state.chatSearch = '';
  state.typingUsers = [];
  state.hiddenForMe = new Set();
  state.mediaObjectUrls.forEach((url) => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } });
  state.mediaObjectUrls.clear();
  state.peopleSearchResults = [];
  state.peopleSearchQuery = '';
}

export function hiddenStorageKey(uid) {
  return `mechat_hidden_msgs_${uid}`;
}

export function loadHiddenMessages(uid) {
  try {
    const raw = localStorage.getItem(hiddenStorageKey(uid));
    const list = raw ? JSON.parse(raw) : [];
    state.hiddenForMe = new Set(Array.isArray(list) ? list : []);
  } catch {
    state.hiddenForMe = new Set();
  }
}

export function persistHiddenMessages(uid) {
  try {
    localStorage.setItem(hiddenStorageKey(uid), JSON.stringify(Array.from(state.hiddenForMe).slice(-2000)));
  } catch {
    // storage quota / private mode — ignore
  }
}
