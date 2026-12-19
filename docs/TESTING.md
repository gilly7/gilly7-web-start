# MeChat254 — Testing Report

Last run: 2026-12-19 (first implementation pass)
Environment: Windows, Node v23.11.0, npm 11.14.1, Java 21 (OpenJDK), Firebase CLI 14.2.0 (logged out).

This file records **what was actually executed** and separates it from what still
needs verification on an emulator/live project with real accounts.

---

## 1. Automated checks that passed

### 1.1 Syntax checks

| Target | Command | Result |
| --- | --- | --- |
| 11 new ES modules in `web/public/scripts/` (`app`, `chat`, `directory`, `firebase`, `info-panel`, `media`, `notifications`, `presence`, `social`, `state`, `utils`) | `node --input-type=module --check` on each file | 11/11 pass |
| `web/public/sw.js` | `node --check` | pass |
| `web/public/firebase-messaging-sw.js` | `node --check` | pass |
| `web/functions/index.js` | `node --check` | pass |

The legacy codelab file `web/public/scripts/main.js` is no longer loaded by
`index.html` and was left untouched.

### 1.2 Static wiring audits (custom Node scripts)

- **Import/export graph** across `web/public/scripts/*.js`: every named import
  resolves to an export in the target module — **0 problems**.
- **DOM IDs:** 95 static IDs in `index.html`, 33 IDs created dynamically by JS,
  111 selector references in the 11 new modules — **0 missing IDs**.
- **Icons:** 54 SVG icons defined in `utils.js` `ICONS`, 40 distinct icon names
  referenced in HTML/JS — **0 missing icons**.
- **Service-worker precache list:** all 24 entries in `SHELL_ASSETS` (plus `/`
  itself) exist under `web/public/` (app shell, styles, scripts, icons, manifest).

### 1.3 Cloud Functions

- `npm install --no-audit --no-fund` in `web/functions`: added 338 packages.
  (npm reported deprecation notices only: `eslint@8.57.1` is end-of-life and some
  transitive packages in the Firebase Admin dependency tree are deprecated.)
- `npx eslint index.js`: **0 errors, 0 warnings**.
- `node -e "const f=require('./index.js'); ..."`: module loads with the installed
  `firebase-admin@13` / `firebase-functions@6.6.x`; exports `notifyOnMessage`
  (2nd-gen `onDocumentCreated` trigger, `run` + `__endpoint` present).
- Sending/pruning logic itself was **not** exercised against FCM (no live
  project access); it was verified by code review only.

### 1.4 Firestore security rules — emulator suite

File: `web/tests/rules.test.js` (no external dependencies; uses the Firestore
REST API with unsigned mock JWTs, equivalent to what
`@firebase/rules-unit-testing` does).

Result: **125 passed, 0 failed.**

Why the emulator was started directly: the installed `firebase-tools@14.2.0`
expects Firestore emulator **v1.19.8**, while this machine only had
`cloud-firestore-emulator-v1.22.0.jar` cached; `firebase emulators:exec` tried to
download the older emulator and stalled on the network. The cached 1.22.0 jar
runs the same rules engine standalone.

How to reproduce (from `web/`):

```powershell
$jar = "$env:USERPROFILE\.cache\firebase\emulators\cloud-firestore-emulator-v1.22.0.jar"
$p = Start-Process java -ArgumentList @("-jar", "`"$jar`"", "--rules=`"$PWD\firestore.rules`"", "--port=8080", "--project_id=demo-mechat254", "--single_project_mode") -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 8
$env:FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080"
$env:GCLOUD_PROJECT = "demo-mechat254"
node tests/rules.test.js
Stop-Process -Id $p.Id
```

(Start the emulator fresh before each run — it keeps state in memory.)

Coverage highlights:

- **Profiles (`users/{uid}`):** owner create/update allowed; unauthenticated and
  other-user reads/writes denied; create/update require request-time
  timestamps, exact field allow-list, valid privacy map, valid username handle;
  changing `uid` or adding fields (e.g. `role`) denied; delete denied.
- **Owner subcollections (`contacts`, `prefs`, `blocked`):** only the owner can
  read/write.
- **Username reservations (`usernames/{name}`):** reserve free handle allowed,
  reserving for someone else denied, invalid handles denied, overwrite denied,
  release only by owner, signed-out read denied.
- **FCM tokens (`users/{uid}/tokens/{token}`):** owner create with exact keys and
  matching token id; mismatched id / extra fields / other users denied; client
  reads denied even for the owner; owner delete allowed.
- **Conversations:** DM create (valid), DM create with blocked pair denied in
  both directions, creator must be a member (`createdBy == auth.uid`), exactly
  two members, empty `adminIds`, no extra fields; group create requires creator
  as admin and every admin in `memberIds`; invalid types denied; non-member
  reads denied; member routine updates (receipts/preview/unread) allowed;
  arbitrary fields/type changes denied; non-admin rename/add-member denied;
  admin rename/description/add/remove/promote allowed; admin cannot name a
  non-member as admin, use empty name, or set non-string `photoURL`; member
  self-leave allowed only when removing only themselves (and not dropping other
  admins); deleting conversations denied.
- **Messages:** member create allowed for text/file/audio with valid media URL
  (`https://`) and `chatMedia/` storage path; non-member, spoofed `senderId`,
  empty/over-4000-char text, invalid type, client-supplied `createdAt`,
  pre-set `editedAt`/`deletedAt`, missing or insecure media fields denied;
  blocked DM pairs cannot create messages in either direction (group messages
  still allowed); non-member reads denied; sender edit allowed only with
  `editedAt == request.time` and non-empty text; non-sender edit denied; edits
  after tombstone denied; reactions allowed for any member (map only, reactions
  cannot be combined with other changes); delete-for-everyone only by sender
  and only as a tombstone (text empty, deletedForEveryone true, deletedAt
  request time, media fields cleared); hard deletes denied.
- **Reports:** valid report create allowed; spoofed reporter, invalid reason,
  non-open status, over-long details, bad target type denied; regular users
  cannot read/update; custom claim `admin == true` can read/update (string
  `"true"` is not accepted).
- **Legacy codelab data:** global `messages` remain publicly readable; signed-in
  create allowed only with token name matching `name` and text ≤ 300 chars;
  unauthenticated create and deletes denied; `fcmTokens` reads denied and writes
  require authentication.

Rule fixes discovered by the tests and applied during this pass:

- Message create now rejects pre-set `editedAt` (unless equal to request.time)
  and any `deletedAt`, closing a small metadata-spoofing gap.
- (Client-side, found in review) Storage uploads for files whose browser MIME
  type is empty or `application/x-zip-compressed` / `application/rtf` now use a
  MIME type derived from the extension (`media.js` `documentContentType`) and
  `storage.rules` accepts `application/x-zip-compressed`, `application/rtf`,
  `text/rtf`, `application/x-rtf`.

---

## 2. NOT verified in this environment (honest gaps)

| Area | Status | Why / what is needed |
| --- | --- | --- |
| Storage rules emulator suite | **Not run** | Could not launch the Storage emulator with its Firestore cross-service lookup here (Firebase CLI stalled downloading the old emulator versions). Rules were reviewed manually against every client upload path; an emulator test suite should be added. |
| Realtime Database rules tests | **Not run** | Auth/RTDB emulators were not available offline. Presence/typing rules reviewed manually. |
| Browser E2E (login → chat → upload → calls in UI) | **Not run** | `www.gstatic.com` (source of the Firebase JS SDKs) timed out from this machine, so the app cannot boot in a browser here. No Playwright installed. |
| Real multi-account testing | **Not done** | Requires the live project and at least two Google accounts (or Auth emulator + seeded users). |
| Live rules/index/function deployment | **Not done** | Firebase CLI session on this machine is expired (`firebase login --reauth`). |
| FCM push delivery end-to-end | **Not done** | Needs deployed function + hosting, a public VAPID key in `/mechat-config.json`, HTTPS origin, and a real browser granting notification permission. |
| App Check | **Not implemented/tested** | Needs reCAPTCHA Enterprise site key from Firebase Console. |
| Accessibility audit / screen reader / mobile devices | **Not done** | Only responsive CSS + ARIA attributes were authored; no device/screen-reader pass. |
| Offline/reconnect behaviour in a browser | **Not done** | Firestore persistent cache + network banner implemented; requires browser testing (DevTools offline). |

The rules suite and static checks do **not** replace end-to-end verification.
A feature is only fully verified once the checklist below has been executed
against emulators or staging with multiple accounts.

---

## 3. Manual / staging test checklist (next step)

1. `firebase login --reauth`, `firebase use mechat254`.
2. Deploy rules/indexes first: `firebase deploy --only firestore:rules,firestore:indexes,storage,database`.
3. Deploy functions and hosting: `firebase deploy --only functions,hosting`.
4. Create `/mechat-config.json` in `web/public/` (or serve it) containing the
   public Web Push certificate key: `{ "messagingVapidKey": "..." }` and deploy hosting.
5. Two real Google accounts (A and B), desktop Chrome + Android Chrome:
   - A searches B by @username, opens DM, sends text; B receives in real time.
   - A uploads image, PDF, empty-MIME file (e.g. `.rtf`/`.zip`), voice note;
     B can open/download/play each; non-member C cannot open media URLs.
   - Replies, edits, reactions, delete-for-me vs delete-for-everyone, forward,
     pin, search, load older messages.
   - Typing indicator appears and stops; presence + last seen respect privacy
     toggles; unread badges and read receipts clear appropriately.
   - Group: create, rename, description, photo, add member, remove member,
     promote/demote, leave; verify non-admin cannot manage.
   - Block: A blocks B → DM list/inputs disabled; B cannot send in old DM;
     unblock restores; report user/message writes a report doc.
   - Notifications: Settings → Enable (permission prompt only then), receive
     push while tab is in background, click focuses tab and opens chat; mute a
     conversation and confirm no push; disable removes the token.
   - PWA: install prompt works on Android/desktop Chrome; airplane mode shows
     cached shell and cached conversations; reconnect recovers.
   - Sign out clears unread state, stops presence, removes FCM token.
6. Admin: set `admin: true` custom claim on a test user, confirm `reports` can
   be read via admin SDK/console; build the admin UI separately.
