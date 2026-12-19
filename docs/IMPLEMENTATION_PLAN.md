# MeChat254 — Implementation Plan

This plan follows the phase order in the product brief. It is tracked incrementally and updated as work lands. The production target is `web/` (the folder that matches the live `mechat254.web.app` deployment). Older codelab folders (`web-start/`, `performance-monitoring*/`, `cloud-functions*/`, `cloud-functions-angular*/`) are left intact as reference/legacy unless stated.

## Phase 1 — Audit and modernisation

- [x] Audit source code and live deployment (`docs/AUDIT.md`).
- [x] Document existing functionality, bugs, and risks.
- [x] Modernise Firebase JS SDK 8.6 → modular v11:
  - [x] ES-module Firebase layer reading Hosting `/__/firebase/init.json` (no hardcoded keys, no admin credentials).
  - [x] Auth, Firestore (persistent local cache), Storage, Realtime Database, Performance Monitoring.
  - [x] Modular Cloud Messaging (token requested only from Settings; requires public VAPID key file `/mechat-config.json`).
  - [x] Upgrade `firebase-messaging-sw.js` / `sw.js` to SDK 11 compat via Hosting reserved URLs; single service worker handles app-shell caching and background push.
  - [ ] App Check (needs reCAPTCHA Enterprise site key from Firebase Console; documented).
- [x] Upgrade Cloud Functions:
  - [x] Node 22 runtime engine, `firebase-functions` ^6.6.0 (2nd gen), `firebase-admin` ^13.0.0 in `web/functions`; `npm install` and `eslint` pass.
  - [x] `notifyOnMessage` Firestore trigger replacing codelab `sendNotifications` (data-only web push, mute prefs, token pruning).
  - [x] Legacy `cloud-functions/` and `cloud-functions-angular/` kept untouched (codelab demos).
- [x] Replace MDL with custom MeChat254 design system:
  - [x] Dark navy/charcoal foundation with electric teal accent, light and dark themes (system-aware, persisted).
  - [x] Custom CSS tokens, focus states, reduced-motion support, responsive desktop + mobile layouts.
  - [x] New app shell: sidebar navigation (Chats / People / Settings), main conversation workspace, contextual info panel, mobile full-screen chat + bottom navigation.
- [x] Rebrand product identity: title, manifest, icons (192/512/maskable), meta/theme colors, empty/loading/error states.
- [x] Authentication and profiles:
  - [x] Google popup sign-in preserved; profile bootstrap on first sign-in.
  - [x] `users/{uid}` profile: display name, unique username (reservation collection `usernames`), photo (uploadable, compressed), about, created date; email never stored.
  - [x] Profile editor modal + onboarding prompt.
  - [x] Privacy settings (`showOnline`, `showLastSeen`, `discoverable`).
  - [x] Realtime presence via RTDB `status/{uid}` + `onDisconnect`; last-seen display.
- [x] PWA foundation: manifest, icons, installable, service worker app-shell cache, offline fallback, network status banner; private data never cached by SW.

## Phase 2 — Messaging foundation

- [x] One-to-one conversations (`conversations/{cid}` deterministic DM id, real-time list).
- [x] User search by username or display name (debounced prefix queries) and start chat.
- [x] Chat UI: message bubbles, sender avatars, timestamps, date separators, own/other alignment.
- [x] Replies (quote preview in bubble, jump to original).
- [x] Edit own text messages (`editedAt` indicator).
- [x] Delete message: for me (local, reversible semantics documented) vs for everyone (sender only, tombstone).
- [x] Forward message to another conversation.
- [x] Copy message text.
- [x] Emoji reactions (toggle, counts, any participant).
- [x] Pin / unpin messages (conversation-level `pinned` map, banner + info list).
- [ ] Multi-select messages (planned; message action menu covers single-message operations).
- [x] Link previews: safe clickable links + domain chip (no third-party metadata fetching/spam; richer unfurl deferred).
- [x] Message search within the open conversation; conversation search in sidebar.
- [x] Typing indicators using RTDB ephemeral node + throttle + TTL + `onDisconnect` cleanup (not Firestore writes).
- [x] Delivery/read receipts with conversation-level watermarks (`lastDelivered`, `lastRead`) and unread counters (`unread`) — no per-message writes.
- [x] Conversation management: pin, mute, archive, clear, delete (hide) with per-user prefs in `users/{uid}/prefs/{cid}`.
- [x] Pagination of message history (50 at a time, "Load older").
- [x] Listener lifecycle management (cleanup on sign-out, duplicate-listener guards, unsubscribe on conversation switch).

## Phase 3 — Social communication

- [x] Contacts: add/remove contacts (owner-only subcollection), contacts list.
- [x] Block users (enforced in rules for DM creation and sending) and report accounts/messages (write-only `reports` collection).
- [x] Groups: create group with name/description/photo, admin roles, add/remove members, promote/demote, leave group, group info panel, member-only read/send enforced by rules. (System messages for membership events are not emitted yet — deferred, see `docs/OUTSTANDING.md`.)
- [x] Media and file sharing: images (client-side compression), documents/PDF, voice notes (MediaRecorder with duration, pause/resume playback, progress), upload progress with retry, size/type validation, secure Storage paths with membership checks.
- [ ] Video upload support (types accepted/rendered via `<video>` if sent from another client; upload UI deferred to next pass).
- [ ] Server-side thumbnails/transcoding (client compression covers images; Cloud Storage resize extension can be added).
- [x] Presence and notifications: online/offline/last seen, notification preferences, muted conversation handling (client + function check), notification click-through (`/?c=<cid>`), background SW notifications, explicit enable flow (no page-load prompt).
- [x] Notification permission requested from Settings only.

## Phase 4 — Extended features (next iteration)

- [ ] Stories/status (24h expiry, text/photo, viewers, visibility, scheduled cleanup function). Schema reserved in plan; not implemented yet.
- [ ] Communities (admin, members, related groups).
- [ ] Channels (public/private, subscribe, admin-only publishing, reactions, subscriber counts).
- [ ] WebRTC audio/video calls: requires STUN/TURN credentials and signalling rules; not implemented. Production TURN infrastructure must be provisioned first (documented in `docs/OUTSTANDING.md`).
- [x] Admin/moderation backend groundwork: `reports` collection write-only to users, admin-claim rules scaffold, function-friendly data model. Full admin UI deferred to Phase 4 hardening.

## Phase 5 — Production readiness

- [x] Firestore security rules rewritten (conversations, messages, group admin/leave, reactions, tombstones, reports, usernames, FCM tokens, legacy codelab collections) and verified by an automated emulator rules suite: **125/125 assertions passing** (see `docs/TESTING.md`).
- [ ] Broader security review: Storage rules emulator suite + App Check + manual multi-account pen-test still pending.
- [ ] App Check enforcement on Firestore/Storage/Functions.
- [ ] Rate limiting / spam prevention (callable/trigger throttles, client cooldowns).
- [ ] Full accessibility audit (keyboard traps in modals, aria-live, screen reader pass).
- [ ] Automated E2E with multiple real/test accounts; emulator integration tests. (Static checks only so far — see `docs/TESTING.md`.)
- [ ] Offline conflict handling checks, error telemetry.
- [ ] Deployment validation against live project (requires `firebase login --reauth`; local CLI session is expired).
- [x] Firebase indexes file added (`web/firestore.indexes.json`) for conversation list query.
- [x] `firebase.json` updated: database rules, functions source, hosting headers/cache policy, emulators block.

## Implementation notes / decisions

- **Config:** client reads `/__/firebase/init.json` at runtime (Hosting reserved URL). No API keys or admin credentials are placed in source. Optional `/mechat-config.json` may provide `messagingVapidKey` (public) for web push.
- **Schema:** documented in `docs/DATA_MODEL.md`.
- **Securing writes:** all writes done client-side are validated in rules; Cloud Functions use Admin SDK only for trusted fan-out and cleanup.
- **Legacy data:** old global `messages`/`fcmTokens`/Storage paths and rules remain intact; existing deployments keep working. A "Lobby archive" view or one-time migration script for old messages is an outstanding item.
- **Brand:** "MeChat254" with a bespoke mark (concentric chat arcs / "254" motif), teal accent `#2DE2C4`-family, navy `#0B1220`.
- **Tests:** see `docs/TESTING.md` for what was actually run, what passed, and what still requires live/emulator verification.
- **Status & limits:** see `docs/OUTSTANDING.md` for everything intentionally deferred (calls, stories, communities, channels, admin UI, App Check, video upload, etc.).
