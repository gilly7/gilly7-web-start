// MeChat254 — phone-based contact sync (client side)
//
// The heavy work runs in Cloud Functions (savePhone, getPhone, matchContacts).
// Phone numbers are sent only for matching and are never stored here.

import { state } from './state.js';
import { getFb } from './firebase.js';
import { $, openModal, toast, escapeHtml, escapeAttr, avatarHtml, icon } from './utils.js';
import { toggleContact } from './social.js';

let fnModPromise = null;

async function callFn(name, data) {
  const fb = await getFb();
  if (!fnModPromise) fnModPromise = import(`${fb.SDK}/firebase-functions.js`);
  const mod = await fnModPromise;
  const functions = mod.getFunctions(fb.app, 'us-central1');
  const callable = mod.httpsCallable(functions, name);
  const res = await callable(data);
  return res.data || {};
}

function fnErrorMessage(err, fallback) {
  const code = err?.code || '';
  if (code.includes('unauthenticated')) return 'Sign in first.';
  if (code.includes('invalid-argument')) return err?.message || 'That input is not valid.';
  if (code.includes('already-exists')) return 'That phone number is linked to another account.';
  if (code.includes('not-found')) return 'Contact sync is not available yet. Try again later.';
  return fallback;
}

// ---------------------------------------------------------------------------
// Own phone number (Settings)
// ---------------------------------------------------------------------------

let phoneBusy = false;

export function renderPhoneSettings(hasPhone, masked) {
  const status = $('#phone-status');
  const input = $('#settings-phone');
  const saveBtn = $('#save-phone-btn');
  const removeBtn = $('#remove-phone-btn');
  if (status) {
    status.textContent = hasPhone
      ? `Saved number: ${masked}. Other users can only find you if you allow it below.`
      : 'Add your number so friends can find you from their contacts. We store only a hash, not the number itself in match lookups.';
  }
  if (removeBtn) removeBtn.classList.toggle('hidden', !hasPhone);
  if (input && !phoneBusy) input.placeholder = hasPhone ? `Saved (${masked}) — type a new number to change` : '07XX XXX XXX';
  if (saveBtn) saveBtn.disabled = phoneBusy;
}

export async function loadPhoneStatus() {
  try {
    const res = await callFn('getPhone', {});
    renderPhoneSettings(Boolean(res.hasPhone), res.masked || '');
  } catch (err) {
    console.warn('loadPhoneStatus failed', err?.code || err);
    renderPhoneSettings(false, '');
  }
}

export async function saveMyPhone(raw) {
  const input = $('#settings-phone');
  const value = String(raw || '').trim();
  if (!value) {
    toast('Enter a phone number first.', 'info', { timeout: 2000 });
    input?.focus();
    return;
  }
  phoneBusy = true;
  renderPhoneSettings(false, '');
  try {
    const res = await callFn('savePhone', { phone: value });
    if (input) input.value = '';
    toast('Phone number saved', 'success', { timeout: 2000 });
    renderPhoneSettings(Boolean(res.hasPhone), res.masked || '');
  } catch (err) {
    console.warn('savePhone failed', err?.code || err);
    toast(fnErrorMessage(err, 'Could not save your phone number. Try again.'), 'error');
  } finally {
    phoneBusy = false;
    const res = await callFn('getPhone', {}).catch(() => null);
    if (res) renderPhoneSettings(Boolean(res.hasPhone), res.masked || '');
  }
}

export async function removeMyPhone() {
  phoneBusy = true;
  try {
    await callFn('savePhone', { phone: '' });
    const input = $('#settings-phone');
    if (input) input.value = '';
    toast('Phone number removed', 'info', { timeout: 2000 });
  } catch (err) {
    console.warn('removePhone failed', err?.code || err);
    toast(fnErrorMessage(err, 'Could not remove your phone number. Try again.'), 'error');
  } finally {
    phoneBusy = false;
    const res = await callFn('getPhone', {}).catch(() => null);
    if (res) renderPhoneSettings(Boolean(res.hasPhone), res.masked || '');
  }
}

// ---------------------------------------------------------------------------
// Find friends from contacts
// ---------------------------------------------------------------------------

function rawPhoneCandidates(text) {
  const out = [];
  const re = /\+?\d[\d\s().-]{6,}\d/g;
  const matches = String(text || '').match(re) || [];
  matches.forEach((m) => {
    const digits = m.replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 15) out.push(m);
  });
  return out;
}

function dedupeCandidates(list) {
  const seen = new Set();
  const out = [];
  list.forEach((raw) => {
    const digits = String(raw).replace(/\D/g, '');
    let key = digits;
    if (key.length === 10 && key.startsWith('0')) key = `254${key.slice(1)}`;
    else if (key.length === 9 && /^[71]/.test(key)) key = `254${key}`;
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(raw);
  });
  return out;
}

function vcfPhoneCandidates(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((line) => {
    const m = line.match(/^TEL[^:]*:(.+)$/i);
    if (m) out.push(m[1].trim());
  });
  return out;
}

function matchResultHtml(p, isContact) {
  const uid = p.uid;
  const name = p.displayName || 'MeChat254 user';
  return `
    <div class="person-card sync-match" data-uid="${escapeAttr(uid)}">
      <div class="person-top">
        <span class="avatar-wrap">${avatarHtml(p.photoURL, name, 'avatar-lg')}</span>
        <div class="person-info">
          <h3 class="person-name">${escapeHtml(name)}</h3>
          ${p.username ? `<p class="person-handle">@${escapeHtml(p.username)}</p>` : ''}
        </div>
      </div>
      <div class="person-actions">
        <button type="button" class="btn ${isContact ? 'btn-ghost' : 'btn-primary'} btn-sm" data-sync-add="${escapeAttr(uid)}" ${isContact ? 'disabled' : ''}>
          ${icon(isContact ? 'check' : 'userPlus')} ${isContact ? 'In contacts' : 'Add contact'}
        </button>
      </div>
    </div>`;
}

export function openSyncContactsModal() {
  const modal = openModal({
    title: 'Find friends from contacts',
    className: 'modal-sm',
    content: `
      <p class="modal-message">Paste phone numbers or pick a contacts file (.vcf, .txt, .csv). Numbers are used only to find matching MeChat254 users. Your contact list is not stored.</p>
      <div class="field field-full">
        <label for="sync-phones-input">Phone numbers (one per line)</label>
        <textarea id="sync-phones-input" rows="4" placeholder="0712 345 678&#10;+254 733 000 000"></textarea>
      </div>
      <div class="field field-full">
        <label for="sync-contacts-file">Or choose a contacts file</label>
        <input type="file" id="sync-contacts-file" accept=".vcf,.vcard,.txt,.csv,text/vcard,text/csv,text/plain">
      </div>
      <p id="sync-contacts-error" class="form-error hidden field-full" role="alert"></p>
      <div id="sync-contacts-results" class="sync-results"></div>
      <div class="modal-actions field-full">
        <button type="button" class="btn btn-ghost" data-role="close">Close</button>
        <button type="button" class="btn btn-primary" id="sync-contacts-search-btn">Find matches</button>
      </div>`,
  });

  const body = modal.body;
  const input = body.querySelector('#sync-phones-input');
  const fileInput = body.querySelector('#sync-contacts-file');
  const errorEl = body.querySelector('#sync-contacts-error');
  const resultsEl = body.querySelector('#sync-contacts-results');
  const searchBtn = body.querySelector('#sync-contacts-search-btn');
  let fileCandidates = [];

  const showError = (message) => {
    if (!errorEl) return;
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  };

  body.querySelector('[data-role="close"]').addEventListener('click', () => modal.close());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) {
      fileCandidates = [];
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      fileInput.value = '';
      fileCandidates = [];
      showError('That file is too large. Choose a contacts file under 2 MB.');
      return;
    }
    try {
      const text = await file.text();
      fileCandidates = dedupeCandidates([...vcfPhoneCandidates(text), ...rawPhoneCandidates(text)]);
      showError(fileCandidates.length ? '' : 'No phone numbers found in that file.');
      resultsEl.innerHTML = '';
    } catch {
      showError('Could not read that file.');
    }
  });

  body.querySelector('#sync-contacts-results').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-sync-add]');
    if (!btn || btn.disabled) return;
    const uid = btn.dataset.syncAdd;
    if (!uid) return;
    btn.disabled = true;
    try {
      await toggleContact(uid);
      const isContact = state.contacts.has(uid);
      btn.classList.toggle('btn-primary', !isContact);
      btn.classList.toggle('btn-ghost', isContact);
      btn.disabled = isContact;
      btn.innerHTML = `${icon(isContact ? 'check' : 'userPlus')} ${isContact ? 'In contacts' : 'Add contact'}`;
      document.dispatchEvent(new CustomEvent('mechat:profiles-updated'));
    } catch (err) {
      console.warn('Add contact from sync failed', err);
      btn.disabled = false;
    }
  });

  searchBtn.addEventListener('click', async () => {
    showError('');
    const pasted = rawPhoneCandidates(input.value || '');
    const phones = dedupeCandidates([...pasted, ...fileCandidates]);
    if (!phones.length) {
      showError('Add at least one valid phone number, or choose a contacts file.');
      input.focus();
      return;
    }
    if (phones.length > 2000) {
      showError('Too many numbers. Send at most 2000 at a time.');
      return;
    }
    searchBtn.disabled = true;
    searchBtn.textContent = 'Searching…';
    resultsEl.innerHTML = '';
    try {
      const res = await callFn('matchContacts', { phones });
      const results = Array.isArray(res.results) ? res.results : [];
      results.forEach((p) => {
        if (p && p.uid) state.profiles.set(p.uid, { ...(state.profiles.get(p.uid) || {}), ...p });
      });
      if (!results.length) {
        resultsEl.innerHTML = '<p class="field-hint">No matches found. Ask friends to add their phone number in Settings.</p>';
      } else {
        resultsEl.innerHTML = `
          <p class="field-hint">${results.length} ${results.length === 1 ? 'match' : 'matches'} found.</p>
          <div class="people-grid">${results.map((p) => matchResultHtml(p, state.contacts.has(p.uid))).join('')}</div>`;
      }
    } catch (err) {
      console.warn('matchContacts failed', err?.code || err);
      showError(fnErrorMessage(err, 'Could not search contacts right now. Try again.'));
    } finally {
      searchBtn.disabled = false;
      searchBtn.textContent = 'Find matches';
    }
  });
}
