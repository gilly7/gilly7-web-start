// MeChat254 — Firebase modular SDK bootstrap (v11, no bundler required)

const SDK = 'https://www.gstatic.com/firebasejs/11.0.2';

let servicesPromise = null;

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Request failed (${res.status}): ${url}`);
  return res.json();
}

async function loadConfig() {
  // Hosting reserved URL contains the public Firebase web app config.
  // The optional /mechat-config.json file adds public extras (e.g. VAPID key).
  // For local/test harnesses, window.__MECHAT_CONFIG__ can be injected.
  let config = window.__MECHAT_CONFIG__ || null;
  if (!config) {
    config = await fetchJson('/__/firebase/init.json');
  }
  let extras = window.__MECHAT_EXTRAS__ || null;
  if (!extras) {
    try {
      extras = await fetchJson('/mechat-config.json');
    } catch {
      extras = {};
    }
  }
  return { ...config, ...(extras || {}) };
}

export async function getFb() {
  if (!servicesPromise) {
    servicesPromise = init();
    servicesPromise.catch(() => { servicesPromise = null; });
  }
  return servicesPromise;
}

async function init() {
  const config = await loadConfig();

  const [{ initializeApp }, authMod, firestoreMod, storageMod, dbMod] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
    import(`${SDK}/firebase-storage.js`),
    config.databaseURL ? import(`${SDK}/firebase-database.js`) : Promise.resolve(null),
  ]);

  const app = initializeApp(config);
  const auth = authMod.getAuth(app);

  // Persistent, multi-tab Firestore cache keeps the app usable offline without
  // duplicating listeners per tab. Falls back gracefully when unavailable.
  let db;
  try {
    const localCache = firestoreMod.persistentLocalCache({
      tabManager: firestoreMod.persistentMultipleTabManager(),
    });
    db = firestoreMod.initializeFirestore(app, { localCache });
  } catch {
    db = firestoreMod.getFirestore(app);
  }

  const storage = storageMod.getStorage(app);
  let rtdb = null;
  if (dbMod && config.databaseURL) {
    rtdb = dbMod.getDatabase(app);
  }

  let perf = null;
  try {
    const perfMod = await import(`${SDK}/firebase-performance.js`);
    perf = perfMod.getPerformance(app);
  } catch {
    perf = null;
  }

  // Optional emulator wiring for local testing (only when injected config asks).
  if (config.useEmulators) {
    const { connectAuthEmulator } = authMod;
    const { connectFirestoreEmulator } = firestoreMod;
    const { connectStorageEmulator } = storageMod;
    const e = config.useEmulators;
    if (e.auth) connectAuthEmulator(auth, e.auth, { disableWarnings: true });
    if (e.firestore) connectFirestoreEmulator(db, e.firestore.host, e.firestore.port);
    if (e.storage) connectStorageEmulator(storage, e.storage.host, e.storage.port);
    if (rtdb && dbMod && e.database) {
      dbMod.connectDatabaseEmulator(rtdb, e.database.host, e.database.port);
    }
  }

  return {
    SDK,
    config,
    app,
    auth,
    db,
    storage,
    rtdb,
    perf,
    authMod,
    firestoreMod,
    storageMod,
    dbMod,
  };
}
