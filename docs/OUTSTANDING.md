# MeChat254 — Known Limitations & Outstanding Work

Updated: 2026-12-19 (first implementation pass)

## Not yet implemented

- **Stories / status updates (24h)** — schema and UI not built; scheduled expiry Cloud Function not written.
- **Communities and channels** — not built.
- **Audio / video calls (WebRTC)** — not built. Production calling needs:
  - a TURN service (e.g. Metered, Twilio Network Traversal, self-hosted coturn) with credentials;
  - signalling design on RTDB or Firestore with security rules;
  - call lifecycle functions; none of this exists yet, so no fake call UI was added.
- **Admin interface** — `reports` is collected and admin-claim rules are scaffolded, but no admin dashboard UI or admin Cloud Functions exist yet. Suspension/reinstatement, audit logs, channel/community management pending.
- **Multi-select messages** — single-message action menu implemented; batch selection deferred.
- **Rich link previews** — URLs render as safe clickable links with domain label. Server-side metadata unfurling (Cloud Function + caching/SSRF protection) not implemented.
- **Video upload button** — shared attachment pipeline can store/play video; dedicated UI option deferred.
- **Server-side thumbnails/transcoding** — images are resized/compressed client-side before upload (max 1600px, JPEG ~0.82). No server thumbnails for video/PDF yet.
- **Rate limiting / spam prevention** — basic client throttle and size limits exist; no writes rate-limit enforcement in rules/functions yet.
- **App Check** — not enabled because it requires a reCAPTCHA Enterprise site key in Firebase Console and enforcement changes that cannot be validated against the live project from this environment.
- **Legacy data migration / Lobby view** — old global `messages` data is untouched and readable via legacy rules, but the new UI does not show it. A one-time migration to a "Lobby" or import script is outstanding.
- **Angular demo** — `cloud-functions-angular*` is older Angular 5/6 + Realtime Database codelab code; left untouched as legacy reference, not wired into production.
- **Other codelab folders** — `web-start`, `cloud-functions*`, `performance-monitoring*` remain as reference implementations.

## Verification gaps / caveats

- Firebase CLI credentials on this machine expired (`firebase login --reauth` required), so **no deployment was performed** and live rules/functions/indexes could not be inspected or changed.
- Firestore rules are covered by an automated emulator suite (**125/125 assertions pass** — see `docs/TESTING.md`). Storage and Realtime Database rules were reviewed manually but their emulator suites were **not run**; **no browser E2E or test with real production accounts** was possible here (the environment could not reach `www.gstatic.com` to load the Firebase SDKs). Multi-account live verification remains required.
- Web push requires a public VAPID key at `/mechat-config.json` (`{ "messagingVapidKey": "..." }`). Without it, enabling notifications shows a clear configuration message. Background notification delivery has not been validated against the live project.
- Service worker caching is limited to static app shell files. Firebase API calls, conversations, and auth data are never cached by the SW (Firestore's own IndexedDB cache is used for offline data and can be cleared by signing out).
- Presence privacy is enforced in the UI; RTDB presence nodes themselves are readable by any signed-in user (RTDB rules cannot call Firestore). Stricter enforcement would require mirroring privacy flags into RTDB or moving presence reads behind a Cloud Function.
- Group "system" messages (member added/removed/left) are not emitted yet; member lists update via the info panel.
- Group photos upload to a public path; old group photos are not deleted when replaced.
- Avatars are public by design (needed to render in chats).
- Existing legacy Storage objects remain publicly readable under the preserved old path rule.
- Until `firebase deploy` is run, the new `usernames` reservation, hardened `fcmTokens` rule and `notifyOnMessage` function are not active on the live project. Legacy codelab `scripts/main.js` still exists on disk but is no longer referenced by `index.html` (it can be deleted after confirming no cached/old page needs it).
