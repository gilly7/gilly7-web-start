# MeChat254 — Repository Audit

**Date:** 2026-12-19
**Repository:** `gilly7/gilly7-web-start` (local clone: `C:\Users\ngeno\MyDev\gilly7-web-start`)
**Live deployment inspected:** <https://mechat254.web.app/> (Firebase project `mechat254`, hosting site `mechat254.web.app`)

---

## 1. What is actually in this repository

The repository is a copy of Google's Firebase **FriendlyChat codelab** repository. It contains four codelabs, each with a "start" and a "finished" variant:

| Folder | Codelab | Frontend stack | Backend |
|---|---|---|---|
| `web-start/` | Firebase Web (skeleton) | Vanilla JS + MDL 1.1.3 + Firebase SDK 8.6.7 | TODO stubs only |
| `web/` | Firebase Web (finished) | Vanilla JS + MDL 1.1.3 + Firebase SDK 8.6.7 | TODO stubs only (`functions/index.js`) |
| `performance-monitoring-start/` | Firebase Performance Monitoring (skeleton) | Vanilla JS + MDL + Firebase SDK 8.6.7 | none |
| `performance-monitoring/` | Firebase Performance Monitoring (finished) | Vanilla JS + MDL + Firebase SDK 8.6.7 (custom traces added) | none |
| `cloud-functions-start/` | Cloud Functions (skeleton) | Vanilla JS + MDL + Firebase SDK 8.6.7 | TODO stubs |
| `cloud-functions/` | Cloud Functions (finished) | Vanilla JS + MDL + Firebase SDK 8.6.7 | Cloud Functions v1: welcome messages, Vision SafeSearch blur (ImageMagick), FCM notifications |
| `cloud-functions-angular-start/` | Angular + Cloud Functions (skeleton) | Angular 6.1 + AngularFire2 5.2 + Firebase 8.6.7 + Angular Material | TODO stubs |
| `cloud-functions-angular/` | Angular + Cloud Functions (finished) | Angular 5.2 + AngularFire2 5 + Firebase 8.6.7 + Angular Material | Cloud Functions v1: welcome, Vision blur, notifications, Natural Language annotations |

Other files: `.github/` issue templates and a leftover `deno.yml` workflow (the repo contains no Deno code), `initial_messages.json` (seed data for the old `messages` collection), `CONTRIBUTING.md`, `LICENSE`, `.gitignore` (ignores `.firebaserc`, `node_modules`, debug logs).

## 2. What is actually deployed at mechat254.web.app

The live site is the **FriendlyChat web codelab**, branded "Friendly Chat" (title, manifest, icons are all codelab defaults):

- `index.html` = codelab web final variant, loading Firebase SDK **8.6.7** from Hosting reserved URLs (`/__/firebase/8.6.7/...`) and `/__/firebase/init.js`.
- `scripts/main.js` = codelab `web/` implementation (differs only in comments/formatting from `web/public/scripts/main.js`; deployed build predates the latest comment tweaks).
- `manifest.json` = "Friendly Chat", portrait, includes the codelab placeholder `gcm_sender_id: 103953800507` (does not match the project's real sender id `466855622814`).
- `firebase-messaging-sw.js` still imports Firebase **6.0.4** compat scripts (not 8.6.7).
- Live project config (public, served by Hosting at `/__/firebase/init.json`):
  - projectId `mechat254`, authDomain `mechat254.firebaseapp.com`
  - storageBucket `mechat254.appspot.com`
  - databaseURL `https://mechat254-default-rtdb.firebaseio.com` (Realtime Database exists)
  - appId `1:466855622814:web:7ac66cee15e18f8b38238f`
- There is **no `.firebaserc`** committed (git-ignored). Deployment target must be selected with `firebase use --add` / `--project mechat254`.
- `web/functions/index.js` is only TODO stubs, so the deployed project's functions state is unverified (the finished functions live in `cloud-functions/`). The local Firebase CLI session is expired, so live functions/rules/indexes could not be inspected in this pass.

## 3. Features already present (baseline)

- Google popup sign-in / sign-out (`firebase.auth().signInWithPopup(GoogleAuthProvider)`).
- A single **global public chat room** backed by Firestore `messages/{id}`: `name`, `text` (max 300 chars enforced in rules), `profilePicUrl`, `imageUrl?`, `storageUri?`, `timestamp`, `moderated?`.
- Last 12 messages query ordered by `timestamp desc`, real-time via `onSnapshot`; image placeholder + upload to Cloud Storage at `{uid}/{messageId}/{fileName}`; image preview in messages.
- FCM device token saved to Firestore `fcmTokens/{token}` (requested immediately after sign-in).
- Service worker `firebase-messaging-sw.js` (old SDK 6.0.4) and manifest (but no real PWA caching/offline support).
- Performance Monitoring initialised (`firebase.performance()`) and FID polyfill inline in `index.html`; `performance-monitoring/` adds custom traces around image upload.
- Security rules:
  - Firestore: global `messages` read for everyone (not just signed-in users); create/update for any authenticated user if `name == token.name` and text ≤ 300 chars or image URL valid; deletes forbidden; `fcmTokens` writable by anyone (even unauthenticated), reads forbidden.
  - Storage: public read; write under `{userId}/{messageId}/{fileName}` only when `auth.uid == userId`, image MIME type, size < 5 MB.
- A separate finished **Cloud Functions** variant (`cloud-functions/`): welcome message on first sign-in, Cloud Vision SafeSearch moderation with ImageMagick blur, FCM notification fan-out with invalid-token cleanup.
- Angular variant uses **Realtime Database** (not Firestore) with the same codelab features plus Cloud Natural Language sentiment/entity annotation.

## 4. Findings, bugs and architectural risks

### Critical / high

1. **Product identity is entirely generic.** App title, manifest name, icons, theme and copy are "Friendly Chat" codelab defaults. No MeChat254 identity, no light/dark themes, desktop layout is a centered card, mobile is a compressed desktop page.
2. **No real user identity or directory.** There is no `users` collection, no username, no profile photo change, no about/status, no contacts, no user search, no privacy controls. Messages store only a display name snapshot; anyone with a matching Google display name passes the rules check (`request.resource.data.name == request.auth.token.name`).
3. **Only one global room.** No one-to-one conversations, groups, unread counts, read receipts, delivery state, pin/archive/mute, replies, edits, reactions, typing indicators or search.
4. **No moderation/abuse tooling in the web app.** Blocking, reporting, account suspension and admin audit logging do not exist. `fcmTokens` is world-writable (spam/poisoning vector), and the legacy `fcmTokens` collection is read only by functions with admin privileges.
5. **Rules leak/over-permit.** `messages` and Storage are world-readable; any authenticated user can update any message whose `name` equals their display name; legacy Storage writes accept any `messageId`; `fcmTokens` accepts unauthenticated writes.
6. **No App Check, no rate limiting, no spam controls** on writes.
7. **Deprecated runtime and dependency versions.** Node.js 12 runtime (decommissioned by Firebase), `firebase-functions` 3.x / `firebase-admin` 9.x, `@google-cloud/vision` 0.12, Angular 5/6 + Angular CLI 1.7, MDL 1.1.3, Firebase JS SDK 8.6.7. These are end-of-life and prevent deploying functions on supported runtimes.
8. **No PWA hardening.** Old messaging SW only; no app-shell caching, no offline fallback, no notification click routing in the page; manifest `gcm_sender_id` is wrong for this project.
9. **Notifications UX.** Permission/token request fires on every sign-in state change instead of an explicit user action; service worker still on SDK 6.0.4.
10. **No data migration story.** Existing public `messages` data is not represented in the new conversation model (kept readable via legacy rules; Lobby archive not yet surfaced in UI).

### Medium

11. `.github/workflows/deno.yml` is an unrelated template; it runs `deno lint`/`deno test` on a non-Deno repository.
12. `index.html` includes an obsolete FID polyfill and a large inline script; duplicate `apple-mobile-web-app-status-bar-style` meta tags.
13. Firestore query has no pagination; only last 12 messages; no listener cleanup on sign-out; global variables; no error/retry states.
14. No accessibility audit: icon-only buttons without labels in places, no focus-visible styling, fixed layout.
15. Cloud Functions code was split from the web app: production `web/functions` is stubs, so the notification/moderation features are not wired to the production folder.
16. No composite Firestore indexes defined in the repo. Any `array-contains` + `orderBy` conversation query requires one.
17. No automated tests at all (no unit, rules, or E2E tests; Angular Karma/Protractor scaffolds only).
18. No Storage lifecycle/cleanup for abandoned uploads or avatar replacements; no thumbnails for large media.
19. Emails: legacy code never shows emails, but the new profile model must explicitly keep email out of Firestore.

### Low / cleanup

20. READMEs inside some codelab subfolders mention the wrong start/finish pair; root README only describes the codelab.
21. `contact` / `firebase-debug.log` untracked artifacts are ignored correctly but there is no root-level developer setup doc.
22. Angular implementation appears to be a standalone codelab demo (own config placeholders, no deploy config, old CLI) — it is not used by the live `mechat254.web.app` site. It should be preserved untouched, documented as legacy, not rewritten.

## 5. Stack inventory

- **Frontend (production target `web/`):** Vanilla ES modules (no framework, no bundler), HTML5, modern CSS custom properties. Migration to Firebase JS SDK modular v11 via gstatic CDN ES modules, replacing MDL progressively with a custom lightweight design system.
- **Firebase:** Auth (Google provider), Firestore (persistent multi-tab local cache), Storage, Realtime Database (presence + typing), Cloud Messaging, Performance Monitoring (optional).
- **Backend:** Node.js 20 Cloud Functions v2 (upgraded from Node 12 / v1), Firebase Admin SDK, FCM HTTP v1 via `sendEachForMulticast`.
- **Security:** Firestore rules, Storage rules, RTDB rules, Firebase App Check (recommended/deferred until reCAPTCHA key available).
- **Legacy (preserved, not rewritten):** MDL codelab variants, Angular 5/6 + AngularFire2 + Realtime Database demo, old Cloud Functions v1 examples.
