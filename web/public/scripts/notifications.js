// MeChat254 — Web Push notifications (permission only requested on explicit action)

import { state } from './state.js';
import { $, toast } from './utils.js';

let msgMod = null;
let messaging = null;
let refreshing = null;

async function getMsgMod() {
  if (!msgMod) {
    if (!state.fb?.SDK) throw new Error('Firebase is not ready yet.');
    msgMod = await import(`${state.fb.SDK}/firebase-messaging.js`);
  }
  return msgMod;
}

async function getMessagingInstance() {
  if (messaging) return messaging;
  const mod = await getMsgMod();
  let supported = false;
  try {
    supported = await mod.isSupported();
  } catch {
    supported = false;
  }
  if (!supported) {
    const err = new Error('Push notifications are not supported in this browser.');
    err.code = 'unsupported';
    throw err;
  }
  messaging = mod.getMessaging(state.fb.app);
  return messaging;
}

function serviceWorkerReady(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!('serviceWorker' in navigator)) {
      reject(new Error('Service workers are not supported in this browser.'));
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('The service worker is not ready yet. Reload the page and try again.'));
    }, timeoutMs);
    navigator.serviceWorker.ready.then(
      (reg) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(reg);
      },
      (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function saveToken(uid, token) {
  if (!token || !uid) return;
  const { doc, setDoc, serverTimestamp } = state.fb.firestoreMod;
  const platform = (navigator.userAgentData?.platform || navigator.platform || 'web').toString().slice(0, 80);
  await setDoc(doc(state.fb.db, 'users', uid, 'tokens', token), {
    token,
    createdAt: serverTimestamp(),
    platform,
  });
  if (state.authUser?.uid === uid) state.fcmToken = token;
}

function vapidKey() {
  const key = state.fb?.config?.messagingVapidKey;
  return typeof key === 'string' && key.trim() ? key.trim() : '';
}

/**
 * Reflects the current notification permission / token state in the Settings UI.
 * Never triggers a permission prompt.
 */
export function renderNotificationSettings() {
  const statusEl = $('#notif-status');
  const detailEl = $('#notif-detail');
  const dotEl = $('#notif-status-dot');
  const enableBtn = $('#notify-enable-btn');
  const disableBtn = $('#notify-disable-btn');
  if (!statusEl || !enableBtn || !disableBtn) return;

  if (!state.authUser || !state.fb) {
    statusEl.textContent = 'Off';
    detailEl.textContent = '';
    dotEl.className = 'status-dot';
    enableBtn.classList.remove('hidden');
    enableBtn.disabled = true;
    disableBtn.classList.add('hidden');
    return;
  }

  const supported = 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
  const perm = supported ? Notification.permission : 'unsupported';
  const key = vapidKey();
  const errorNote = state.notifLastError ? ` ${state.notifLastError}` : '';
  const busy = Boolean(state.notifBusy);

  enableBtn.disabled = busy;
  disableBtn.disabled = busy;

  const apply = (status, dotClass, detail, { showEnable = true, enableDisabled = false, enableLabel = 'Enable notifications', showDisable = false } = {}) => {
    statusEl.textContent = status;
    detailEl.textContent = `${detail}${errorNote}`;
    dotEl.className = `status-dot ${dotClass}`.trim();
    enableBtn.classList.toggle('hidden', !showEnable);
    enableBtn.disabled = busy || enableDisabled;
    enableBtn.textContent = busy ? 'Working…' : enableLabel;
    disableBtn.classList.toggle('hidden', !showDisable);
    disableBtn.disabled = busy;
  };

  if (!supported) {
    apply('Not supported', 'warn', 'This browser does not support web push notifications.', { enableDisabled: true });
    return;
  }
  if (!key) {
    apply('Not configured', 'warn', 'Web Push is not configured for this deployment. Add the public Web Push certificate key as "messagingVapidKey" in /mechat-config.json, then redeploy Hosting.', { enableDisabled: true });
    return;
  }
  if (perm === 'denied') {
    apply('Blocked in browser', 'blocked', 'Notifications are blocked for this site. Allow them in your browser site settings, then return here.', { enableDisabled: true });
    return;
  }
  if (perm === 'granted' && state.fcmToken) {
    apply('Enabled on this device', 'on', 'You will receive notifications for new messages in unmuted conversations.', { showEnable: false, showDisable: true });
    return;
  }
  if (perm === 'granted') {
    apply('Ready to finish', 'warn', 'Browser permission is granted. Press Enable to link this device.', { enableLabel: 'Enable notifications' });
    return;
  }
  apply('Off', '', 'Notifications are off. You will only be asked for permission after pressing Enable.', { enableLabel: 'Enable notifications' });
}

/**
 * Called on session start. If the user already granted permission, refresh the
 * FCM token silently (no prompt). If permission was never granted, this does nothing.
 */
export async function silentRefreshToken() {
  const uid = state.authUser?.uid;
  renderNotificationSettings();
  if (!uid || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const key = vapidKey();
  if (!key) return;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const mod = await getMsgMod();
      const m = await getMessagingInstance();
      const svcReg = await serviceWorkerReady();
      const token = await mod.getToken(m, { vapidKey: key, serviceWorkerRegistration: svcReg });
      if (token && state.authUser?.uid === uid) await saveToken(uid, token);
    } catch (err) {
      // Token refresh is best-effort; never interrupt the session for it.
      console.warn('Notification token refresh skipped:', err?.code || err?.message || err);
    } finally {
      refreshing = null;
      renderNotificationSettings();
    }
  })();
  return refreshing;
}

export async function enableNotifications() {
  if (state.notifBusy || !state.authUser) return;
  const key = vapidKey();
  if (!key) {
    renderNotificationSettings();
    toast('Notifications are not configured for this deployment yet.', 'info');
    return;
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('Push notifications are not supported in this browser.', 'info');
    renderNotificationSettings();
    return;
  }
  if (Notification.permission === 'denied') {
    renderNotificationSettings();
    toast('Notifications are blocked in your browser site settings.', 'error');
    return;
  }

  state.notifBusy = true;
  state.notifLastError = '';
  renderNotificationSettings();
  try {
    let permission = Notification.permission;
    if (permission === 'default') {
      permission = await Notification.requestPermission();
    }
    if (permission !== 'granted') {
      toast('Notification permission was not granted.', 'info');
      return;
    }
    const uid = state.authUser.uid;
    const mod = await getMsgMod();
    const m = await getMessagingInstance();
    const reg = await serviceWorkerReady();
    const token = await mod.getToken(m, { vapidKey: key, serviceWorkerRegistration: reg });
    if (!token) throw new Error('No notification token was returned for this device.');
    await saveToken(uid, token);
    toast('Notifications enabled on this device.', 'success');
  } catch (err) {
    console.warn('enableNotifications failed:', err);
    const code = err?.code || '';
    let message = err?.message || 'Could not enable notifications.';
    if (code === 'messaging/permission-blocked') message = 'Notifications are blocked in your browser site settings.';
    else if (code === 'messaging/failed-service-worker-registration') message = 'The notification service worker could not be registered.';
    else if (code === 'messaging/token-subscribe-failed') message = 'Could not subscribe this device to notifications.';
    else if (code === 'unsupported') message = 'Push notifications are not supported in this browser.';
    state.notifLastError = message;
    toast(message, 'error');
  } finally {
    state.notifBusy = false;
    renderNotificationSettings();
  }
}

/**
 * Unlinks this device's token. With silent=true, used during sign-out.
 */
export async function disableNotifications({ silent = false } = {}) {
  const uid = state.authUser?.uid;
  if (!uid || !state.fb) return;
  state.notifBusy = true;
  renderNotificationSettings();
  const tokensToRemove = new Set();
  if (state.fcmToken) tokensToRemove.add(state.fcmToken);
  try {
    if (messaging) {
      const mod = await getMsgMod();
      try {
        const deletedToken = await mod.deleteToken(messaging);
        if (deletedToken) tokensToRemove.add(deletedToken);
      } catch { /* token may already be invalid */ }
    }
    const { doc, deleteDoc } = state.fb.firestoreMod;
    for (const token of tokensToRemove) {
      try {
        await deleteDoc(doc(state.fb.db, 'users', uid, 'tokens', token));
      } catch { /* doc may not exist */ }
    }
    state.fcmToken = null;
    state.notifLastError = '';
    if (!silent) toast('Notifications turned off for this device.', 'info', { timeout: 2000 });
  } finally {
    state.notifBusy = false;
    if (!silent) renderNotificationSettings();
  }
}
