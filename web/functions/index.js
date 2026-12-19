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
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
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
