# MeChat254 — Data Model

Production schema lives under the `web/` app (Firebase project `mechat254`). All timestamps are Firestore `Timestamp`s written as `serverTimestamp()` unless noted.

## Firestore

### `users/{uid}` (public profile, readable by signed-in users, writable only by owner)

```jsonc
{
  "uid": "string",                    // must equal auth.uid
  "displayName": "string",            // 1..60 chars
  "displayNameLower": "string",       // displayName.toLowerCase()
  "username": "string",               // lowercase [a-z0-9_]{3,24}
  "usernameLower": "string",          // equals username
  "photoURL": "string",               // https URL or "" (Google photo / uploaded avatar)
  "about": "string",                  // <= 160 chars
  "onboarded": true,                  // false until user completes setup
  "privacy": {
    "showOnline": true,
    "showLastSeen": true,
    "discoverable": true
  },
  "createdAt": "timestamp",
  "updatedAt": "timestamp"
}
```

No email, phone number, or auth provider tokens are stored.

Subcollections (owner-only unless noted):

- `users/{uid}/contacts/{contactUid}` → `{ uid, addedAt }`
- `users/{uid}/blocked/{blockedUid}` → `{ uid, blockedAt }`
- `users/{uid}/prefs/{conversationId}` → `{ pinned?: bool, archived?: bool, muted?: bool, hidden?: bool, hiddenAt?: timestamp, clearedAt?: timestamp, updatedAt?: timestamp }`
- `users/{uid}/tokens/{fcmToken}` → `{ token, createdAt, platform? }` (write owner, read none; functions use Admin SDK)

### `usernames/{usernameLower}` (username reservation, readable by signed-in users)

```jsonc
{ "uid": "owner uid", "username": "lowercase username", "createdAt": "timestamp" }
```

### `reports/{reportId}` (write-only for users; read/update only via Admin SDK or admin custom claim)

```jsonc
{
  "reporterId": "uid",
  "targetType": "user" | "message",
  "targetId": "uid or conversationId/messageId",
  "reason": "spam" | "harassment" | "impersonation" | "other",
  "details": "string <= 500",
  "status": "open",
  "createdAt": "timestamp"
}
```

### `conversations/{conversationId}`

DM id is deterministic: `dm_<sorted uid A>_<sorted uid B>`. Group ids are Firestore auto ids.

```jsonc
{
  "type": "dm" | "group",
  "createdBy": "uid",
  "createdAt": "timestamp",
  "updatedAt": "timestamp",
  "memberIds": ["uid", "..."],        // 2 for DM, 2..50 for group
  "adminIds": ["uid", "..."],         // group admins (subset of memberIds); [] for DM
  "name": "string",                   // group only, <= 80
  "description": "string",            // group only, <= 240
  "photoURL": "string",               // group only
  "lastMessage": {                    // denormalised preview
    "id": "messageId",
    "text": "string <= 140",          // preview or type label
    "senderId": "uid",
    "senderName": "string",
    "type": "text|image|file|audio|video|system",
    "at": "timestamp"
  },
  "unread": { "<uid>": 0 },           // per-member unread counter
  "lastRead": { "<uid>": "timestamp" },      // conversation-level read watermark
  "lastDelivered": { "<uid>": "timestamp" }, // conversation-level delivery watermark
  "pinned": { "<messageId>": { "id": "messageId", "text": "string", "senderName": "string", "type": "text", "at": "timestamp" } }
}
```

Query: `where('memberIds','array-contains', uid).orderBy('updatedAt','desc').limit(50)` → composite index in `firestore.indexes.json`.

### `conversations/{conversationId}/messages/{messageId}`

```jsonc
{
  "senderId": "uid",
  "type": "text" | "image" | "file" | "audio" | "video",
  "text": "string <= 4000",           // caption/text (may be "")
  "mediaUrl": "https://...",          // Storage download URL for attachments
  "storagePath": "chatMedia/{cid}/{uid}/{file}",
  "fileName": "string",
  "fileSize": 12345,
  "mimeType": "image/jpeg",
  "durationMs": 12000,                // voice notes
  "replyTo": { "id": "mid", "text": "snippet", "senderName": "name", "type": "text" },
  "reactions": { "👍": ["uid1","uid2"] },
  "createdAt": "timestamp",
  "editedAt": "timestamp | null",
  "deletedForEveryone": false,
  "deletedAt": "timestamp | null"
}
```

Updates are field-restricted in rules: reactions by any participant; `text`/`editedAt` by sender; `deletedForEveryone` + media field clearing by sender. Hard deletes are disabled. "Delete for me" is stored only on the device (localStorage per user) and is explicitly documented as local.

### Legacy collections (kept working, not weakened)

- `messages/{id}` — old global codelab room (`name`, `text <= 300`, `profilePicUrl`, `imageUrl?`, `storageUri?`, `timestamp`, `moderated?`). Rules unchanged.
- `fcmTokens/{token}` — legacy token store. Rules hardened to require authentication for writes (existing authenticated clients keep working).

## Realtime Database

```jsonc
{
  "status": {
    "<uid>": { "state": "online" | "offline", "lastChanged": 1700000000000 }
  },
  "typing": {
    "<conversationId>": {
      "<uid>": { "at": 1700000000000 }
    }
  }
}
```

- Presence is written by the client via `onValue('.info/connected')` + `onDisconnect().set({state:'offline',...})`.
- Typing entries are throttled to at most ~1 write / 2 s, expire client-side after 6 s (TTL filter), and are removed on send, idle (3 s), conversation switch, and via `onDisconnect().remove()`.
- Privacy (`showOnline`, `showLastSeen`, `discoverable`) is applied in the UI; RTDB rules do not expose anything beyond presence/timestamp to signed-in users.

## Cloud Storage

- `avatars/{uid}/{fileName}` — profile photos, owner write, image < 3 MB, public read.
- `groupAvatars/{conversationId}/{fileName}` — group photo, group admin write, image < 3 MB, public read.
- `chatMedia/{conversationId}/{uid}/{fileName}` — chat attachments, conversation member write, sender folder must equal auth.uid, < 25 MB, image/video/audio/PDF/text/office types, member-only read.
- Legacy `/{userId}/{messageId}/{fileName}` rule preserved (public read, owner-only image < 5 MB write).

## Indexes (`web/firestore.indexes.json`)

1. `conversations`: `memberIds` ARRAY_CONTAINS + `updatedAt` DESC.
