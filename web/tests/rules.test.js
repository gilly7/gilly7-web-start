/*
 * MeChat254 — Firestore security rules test suite.
 *
 * Runs against a locally started Firestore emulator (no Firebase CLI needed):
 *   java -jar cloud-firestore-emulator-v1.22.0.jar --rules=firestore.rules \
 *        --port=8080 --project_id=demo-mechat254 --single_project_mode
 *   set FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
 *   set GCLOUD_PROJECT=demo-mechat254
 *   node tests/rules.test.js
 *
 * Uses the Firestore REST API directly with unsigned mock JWTs, mirroring what
 * @firebase/rules-unit-testing does under the hood. No third-party packages.
 */

const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const PROJECT = process.env.GCLOUD_PROJECT || 'demo-mechat254';
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;
const TS = { __serverTimestamp: true };
const FIXED = '2026-01-01T00:00:00.000001Z';
const fixed = () => ({ timestampValue: FIXED });

// ---------------------------------------------------------------------------
// Minimal test runner
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];
function assert(name, actual, expected) {
  const ok = actual === expected;
  if (ok) {
    passed += 1;
  } else {
    failed += 1;
    failures.push(`${name} — expected HTTP ${expected}, got ${actual}`);
    console.log(`FAIL  ${name} (expected ${expected}, got ${actual})`);
  }
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------
function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function token(uid, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    auth_time: now,
    user_id: uid,
    sub: uid,
    iat: now,
    exp: now + 3600,
    name: uid,
    firebase: { identities: {}, sign_in_provider: 'custom' },
    ...claims,
  };
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.`;
}

function authHeader(who) {
  if (who === 'owner' || who === null) return who === 'owner' ? 'Bearer owner' : null;
  if (who && typeof who === 'object') return `Bearer ${token(who.uid, who.claims || {})}`;
  return `Bearer ${token(who)}`;
}

// ---------------------------------------------------------------------------
// Firestore REST encoding
// ---------------------------------------------------------------------------
function encodeValue(value, path, transforms) {
  if (value && value.__serverTimestamp === true) {
    transforms.push({ fieldPath: path, setToServerValue: 'REQUEST_TIME' });
    return undefined;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if ('timestampValue' in value) return { timestampValue: value.timestampValue };
    if ('nullValue' in value) return { nullValue: null };
    const fields = {};
    for (const [k, v] of Object.entries(value)) {
      const enc = encodeValue(v, `${path}.${k}`, transforms);
      if (enc !== undefined) fields[k] = enc;
    }
    return { mapValue: { fields } };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item, i) => encodeValue(item, `${path}.${i}`, transforms)).filter((v) => v !== undefined),
      },
    };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  throw new Error(`Cannot encode value at ${path}`);
}

function buildWrite({ path, data, exists, updateMask }) {
  const fields = {};
  const transforms = [];
  for (const [k, v] of Object.entries(data)) {
    const enc = encodeValue(v, k, transforms);
    if (enc !== undefined) fields[k] = enc;
  }
  const write = {
    update: { name: `projects/${PROJECT}/databases/(default)/documents/${path}`, fields },
  };
  if (updateMask) write.updateMask = { fieldPaths: updateMask };
  if (transforms.length) write.updateTransforms = transforms;
  if (exists === false) write.currentDocument = { exists: false };
  if (exists === true) write.currentDocument = { exists: true };
  return write;
}

function updateFromDoc(existing, patch, mask) {
  // Build a full replacement model from an admin-read document plus a patch.
  const base = decodeFields(existing.fields || {});
  return { ...base, ...patch };
}

function decodeValue(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return { timestampValue: v.timestampValue };
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  return undefined;
}

function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decodeValue(v);
  return out;
}

async function request(method, url, who, body) {
  const headers = { 'Content-Type': 'application/json' };
  const auth = authHeader(who);
  if (auth) headers.Authorization = auth;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  const text = await res.text();
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json, text };
}

async function commit(who, writes) {
  const res = await request('POST', `${BASE}:commit`, who, { writes });
  return res;
}

async function adminSet(path, data) {
  const res = await commit('owner', [buildWrite({ path, data, exists: false })]);
  if (res.status !== 200) throw new Error(`adminSet ${path} failed: ${res.status} ${res.text}`);
}

async function adminGet(path) {
  const res = await request('GET', `${BASE}/${path}`, 'owner');
  return res.json;
}

async function asUser(uid, path, data, { exists = true, raw } = {}) {
  const write = buildWrite({ path, data, exists });
  const res = await commit(uid, [write]);
  return res.status;
}

async function readAs(who, path) {
  const res = await request('GET', `${BASE}/${path}`, who);
  return res.status;
}

async function deleteAs(who, path) {
  const res = await commit(who, [{ delete: `projects/${PROJECT}/databases/(default)/documents/${path}`, currentDocument: { exists: true } }]);
  return res.status;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const P = (uid, name, opts = {}) => ({
  uid,
  displayName: name,
  displayNameLower: name.toLowerCase(),
  username: opts.username || uid,
  usernameLower: opts.username || uid,
  photoURL: '',
  about: '',
  onboarded: true,
  privacy: { showOnline: true, showLastSeen: true, discoverable: true },
  createdAt: fixed(),
  updatedAt: fixed(),
});

const dm = (id, createdBy, members, extra = {}) => ({
  type: 'dm',
  createdBy,
  createdAt: fixed(),
  updatedAt: fixed(),
  memberIds: members,
  adminIds: [],
  lastMessage: null,
  unread: {},
  lastRead: {},
  lastDelivered: {},
  pinned: {},
  ...extra,
});

const group = (createdBy, members, admins, extra = {}) => ({
  type: 'group',
  name: 'Test Group',
  description: 'A group for tests',
  photoURL: '',
  createdBy,
  createdAt: fixed(),
  updatedAt: fixed(),
  memberIds: members,
  adminIds: admins,
  lastMessage: null,
  unread: {},
  lastRead: {},
  lastDelivered: {},
  pinned: {},
  ...extra,
});

async function seed() {
  await adminSet('users/alice', P('alice', 'Alice', { username: 'alice' }));
  await adminSet('users/bob', P('bob', 'Bob', { username: 'bob' }));
  await adminSet('users/carol', P('carol', 'Carol', { username: 'carol' }));
  await adminSet('users/dave', P('dave', 'Dave', { username: 'dave' }));

  await adminSet('conversations/dm_alice_bob', dm('dm_alice_bob', 'alice', ['alice', 'bob'], {
    lastMessage: { id: 'seed1', text: 'Hello', senderId: 'alice', senderName: 'Alice', type: 'text', at: fixed() },
    unread: { bob: 1 },
  }));
  await adminSet('conversations/dm_alice_carol', dm('dm_alice_carol', 'alice', ['alice', 'carol']));
  await adminSet('conversations/dm_alice_dave', dm('dm_alice_dave', 'alice', ['alice', 'dave']));
  await adminSet('conversations/group_1', group('alice', ['alice', 'bob', 'carol'], ['alice']));

  await adminSet('conversations/dm_alice_bob/messages/seed1', {
    senderId: 'alice',
    type: 'text',
    text: 'Hello Bob',
    reactions: {},
    createdAt: fixed(),
  });
  await adminSet('conversations/dm_alice_bob/messages/for_reactions', {
    senderId: 'alice',
    type: 'text',
    text: 'React to me',
    reactions: {},
    createdAt: fixed(),
  });
  await adminSet('conversations/dm_alice_bob/messages/for_edit', {
    senderId: 'alice',
    type: 'text',
    text: 'Original text',
    reactions: {},
    createdAt: fixed(),
  });
  await adminSet('conversations/dm_alice_bob/messages/for_delete', {
    senderId: 'alice',
    type: 'image',
    text: 'with photo',
    mediaUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/chatMedia%2Fa%2Fb%2Fc.png?alt=media&token=1',
    storagePath: 'chatMedia/dm_alice_bob/alice/photo.png',
    fileName: 'photo.png',
    fileSize: 1234,
    mimeType: 'image/png',
    reactions: {},
    createdAt: fixed(),
  });
  await adminSet('conversations/group_1/messages/gmsg', {
    senderId: 'bob',
    type: 'text',
    text: 'Group message',
    reactions: {},
    createdAt: fixed(),
  });

  // Block relationships for tests (alice blocked dave; carol blocked bob).
  await adminSet('users/alice/blocked/dave', { uid: 'dave', blockedAt: fixed() });
  await adminSet('users/carol/blocked/bob', { uid: 'bob', blockedAt: fixed() });

  // Legacy data
  await adminSet('messages/legacy1', { name: 'alice', text: 'Legacy hello' });
  await adminSet('fcmTokens/legacy-token', { token: 'legacy-token' });

  // Existing report for admin-read tests
  await adminSet('reports/r1', {
    reporterId: 'bob', targetType: 'user', targetId: 'spammer', reason: 'spam', details: '',
    status: 'open', createdAt: fixed(),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function run() {
  // --- Users / profiles -----------------------------------------------------
  assert('user: signed-in can read another profile', await readAs('alice', 'users/bob'), 200);
  assert('user: unauthenticated cannot read profiles', await readAs(null, 'users/bob'), 403);
  assert('user: unauthenticated (no token) cannot read profiles', await readAs(null, 'users/bob'), 403);

  assert('user: owner creates own profile with request time', await asUser('erin', 'users/erin', {
    ...P('erin', 'Erin', { username: 'erin' }),
    createdAt: TS,
    updatedAt: TS,
  }, { exists: false }), 200);
  assert('user: cannot create profile for somebody else', await asUser('bob', 'users/frank', {
    ...P('frank', 'Frank', { username: 'frank' }), createdAt: TS, updatedAt: TS,
  }, { exists: false }), 403);
  assert('user: create with fixed (non-request) createdAt denied', await asUser('frank', 'users/frank', {
    ...P('frank', 'Frank', { username: 'frank' }),
  }, { exists: false }), 403);
  assert('user: create without privacy keys denied', await asUser('frank', 'users/frank', {
    ...P('frank', 'Frank', { username: 'frank' }),
    privacy: { showOnline: true, showLastSeen: true },
    createdAt: TS, updatedAt: TS,
  }, { exists: false }), 403);
  assert('user: create with invalid username denied', await asUser('frank', 'users/frank', {
    ...P('frank', 'Frank', { username: 'Frank!' }), createdAt: TS, updatedAt: TS,
  }, { exists: false }), 403);
  assert('user: create with extra field denied', await asUser('frank', 'users/frank', {
    ...P('frank', 'Frank', { username: 'frank' }), role: 'admin', createdAt: TS, updatedAt: TS,
  }, { exists: false }), 403);

  const bobDoc = await adminGet('users/bob');
  const bobModel = decodeFields(bobDoc.fields);
  assert('user: owner updates own profile', await asUser('bob', 'users/bob', {
    ...bobModel, displayName: 'Bobby', updatedAt: TS,
  }), 200);
  assert('user: update with stale updatedAt denied', await asUser('bob', 'users/bob', {
    ...bobModel, displayName: 'Bobby', updatedAt: fixed(),
  }), 403);
  assert('user: update adding extra key denied', await asUser('bob', 'users/bob', {
    ...bobModel, displayName: 'Bobby', role: 'admin', updatedAt: TS,
  }), 403);
  assert('user: update changing uid denied', await asUser('bob', 'users/bob', {
    ...bobModel, uid: 'alice', updatedAt: TS,
  }), 403);
  assert('user: other user cannot update profile', await asUser('carol', 'users/bob', {
    ...bobModel, displayName: 'Hacked', updatedAt: TS,
  }), 403);
  assert('user: profile delete denied even for owner', await deleteAs('bob', 'users/bob'), 403);

  // --- Owner-only subcollections -------------------------------------------
  assert('contacts: owner writes own contact', await asUser('alice', 'users/alice/contacts/bob', {
    uid: 'bob', addedAt: fixed(),
  }, { exists: false }), 200);
  assert('contacts: other user cannot write contact', await asUser('bob', 'users/alice/contacts/carol', {
    uid: 'carol', addedAt: fixed(),
  }, { exists: false }), 403);
  assert('contacts: other user cannot read contacts', await readAs('bob', 'users/alice/contacts/bob'), 403);
  assert('prefs: owner writes own pref', await asUser('alice', 'users/alice/prefs/dm_alice_bob', {
    muted: true, hidden: false, updatedAt: fixed(),
  }, { exists: false }), 200);
  assert('prefs: other user cannot write pref', await asUser('bob', 'users/alice/prefs/dm_alice_bob', {
    muted: false,
  }), 403);
  assert('blocked: owner writes own block', await asUser('alice', 'users/alice/blocked/erin', {
    uid: 'erin', blockedAt: fixed(),
  }, { exists: false }), 200);
  assert('blocked: other user cannot read blocks', await readAs('bob', 'users/alice/blocked/dave'), 403);
  assert('blocked: other user cannot write blocks', await asUser('bob', 'users/alice/blocked/erin', {
    uid: 'erin',
  }), 403);

  // --- Usernames -------------------------------------------------------------
  assert('usernames: signed-in user reserves free username', await asUser('bob', 'usernames/newuser', {
    uid: 'bob', username: 'newuser', createdAt: TS,
  }, { exists: false }), 200);
  assert('usernames: cannot reserve for another uid', await asUser('bob', 'usernames/othername', {
    uid: 'carol', username: 'othername', createdAt: TS,
  }, { exists: false }), 403);
  assert('usernames: invalid handle rejected', await asUser('bob', 'usernames/ab', {
    uid: 'bob', username: 'ab', createdAt: TS,
  }, { exists: false }), 403);
  assert('usernames: cannot overwrite existing reservation', await asUser('carol', 'usernames/newuser', {
    uid: 'carol', username: 'newuser', createdAt: TS,
  }), 403);
  assert('usernames: owner can release own username', await deleteAs('bob', 'usernames/newuser'), 200);
  await asUser('alice', 'usernames/alice-taken', { uid: 'alice', username: 'alice-taken', createdAt: TS }, { exists: false });
  assert('usernames: cannot release another user reservation', await deleteAs('bob', 'usernames/alice-taken'), 403);
  assert('usernames: signed-out cannot read', await readAs(null, 'usernames/alice-taken'), 403);

  // --- FCM tokens ------------------------------------------------------------
  assert('tokens: owner writes own token', await asUser('alice', 'users/alice/tokens/tok1', {
    token: 'tok1', createdAt: TS, platform: 'web',
  }, { exists: false }), 200);
  assert('tokens: token id mismatch denied', await asUser('alice', 'users/alice/tokens/tok2', {
    token: 'different', createdAt: TS, platform: 'web',
  }, { exists: false }), 403);
  assert('tokens: extra field denied', await asUser('alice', 'users/alice/tokens/tok3', {
    token: 'tok3', createdAt: TS, platform: 'web', extra: true,
  }, { exists: false }), 403);
  assert('tokens: other user cannot write token', await asUser('bob', 'users/alice/tokens/tok4', {
    token: 'tok4', createdAt: TS, platform: 'web',
  }, { exists: false }), 403);
  assert('tokens: nobody can read tokens via client rules', await readAs('alice', 'users/alice/tokens/tok1'), 403);
  assert('tokens: owner deletes own token', await deleteAs('alice', 'users/alice/tokens/tok1'), 200);

  // --- Conversations: create --------------------------------------------------
  const aliceDoc = decodeFields((await adminGet('users/alice')).fields);
  void aliceDoc;

  assert('conversation: dm create valid', await asUser('dave', 'conversations/dm_dave_erin', dm('dave', 'dave', ['dave', 'erin'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 200);
  assert('conversation: dm with blocked pair denied (alice created dm with dave)', await asUser('alice', 'conversations/dm_alice_dave2', dm('alice', 'alice', ['alice', 'dave'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: dm where other user blocked creator denied (carol -> bob)', await asUser('carol', 'conversations/dm_bob_carol2', dm('carol', 'carol', ['bob', 'carol'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: dm create by non-member creator denied', await asUser('erin', 'conversations/dm_x_y', dm('dm_x_y', 'dave', ['dave', 'erin'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: dm with 3 members denied', await asUser('erin', 'conversations/dm_3way', dm('erin', 'erin', ['dave', 'erin', 'frank'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: dm with adminIds denied', await asUser('erin', 'conversations/dm_admin', dm('erin', 'erin', ['dave', 'erin'], {
    adminIds: ['erin'], createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: dm with extra field denied', await asUser('erin', 'conversations/dm_extra', dm('erin', 'erin', ['dave', 'erin'], {
    createdAt: TS, updatedAt: TS, secret: true,
  }), { exists: false }), 403);
  assert('conversation: group create valid', await asUser('alice', 'conversations/group_new', group('alice', ['alice', 'dave'], ['alice'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 200);
  assert('conversation: group create where creator not admin denied', await asUser('alice', 'conversations/group_bad', group('alice', ['alice', 'dave'], ['dave'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: group create with admin not in members denied', await asUser('alice', 'conversations/group_bad2', group('alice', ['alice', 'dave'], ['alice', 'erin'], {
    createdAt: TS, updatedAt: TS,
  }), { exists: false }), 403);
  assert('conversation: group create missing adminIds denied', await asUser('alice', 'conversations/group_bad3', {
    type: 'group', name: 'X', createdBy: 'alice', memberIds: ['alice', 'dave'], createdAt: TS, updatedAt: TS,
  }, { exists: false }), 403);
  assert('conversation: cannot create invalid type', await asUser('alice', 'conversations/channel_x', {
    ...group('alice', ['alice', 'dave'], ['alice'], { createdAt: TS, updatedAt: TS }), type: 'channel',
  }, { exists: false }), 403);

  // --- Conversations: read / update -------------------------------------------
  assert('conversation: member can read DM', await readAs('bob', 'conversations/dm_alice_bob'), 200);
  assert('conversation: non-member cannot read DM', await readAs('carol', 'conversations/dm_alice_bob'), 403);
  assert('conversation: group member can read group', await readAs('carol', 'conversations/group_1'), 200);
  assert('conversation: signed-out cannot read conversation', await readAs(null, 'conversations/dm_alice_bob'), 403);
  assert('conversation: signed-in can check a missing conversation before creating it', await readAs('dave', 'conversations/dm_does_not_exist'), 404);
  assert('conversation: signed-out cannot check a missing conversation', await readAs(null, 'conversations/dm_does_not_exist'), 403);

  const dmBob = await adminGet('conversations/dm_alice_bob');
  const dmBobModel = decodeFields(dmBob.fields);
  assert('conversation: member routine update (receipts, preview, unread) allowed', await asUser('bob', 'conversations/dm_alice_bob', {
    ...dmBobModel,
    unread: { bob: 0 },
    lastRead: { bob: TS },
    lastDelivered: { bob: TS },
    updatedAt: TS,
    lastMessage: { id: 'seed1', text: 'Hello', senderId: 'alice', senderName: 'Alice', type: 'text', at: fixed() },
  }), 200);
  assert('conversation: member cannot write arbitrary field', await asUser('bob', 'conversations/dm_alice_bob', {
    ...dmBobModel, secret: 'nope', updatedAt: TS,
  }), 403);
  assert('conversation: member cannot change type', await asUser('bob', 'conversations/dm_alice_bob', {
    ...dmBobModel, type: 'group', updatedAt: TS,
  }), 403);
  assert('conversation: non-member cannot update conversation', await asUser('carol', 'conversations/dm_alice_bob', {
    ...dmBobModel, unread: {}, updatedAt: TS,
  }), 403);

  const g1 = decodeFields((await adminGet('conversations/group_1')).fields);
  assert('conversation: non-admin member cannot rename group', await asUser('bob', 'conversations/group_1', {
    ...g1, name: 'Hijacked', updatedAt: TS,
  }), 403);
  assert('conversation: non-admin member cannot add members', await asUser('bob', 'conversations/group_1', {
    ...g1, memberIds: ['alice', 'bob', 'carol', 'dave'], updatedAt: TS,
  }), 403);
  assert('conversation: admin can rename/describe group', await asUser('alice', 'conversations/group_1', {
    ...g1, name: 'Renamed Group', description: 'New description', updatedAt: TS,
  }), 200);
  const g1b = decodeFields((await adminGet('conversations/group_1')).fields);
  assert('conversation: admin can add member', await asUser('alice', 'conversations/group_1', {
    ...g1b, memberIds: ['alice', 'bob', 'carol', 'dave'], updatedAt: TS,
  }), 200);
  const g1c = decodeFields((await adminGet('conversations/group_1')).fields);
  assert('conversation: admin can remove member and their admin role', await asUser('alice', 'conversations/group_1', {
    ...g1c, memberIds: ['alice', 'bob', 'carol'], adminIds: ['alice'], updatedAt: TS,
  }), 200);
  assert('conversation: admin cannot set adminIds to a non-member', await asUser('alice', 'conversations/group_1', {
    ...g1, memberIds: ['alice', 'bob', 'carol'], adminIds: ['alice', 'dave'], updatedAt: TS,
  }), 403);
  assert('conversation: admin cannot rename to empty name', await asUser('alice', 'conversations/group_1', {
    ...g1, name: '', updatedAt: TS,
  }), 403);
  assert('conversation: admin cannot update photoURL with non-string', await asUser('alice', 'conversations/group_1', {
    ...g1, photoURL: 123, updatedAt: TS,
  }), 403);
  const g1c2 = decodeFields((await adminGet('conversations/group_1')).fields);
  assert('conversation: member can leave group removing only self', await asUser('carol', 'conversations/group_1', {
    ...g1c2, name: 'Renamed Group', memberIds: ['alice', 'bob'], adminIds: ['alice'], updatedAt: TS,
  }), 200);
  const g1c3 = decodeFields((await adminGet('conversations/group_1')).fields);
  const g1d = decodeFields((await adminGet('conversations/group_1')).fields);
  assert('conversation: member leave cannot remove other members', await asUser('bob', 'conversations/group_1', {
    ...g1d, memberIds: ['bob'], adminIds: ['alice'], updatedAt: TS,
  }), 403);
  assert('conversation: member leave cannot drop other admins', await asUser('bob', 'conversations/group_1', {
    ...g1d, memberIds: ['alice'], adminIds: [], updatedAt: TS,
  }), 403);
  assert('conversation: admin can promote a member', await asUser('alice', 'conversations/group_1', {
    ...g1d, adminIds: ['alice', 'bob'], updatedAt: TS,
  }), 200);
  assert('conversation: promote requires memberIds.hasAll(adminIds)', await asUser('alice', 'conversations/group_1', {
    ...g1d, adminIds: ['alice', 'carol'], updatedAt: TS,
  }), 403);
  assert('conversation: delete denied even for creator/admin', await deleteAs('alice', 'conversations/group_1'), 403);

  // --- Messages: create --------------------------------------------------------
  const baseMsg = (extra = {}) => ({
    senderId: 'bob', type: 'text', text: 'Hi Alice', reactions: {}, createdAt: TS, ...extra,
  });
  assert('message: member can send text message', await asUser('bob', 'conversations/dm_alice_bob/messages/m_ok', baseMsg(), { exists: false }), 200);
  assert('message: non-member cannot send message', await asUser('carol', 'conversations/dm_alice_bob/messages/m_carol', baseMsg({ senderId: 'carol' }), { exists: false }), 403);
  assert('message: senderId spoofing denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_spoof', baseMsg({ senderId: 'alice' }), { exists: false }), 403);
  assert('message: empty text denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_empty', baseMsg({ text: '' }), { exists: false }), 403);
  assert('message: >4000 chars denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_long', baseMsg({ text: 'x'.repeat(4001) }), { exists: false }), 403);
  assert('message: 4000 chars allowed', await asUser('bob', 'conversations/dm_alice_bob/messages/m_4000', baseMsg({ text: 'x'.repeat(4000) }), { exists: false }), 200);
  assert('message: client createdAt fixed value denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_oldts', baseMsg({ createdAt: fixed() }), { exists: false }), 403);
  assert('message: invalid type denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_type', baseMsg({ type: 'sticker' }), { exists: false }), 403);
  assert('message: create with editedAt/deleted flags denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_preseted', baseMsg({ editedAt: fixed() }), { exists: false }), 403);
  assert('message: file missing media fields denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_file_bad', {
    senderId: 'bob', type: 'file', fileName: 'a.pdf', reactions: {}, createdAt: TS,
  }, { exists: false }), 403);
  assert('message: file with non-https mediaUrl denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_file_bad2', {
    senderId: 'bob', type: 'file', fileName: 'a.pdf', mediaUrl: 'http://insecure.example/a.pdf', storagePath: 'chatMedia/dm_alice_bob/bob/a.pdf', reactions: {}, createdAt: TS,
  }, { exists: false }), 403);
  assert('message: file outside chatMedia storagePath denied', await asUser('bob', 'conversations/dm_alice_bob/messages/m_file_bad3', {
    senderId: 'bob', type: 'file', fileName: 'a.pdf', mediaUrl: 'https://example.com/a.pdf', storagePath: 'avatars/bob/a.pdf', reactions: {}, createdAt: TS,
  }, { exists: false }), 403);
  assert('message: valid file message allowed', await asUser('bob', 'conversations/dm_alice_bob/messages/m_file_ok', {
    senderId: 'bob', type: 'file', fileName: 'report.pdf', fileSize: 100, mimeType: 'application/pdf',
    mediaUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/x?alt=media&token=1',
    storagePath: 'chatMedia/dm_alice_bob/bob/report.pdf', reactions: {}, createdAt: TS,
  }, { exists: false }), 200);
  assert('message: valid audio message allowed', await asUser('bob', 'conversations/dm_alice_bob/messages/m_audio_ok', {
    senderId: 'bob', type: 'audio', durationMs: 3000,
    mediaUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/x?alt=media&token=1',
    storagePath: 'chatMedia/dm_alice_bob/bob/voice.webm', reactions: {}, createdAt: TS,
  }, { exists: false }), 200);
  assert('message: blocked pair cannot exchange DM messages (dave sends)', await asUser('dave', 'conversations/dm_alice_dave/messages/m_dave', baseMsg({ senderId: 'dave' }), { exists: false }), 403);
  assert('message: blocked pair cannot exchange DM messages (alice sends to dave)', await asUser('alice', 'conversations/dm_alice_dave/messages/m_alice_d', baseMsg({ senderId: 'alice' }), { exists: false }), 403);
  assert('message: group member can send even if blocked by another member (carol in group_1, bob blocked by carol)', await asUser('bob', 'conversations/group_1/messages/m_group_ok', baseMsg({ senderId: 'bob', text: 'In group' }), { exists: false }), 200);
  assert('message: non-member cannot send to group', await asUser('dave', 'conversations/group_1/messages/m_group_bad', baseMsg({ senderId: 'dave' }), { exists: false }), 403);

  // --- Messages: read / update / delete ---------------------------------------
  assert('message: member can read messages', await readAs('bob', 'conversations/dm_alice_bob/messages/seed1'), 200);
  assert('message: non-member cannot read messages', await readAs('carol', 'conversations/dm_alice_bob/messages/seed1'), 403);
  assert('message: signed-out cannot read messages', await readAs(null, 'conversations/dm_alice_bob/messages/seed1'), 403);

  const editDoc = decodeFields((await adminGet('conversations/dm_alice_bob/messages/for_edit')).fields);
  assert('message: sender can edit text', await asUser('alice', 'conversations/dm_alice_bob/messages/for_edit', {
    ...editDoc, text: 'Edited text', editedAt: TS,
  }), 200);
  const editedDoc = decodeFields((await adminGet('conversations/dm_alice_bob/messages/for_edit')).fields);
  assert('message: non-sender cannot edit text', await asUser('bob', 'conversations/dm_alice_bob/messages/for_edit', {
    ...editedDoc, text: 'Bob was here', editedAt: TS,
  }), 403);
  assert('message: edit with stale editedAt denied', await asUser('alice', 'conversations/dm_alice_bob/messages/for_edit', {
    ...editedDoc, text: 'Again', editedAt: fixed(),
  }), 403);
  assert('message: edit to empty text denied', await asUser('alice', 'conversations/dm_alice_bob/messages/for_edit', {
    ...editedDoc, text: '', editedAt: TS,
  }), 403);
  assert('message: edit also changing senderId denied', await asUser('alice', 'conversations/dm_alice_bob/messages/for_edit', {
    ...editedDoc, senderId: 'bob', text: 'Nope', editedAt: TS,
  }), 403);

  const reactDoc = decodeFields((await adminGet('conversations/dm_alice_bob/messages/for_reactions')).fields);
  assert('message: any member can add reaction', await asUser('bob', 'conversations/dm_alice_bob/messages/for_reactions', {
    ...reactDoc, reactions: { bob: '👍' },
  }), 200);
  assert('message: reaction value must be a map', await asUser('bob', 'conversations/dm_alice_bob/messages/for_reactions', {
    ...reactDoc, reactions: '👍',
  }), 403);
  assert('message: non-member cannot react', await asUser('carol', 'conversations/dm_alice_bob/messages/for_reactions', {
    ...reactDoc, reactions: { carol: '👍' },
  }), 403);
  assert('message: reaction update cannot also edit text', await asUser('alice', 'conversations/dm_alice_bob/messages/for_reactions', {
    ...reactDoc, reactions: { alice: '❤️' }, text: 'changed',
  }), 403);

  const delDoc = decodeFields((await adminGet('conversations/dm_alice_bob/messages/for_delete')).fields);
  assert('message: non-sender cannot delete for everyone', await asUser('bob', 'conversations/dm_alice_bob/messages/for_delete', {
    senderId: 'alice', type: 'image', text: '', reactions: {}, createdAt: fixed(),
    deletedForEveryone: true, deletedAt: TS,
  }), 403);
  assert('message: sender can delete for everyone (tombstone, media cleared)', await asUser('alice', 'conversations/dm_alice_bob/messages/for_delete', {
    senderId: 'alice', type: 'image', text: '', reactions: {}, createdAt: fixed(),
    deletedForEveryone: true, deletedAt: TS,
  }), 200);
  const tomb = decodeFields((await adminGet('conversations/dm_alice_bob/messages/for_delete')).fields);
  assert('message: cannot edit a tombstoned message', await asUser('alice', 'conversations/dm_alice_bob/messages/for_delete', {
    ...tomb, text: 'Back from the dead', editedAt: TS,
  }), 403);
  assert('message: sender cannot hard-delete message', await deleteAs('alice', 'conversations/dm_alice_bob/messages/for_delete'), 403);
  assert('message: hard delete by non-sender denied', await deleteAs('bob', 'conversations/dm_alice_bob/messages/seed1'), 403);

  // --- Reports -------------------------------------------------------------------
  const report = (extra = {}) => ({
    reporterId: 'bob', targetType: 'user', targetId: 'spammer', reason: 'spam', details: 'Selling fake stuff',
    status: 'open', createdAt: TS, ...extra,
  });
  assert('report: signed-in user can file report', await asUser('bob', 'reports/rep_ok', report(), { exists: false }), 200);
  assert('report: reporterId spoofing denied', await asUser('bob', 'reports/rep_spoof', report({ reporterId: 'alice' }), { exists: false }), 403);
  assert('report: invalid reason denied', await asUser('bob', 'reports/rep_reason', report({ reason: 'boring' }), { exists: false }), 403);
  assert('report: non-open status denied', await asUser('bob', 'reports/rep_status', report({ status: 'resolved' }), { exists: false }), 403);
  assert('report: message target allowed', await asUser('bob', 'reports/rep_msg', report({ targetType: 'message', targetId: 'dm_alice_bob/seed1' }), { exists: false }), 200);
  assert('report: details > 500 chars denied', await asUser('bob', 'reports/rep_long', report({ details: 'x'.repeat(501) }), { exists: false }), 403);
  assert('report: regular user cannot read reports', await readAs('bob', 'reports/r1'), 403);
  assert('report: regular user cannot update reports', await asUser('bob', 'reports/r1', {
    reporterId: 'bob', targetType: 'user', targetId: 'spammer', reason: 'spam', details: '', status: 'resolved', createdAt: fixed(),
  }), 403);
  assert('report: admin claim can read reports', await readAs({ uid: 'admin1', claims: { admin: true } }, 'reports/r1'), 200);
  assert('report: admin claim can update reports', await asUser({ uid: 'admin1', claims: { admin: true } }, 'reports/r1', {
    reporterId: 'bob', targetType: 'user', targetId: 'spammer', reason: 'spam', details: '', status: 'resolved', createdAt: fixed(),
  }), 200);
  assert('report: admin string "true" claim not treated as admin', await readAs({ uid: 'admin2', claims: { admin: 'true' } }, 'reports/r1'), 403);

  // --- Legacy codelab rules -------------------------------------------------------
  assert('legacy messages: public read preserved', await readAs(null, 'messages/legacy1'), 200);
  assert('legacy messages: signed-in create with matching token name allowed', await asUser('alice', 'messages/legacy_new', {
    name: 'alice', text: 'Hello legacy',
  }, { exists: false }), 200);
  assert('legacy messages: name mismatch denied', await asUser('alice', 'messages/legacy_bad', {
    name: 'bob', text: 'Spoof', createdAt: 0,
  }, { exists: false }), 403);
  assert('legacy messages: unauthenticated create denied', await asUser(null, 'messages/legacy_anon', {
    name: 'alice', text: 'Anon',
  }, { exists: false }), 403);
  assert('legacy messages: text > 300 denied', await asUser('alice', 'messages/legacy_long', {
    name: 'alice', text: 'x'.repeat(301),
  }, { exists: false }), 403);
  assert('legacy messages: hard delete denied', await deleteAs('alice', 'messages/legacy1'), 403);
  assert('legacy fcmTokens: public read denied', await readAs(null, 'fcmTokens/legacy-token'), 403);
  assert('legacy fcmTokens: unauthenticated write denied', await asUser(null, 'fcmTokens/anon-token', { token: 'anon-token' }, { exists: false }), 403);
  assert('legacy fcmTokens: signed-in write allowed', await asUser('bob', 'fcmTokens/bob-token', { token: 'bob-token' }, { exists: false }), 200);
}

(async () => {
  try {
    await seed();
    await run();
  } catch (err) {
    console.error('Test harness error:', err);
    process.exitCode = 2;
    return;
  }
  console.log(`\nFirestore rules tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log(failures.join('\n'));
    process.exitCode = 1;
  }
})();
