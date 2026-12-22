// MeChat254 — single service worker for PWA app-shell caching and FCM background push.
// Private data (Firestore / Auth / RTDB / Storage responses) is never cached here.

const SHELL_CACHE = 'mechat254-shell-v3';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/styles/app.css',
  '/styles/chat.css',
  '/styles/pages.css',
  '/scripts/app.js',
  '/scripts/utils.js',
  '/scripts/state.js',
  '/scripts/firebase.js',
  '/scripts/presence.js',
  '/scripts/media.js',
  '/scripts/chat.js',
  '/scripts/directory.js',
  '/scripts/social.js',
  '/scripts/notifications.js',
  '/scripts/info-panel.js',
  '/scripts/contact-sync.js',
  '/icons/favicon.svg',
  '/icons/favicon-32.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
];

// ---------------------------------------------------------------------------
// Install / activate
// ---------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Cache each asset individually so one missing file does not block install.
      await Promise.all(
        SHELL_ASSETS.map(async (url) => {
          try {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (res.ok) await cache.put(url, res);
          } catch {
            /* offline or missing asset during install; retried on next navigation */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('mechat254-') && key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.disable();
        } catch {
          /* ignore */
        }
      }
      await self.clients.claim();
    })()
  );
});

// ---------------------------------------------------------------------------
// Fetch strategy
// ---------------------------------------------------------------------------

function isCacheableShellRequest(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  // Firebase reserved namespace, config extras and the worker itself are always live.
  if (url.pathname.startsWith('/__/')) return false;
  if (url.pathname === '/sw.js' || url.pathname === '/firebase-messaging-sw.js') return false;
  if (url.pathname === '/mechat-config.json') return false;
  if (request.headers.has('range')) return false;
  return true;
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      cache.put('/index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = (await cache.match('/index.html')) || (await cache.match('/'));
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(request, url) {
  const cache = await caches.open(SHELL_CACHE);
  // Ignore cache-busting query strings when matching static assets.
  const cacheKey = url.origin + url.pathname;
  const cached = await cache.match(cacheKey);
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === 'basic') {
        cache.put(cacheKey, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => null);
  if (cached) {
    // Refresh in the background.
    network.catch(() => {});
    return cached;
  }
  const fresh = await network;
  if (fresh) return fresh;
  throw new Error('Offline and asset not cached');
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (!isCacheableShellRequest(request, url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // Static app-shell assets only: scripts, styles, icons, manifest.
  const isShellAsset =
    url.pathname.startsWith('/scripts/') ||
    url.pathname.startsWith('/styles/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.json';
  if (isShellAsset) {
    event.respondWith(staleWhileRevalidate(request, url));
  }
});

// Allow the page to activate a waiting worker immediately after an update.
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
});

// ---------------------------------------------------------------------------
// Firebase Cloud Messaging (compat SDK in worker scope)
// ---------------------------------------------------------------------------

let messagingReady = false;

try {
  // Hosting reserved URLs: same-origin SDK files configured for this project.
  // Wrapped in try/catch so the PWA shell keeps working if FCM cannot load.
  importScripts('/__/firebase/11.0.2/firebase-app-compat.js');
  importScripts('/__/firebase/11.0.2/firebase-messaging-compat.js');
  importScripts('/__/firebase/init.js');

  if (self.firebase && typeof self.firebase.messaging === 'function') {
    const messaging = self.firebase.messaging();

    messaging.onBackgroundMessage((payload) => {
      // When the sender includes a `notification` block FCM (or the compat SDK)
      // already displays it; avoid showing a duplicate. Data-only payloads are
      // rendered here so the notification always carries our click behavior.
      if (payload && payload.notification) return;
      const data = (payload && payload.data) || {};
      const title = data.title || 'MeChat254';
      const options = {
        body: data.body || 'You have a new message.',
        icon: '/icons/icon-192.png',
        badge: '/icons/favicon-32.png',
        tag: data.tag || (data.conversationId ? `mechat254-${data.conversationId}` : undefined),
        renotify: Boolean(data.conversationId),
        data: {
          conversationId: data.conversationId || '',
          url: data.url || '/',
        },
      };
      self.registration.showNotification(title, options).catch(() => {});
    });
    messagingReady = true;
  }
} catch (err) {
  // Messaging is optional; log once for debugging but never break the shell.
  console.warn('MeChat254 SW: messaging init skipped', err && err.message ? err.message : err);
}

// Expose state for debugging in DevTools (not used by app logic).
self.__MECHAT_SW__ = { messagingReady };

// ---------------------------------------------------------------------------
// Notification click -> focus an existing tab and open the conversation
// ---------------------------------------------------------------------------

function resolveTargetUrl(rawUrl, conversationId) {
  if (conversationId) return `/?c=${encodeURIComponent(conversationId)}`;
  if (typeof rawUrl === 'string' && rawUrl) {
    try {
      const candidate = new URL(rawUrl, self.location.origin);
      if (candidate.origin === self.location.origin) return candidate.href;
    } catch {
      /* ignore malformed URL */
    }
  }
  return '/';
}

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const data = notification && notification.data ? notification.data : {};
  const conversationId = data.conversationId || '';
  const targetUrl = resolveTargetUrl(data.url, conversationId);
  notification.close();

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const sameOrigin = allClients.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      if (sameOrigin.length) {
        const client = sameOrigin[0];
        try {
          await client.focus();
        } catch {
          /* focus may be blocked */
        }
        if (conversationId) {
          client.postMessage({ type: 'MECHAT_OPEN_CONVERSATION', conversationId });
        } else if (typeof client.navigate === 'function') {
          try {
            await client.navigate(targetUrl);
          } catch {
            /* some browsers disallow navigating a client from the SW */
          }
        }
        return;
      }
      await self.clients.openWindow(targetUrl);
    })()
  );
});
