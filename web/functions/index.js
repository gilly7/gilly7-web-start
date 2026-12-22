/**
 * MeChat254 — Cloud Functions (2nd gen, Node 22).
 *
 * notifyOnMessage:
 *   Triggered when a message is created in conversations/{cid}/messages/{mid}.
 *   Sends data-only Web Push (FCM HTTP v1 via Admin SDK) to every other member
 *   who has at least one registered device token and has not muted the chat.
 *
 * Design notes:
 *  - Messages are sent DATA-ONLY: the service worker (/sw.js) renders the
 *    notification and owns click-through to the right conversation.
 *  - Notification preferences are stored in users/{uid}/prefs/{cid}
 *    ({ muted: true } -> skip). Device tokens live in users/{uid}/tokens/{token}.
 *  - Tokens FCM reports as unregistered/invalid are pruned automatically.
 *  - No message content or tokens are logged.
 */

const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const crypto = require('node:crypto');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

initializeApp();
const db = getFirestore();

const MAX_TOKEN_CHUNK = 500;
const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

function truncate(value, max) {
  const text = String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function previewFor(message) {
  const type = message.type || 'text';
  const text = truncate(message.text || '', 180);
  if (type === 'text') return text || 'New message';
  if (type === 'image') return text || 'Photo';
  if (type === 'audio') return text || 'Voice note';
  if (type === 'video') return text || 'Video';
  if (type === 'file') return text || truncate(message.fileName || 'Document', 120);
  return text || 'New message';
}

/**
 * Collects FCM tokens for every conversation member except the sender,
 * skipping members who muted the conversation.
 */
async function collectTargets({ conversationId, conversation, senderId }) {
  const memberIds = Array.isArray(conversation.memberIds) ? conversation.memberIds : [];
  const recipients = memberIds.filter((id) => typeof id === 'string' && id && id !== senderId);
  const tokens = [];
  const tokenOwners = new Map();

  await Promise.all(
    recipients.map(async (uid) => {
      try {
        const prefSnap = await db.doc(`users/${uid}/prefs/${conversationId}`).get();
        if (prefSnap.exists && prefSnap.data()?.muted === true) return;
        const tokensSnap = await db.collection(`users/${uid}/tokens`).get();
        tokensSnap.forEach((tokenDoc) => {
          const data = tokenDoc.data() || {};
          const token = typeof data.token === 'string' && data.token ? data.token : tokenDoc.id;
          if (!token || tokenOwners.has(token)) return;
          tokenOwners.set(token, { uid, docId: tokenDoc.id });
          tokens.push(token);
        });
      } catch (err) {
        // A missing/unreadable recipient should never block other recipients.
        console.warn(`notifyOnMessage: skipped recipient lookup (${err.code || err.message || 'error'})`);
      }
    })
  );
  return { tokens, tokenOwners };
}

async function pruneInvalidTokens(invalidTokens, tokenOwners) {
  await Promise.all(
    invalidTokens.map(async (token) => {
      const owner = tokenOwners.get(token);
      if (!owner) return;
      try {
        await db.doc(`users/${owner.uid}/tokens/${owner.docId}`).delete();
      } catch (err) {
        console.warn(`notifyOnMessage: token cleanup failed (${err.code || err.message || 'error'})`);
      }
    })
  );
}

exports.notifyOnMessage = onDocumentCreated(
  {
    document: 'conversations/{conversationId}/messages/{messageId}',
    region: 'us-central1',
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const message = snap.data() || {};
    const { conversationId, messageId } = event.params;
    const senderId = message.senderId;
    if (!conversationId || !messageId || !senderId) return;
    if (message.deletedForEveryone === true) return;

    const convSnap = await db.doc(`conversations/${conversationId}`).get();
    if (!convSnap.exists) return;
    const conversation = convSnap.data() || {};
    if (!Array.isArray(conversation.memberIds) || !conversation.memberIds.includes(senderId)) return;
    if (conversation.type !== 'dm' && conversation.type !== 'group') return;

    const { tokens, tokenOwners } = await collectTargets({ conversationId, conversation, senderId });
    if (!tokens.length) return;

    let senderName = 'MeChat254 user';
    try {
      const senderSnap = await db.doc(`users/${senderId}`).get();
      const name = senderSnap.exists ? senderSnap.data()?.displayName : '';
      if (typeof name === 'string' && name.trim()) senderName = name.trim();
    } catch {
      /* fall back to generic sender label */
    }

    const isGroup = conversation.type === 'group';
    const groupName = typeof conversation.name === 'string' && conversation.name.trim()
      ? conversation.name.trim()
      : 'Group';
    const title = truncate(isGroup ? `${groupName} · ${senderName}` : senderName, 120);
    const body = previewFor(message);

    // FCM data values must be strings.
    const data = {
      title,
      body,
      conversationId: String(conversationId),
      messageId: String(messageId),
      tag: `mechat254-${conversationId}`,
      url: `/?c=${encodeURIComponent(conversationId)}`,
    };

    const messaging = getMessaging();
    const invalidTokens = [];
    let successCount = 0;
    let failureCount = 0;

    for (let i = 0; i < tokens.length; i += MAX_TOKEN_CHUNK) {
      const chunk = tokens.slice(i, i + MAX_TOKEN_CHUNK);
      const response = await messaging.sendEachForMulticast({
        tokens: chunk,
        data,
        // Data-only web push. Click handling (focus tab + open conversation) is
        // done in /sw.js using data.conversationId, so no fcmOptions.link is set
        // (FCM requires an absolute HTTPS link there).
        webpush: {
          headers: {
            Urgency: 'high',
            TTL: '3600',
          },
        },
      });
      successCount += response.successCount;
      failureCount += response.failureCount;
      response.responses.forEach((result, index) => {
        if (result.success) return;
        const code = result.error?.code || '';
        if (INVALID_TOKEN_CODES.has(code)) invalidTokens.push(chunk[index]);
      });
    }

    if (invalidTokens.length) await pruneInvalidTokens(invalidTokens, tokenOwners);
    console.log(`notifyOnMessage: ${conversationId}/${messageId} sent=${successCount} failed=${failureCount} pruned=${invalidTokens.length}`);
  }
);

// ---------------------------------------------------------------------------
// Contact sync by phone number
//
// Users can save an optional phone number. It is stored only as an HMAC hash
// in the server-only phoneIndex collection. Contact lists sent for matching are
// never stored. Matching respects privacy.discoverable and
// privacy.phoneDiscoverable, and hides blocked pairs.
// ---------------------------------------------------------------------------

const MAX_MATCH_NUMBERS = 1000;
let phoneSaltPromise = null;

function normalizePhone(raw) {
  let digits = String(raw === null || raw === undefined ? '' : raw).replace(/[^\d+]/g, '').replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10 && digits.startsWith('0')) digits = `254${digits.slice(1)}`;
  else if (digits.length === 9 && /^[71]/.test(digits)) digits = `254${digits}`;
  if (digits.length < 9 || digits.length > 15) return '';
  return digits;
}

function maskPhone(digits) {
  const text = String(digits || '');
  if (!text) return '';
  return `\u2022\u2022\u2022\u2022 ${text.slice(-4)}`;
}

async function getPhoneSalt() {
  if (!phoneSaltPromise) {
    phoneSaltPromise = (async () => {
      if (process.env.PHONE_HASH_SECRET) return process.env.PHONE_HASH_SECRET;
      const ref = db.doc('config/phoneIndex');
      const snap = await ref.get();
      if (snap.exists && typeof snap.data()?.salt === 'string' && snap.data().salt) return snap.data().salt;
      const salt = crypto.randomBytes(32).toString('hex');
      try {
        await ref.create({ salt, createdAt: FieldValue.serverTimestamp() });
        return salt;
      } catch (err) {
        const again = await ref.get();
        const existing = again.exists ? again.data()?.salt : '';
        if (typeof existing === 'string' && existing) return existing;
        throw err;
      }
    })().catch((err) => {
      phoneSaltPromise = null;
      throw err;
    });
  }
  return phoneSaltPromise;
}

function hashPhoneWithSalt(salt, digits) {
  return crypto.createHmac('sha256', salt).update(digits).digest('hex');
}

/** Saves (or clears) the caller's own phone number for contact matching. */
exports.savePhone = onCall({ region: 'us-central1', maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const raw = typeof request.data?.phone === 'string' ? request.data.phone.trim() : '';
  const digits = normalizePhone(raw);
  if (raw && !digits) throw new HttpsError('invalid-argument', 'Enter a valid phone number.');

  const privateRef = db.doc(`users/${uid}/private/phone`);
  const prevSnap = await privateRef.get();
  const prev = prevSnap.exists ? prevSnap.data() : null;

  if (!raw) {
    if (prev?.hash) {
      const oldRef = db.doc(`phoneIndex/${prev.hash}`);
      const oldSnap = await oldRef.get();
      if (oldSnap.exists && oldSnap.data()?.uid === uid) await oldRef.delete();
    }
    await privateRef.delete().catch(() => {});
    return { hasPhone: false, masked: '' };
  }

  const salt = await getPhoneSalt();
  const hash = hashPhoneWithSalt(salt, digits);
  const indexRef = db.doc(`phoneIndex/${hash}`);
  const indexSnap = await indexRef.get();
  if (indexSnap.exists && indexSnap.data()?.uid !== uid) {
    throw new HttpsError('already-exists', 'That phone number is linked to another account.');
  }

  if (prev?.hash && prev.hash !== hash) {
    const oldRef = db.doc(`phoneIndex/${prev.hash}`);
    const oldSnap = await oldRef.get();
    if (oldSnap.exists && oldSnap.data()?.uid === uid) await oldRef.delete();
  }

  await indexRef.set({ uid, updatedAt: FieldValue.serverTimestamp() });
  await privateRef.set({ phone: digits, hash, updatedAt: FieldValue.serverTimestamp() });
  return { hasPhone: true, masked: maskPhone(digits) };
});

/** Returns whether the caller has a saved phone number (masked). */
exports.getPhone = onCall({ region: 'us-central1', maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const snap = await db.doc(`users/${uid}/private/phone`).get();
  const phone = snap.exists && typeof snap.data()?.phone === 'string' ? snap.data().phone : '';
  return phone ? { hasPhone: true, masked: maskPhone(phone) } : { hasPhone: false, masked: '' };
});

/** Finds MeChat254 users whose saved phone number is in the given list. */
exports.matchContacts = onCall({ region: 'us-central1', maxInstances: 10 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  const input = Array.isArray(request.data?.phones) ? request.data.phones : [];
  if (!input.length) return { results: [] };
  if (input.length > 2000) throw new HttpsError('invalid-argument', 'Too many numbers. Send at most 2000.');

  const digits = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const d = normalizePhone(raw);
    if (d) digits.add(d);
    if (digits.size >= MAX_MATCH_NUMBERS) break;
  }
  if (!digits.size) return { results: [] };

  const salt = await getPhoneSalt();
  const hashes = Array.from(digits, (d) => hashPhoneWithSalt(salt, d));
  const matched = new Set();
  for (let i = 0; i < hashes.length; i += 100) {
    const chunk = hashes.slice(i, i + 100);
    const snaps = await db.getAll(...chunk.map((h) => db.doc(`phoneIndex/${h}`)));
    snaps.forEach((snap) => {
      const owner = snap.exists ? snap.data()?.uid : '';
      if (typeof owner === 'string' && owner && owner !== uid) matched.add(owner);
    });
  }
  const uids = Array.from(matched).slice(0, 200);
  if (!uids.length) return { results: [] };

  const [blockedSnap, userSnaps, blockerSnaps] = await Promise.all([
    db.collection(`users/${uid}/blocked`).get(),
    db.getAll(...uids.map((id) => db.doc(`users/${id}`))),
    db.getAll(...uids.map((id) => db.doc(`users/${id}/blocked/${uid}`))),
  ]);
  const blockedByMe = new Set(blockedSnap.docs.map((d) => d.id));
  const blockedMe = new Set(blockerSnaps.filter((s) => s.exists).map((s) => s.id.split('/')[1]));
  const results = [];
  userSnaps.forEach((snap) => {
    if (!snap.exists) return;
    if (blockedByMe.has(snap.id) || blockedMe.has(snap.id)) return;
    const p = snap.data() || {};
    if (p.privacy?.discoverable === false) return;
    if (p.privacy?.phoneDiscoverable === false) return;
    results.push({
      uid: snap.id,
      displayName: typeof p.displayName === 'string' ? p.displayName : '',
      username: typeof p.username === 'string' ? p.username : '',
      photoURL: typeof p.photoURL === 'string' ? p.photoURL : '',
      about: typeof p.about === 'string' ? p.about : '',
    });
  });
  return { results: results.slice(0, 100) };
});
