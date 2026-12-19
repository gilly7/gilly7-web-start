// MeChat254 — shared user/conversation actions used by app + info panel

import { state } from './state.js';
import {
  escapeHtml, escapeAttr, toast, openModal, closeModal, confirmDialog,
} from './utils.js';
import { closeConversation } from './chat.js';

const fns = () => state.fb.firestoreMod;
const db = () => state.fb.db;
const uid = () => state.authUser?.uid || '';

function friendly(err) {
  const code = err?.code || '';
  if (code.includes('permission-denied')) return 'You do not have permission to do that.';
  if (code.includes('unauthenticated')) return 'Your session expired. Please sign in again.';
  if (code.includes('unavailable')) return 'You appear to be offline. Try again when reconnected.';
  if (code.includes('failed-precondition')) return 'This needs a Firestore index that has not been deployed yet.';
  return err?.message || 'Something went wrong. Please try again.';
}

// ---------------------------------------------------------------------------
// Per-user conversation preferences: users/{uid}/prefs/{cid}
// ---------------------------------------------------------------------------

export async function setConvPref(cid, patch) {
  if (!cid || !uid()) return;
  const { doc, setDoc, serverTimestamp } = fns();
  const ref = doc(db(), 'users', uid(), 'prefs', cid);
  await setDoc(ref, { ...patch, updatedAt: serverTimestamp() }, { merge: true });
}

export function getConvPref(cid) {
  return state.convPrefs.get(cid) || null;
}

export async function clearConversationForMe(cid) {
  const ok = await confirmDialog({
    title: 'Clear messages?',
    message: 'Messages will be hidden from your view. Other participants keep their own copy of the conversation.',
    confirmText: 'Clear messages',
  });
  if (!ok) return false;
  try {
    await setConvPref(cid, { clearedAt: fns().serverTimestamp() });
    toast('Messages cleared for you', 'info', { timeout: 2000 });
    return true;
  } catch (err) {
    toast(friendly(err), 'error');
    return false;
  }
}

export async function hideConversationForMe(cid) {
  const ok = await confirmDialog({
    title: 'Delete chat for you?',
    message: 'The conversation is removed from your list. It will reappear if someone sends a new message.',
    confirmText: 'Delete chat',
    danger: true,
  });
  if (!ok) return false;
  try {
    await setConvPref(cid, { hidden: true, hiddenAt: fns().serverTimestamp() });
    if (state.activeConvId === cid) await closeConversation();
    toast('Chat removed from your list', 'info', { timeout: 2200 });
    return true;
  } catch (err) {
    toast(friendly(err), 'error');
    return false;
  }
}

export async function markConversationUnread(cid) {
  if (!cid || !uid()) return;
  const { doc, updateDoc } = fns();
  try {
    await updateDoc(doc(db(), 'conversations', cid), { [`unread.${uid()}`]: 1 });
  } catch (err) {
    toast(friendly(err), 'error');
  }
}

export async function markConversationReadNow(cid) {
  if (!cid || !uid()) return;
  const conv = state.conversations.find((c) => c.id === cid);
  if (!conv) return;
  const { doc, updateDoc, serverTimestamp } = fns();
  const updates = { [`unread.${uid()}`]: 0 };
  if (conv.lastMessage?.at) {
    updates[`lastRead.${uid()}`] = serverTimestamp();
    updates[`lastDelivered.${uid()}`] = serverTimestamp();
  }
  try {
    await updateDoc(doc(db(), 'conversations', cid), updates);
  } catch (err) {
    toast(friendly(err), 'error');
  }
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

export async function toggleContact(targetUid) {
  if (!targetUid || targetUid === uid()) return false;
  const { doc, setDoc, deleteDoc, serverTimestamp } = fns();
  const me = uid();
  try {
    if (state.contacts.has(targetUid)) {
      await deleteDoc(doc(db(), 'users', me, 'contacts', targetUid));
      toast('Removed from contacts', 'info', { timeout: 1800 });
      return false;
    }
    await setDoc(doc(db(), 'users', me, 'contacts', targetUid), {
      uid: targetUid,
      addedAt: serverTimestamp(),
    });
    toast('Added to contacts', 'success', { timeout: 1800 });
    return true;
  } catch (err) {
    toast(friendly(err), 'error');
    return state.contacts.has(targetUid);
  }
}

// ---------------------------------------------------------------------------
// Blocking
// ---------------------------------------------------------------------------

export async function blockUser(targetUid, displayName = '') {
  if (!targetUid || targetUid === uid()) return false;
  const name = displayName || state.profiles.get(targetUid)?.displayName || 'this user';
  const ok = await confirmDialog({
    title: 'Block this user?',
    message: `${name} will not be able to exchange direct messages with you, and you will not be able to message them. You can unblock them at any time.`,
    confirmText: 'Block user',
    danger: true,
  });
  if (!ok) return false;
  const { doc, setDoc, deleteDoc, serverTimestamp } = fns();
  const me = uid();
  try {
    await setDoc(doc(db(), 'users', me, 'blocked', targetUid), {
      uid: targetUid,
      blockedAt: serverTimestamp(),
    });
    // Remove from contacts so a blocked user does not stay pinned in the directory.
    await deleteDoc(doc(db(), 'users', me, 'contacts', targetUid)).catch(() => {});
    toast('User blocked', 'info', { timeout: 2000 });
    return true;
  } catch (err) {
    toast(friendly(err), 'error');
    return false;
  }
}

export async function unblockUser(targetUid) {
  if (!targetUid) return false;
  const { doc, deleteDoc } = fns();
  try {
    await deleteDoc(doc(db(), 'users', uid(), 'blocked', targetUid));
    toast('User unblocked', 'success', { timeout: 1800 });
    return true;
  } catch (err) {
    toast(friendly(err), 'error');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Reporting (write-only collection)
// ---------------------------------------------------------------------------

const REPORT_REASONS = [
  { value: 'spam', label: 'Spam or unwanted messages' },
  { value: 'harassment', label: 'Harassment or bullying' },
  { value: 'impersonation', label: 'Impersonation or fake account' },
  { value: 'other', label: 'Something else' },
];

export function openReportModal({ targetType = 'user', targetId = '', label = '' } = {}) {
  const isUser = targetType === 'user';
  const modal = openModal({
    title: isUser ? 'Report user' : 'Report message',
    className: 'modal-sm',
    content: `
      <p class="modal-message">${label ? `Reporting <strong>${escapeHtml(label)}</strong>. ` : ''}Reports are private and reviewed by the MeChat254 team.</p>
      <form id="report-form" class="form-grid" novalidate>
        <div class="field field-full">
          <label for="report-reason">Reason</label>
          <select id="report-reason">${REPORT_REASONS.map((r) => `<option value="${r.value}">${escapeHtml(r.label)}</option>`).join('')}</select>
        </div>
        <div class="field field-full">
          <label for="report-details">Details (optional)</label>
          <textarea id="report-details" rows="3" maxlength="500" placeholder="Tell us what happened"></textarea>
        </div>
        <p id="report-error" class="form-error hidden field-full" role="alert"></p>
        <div class="modal-actions field-full">
          <button type="button" class="btn btn-ghost" data-role="cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Submit report</button>
        </div>
      </form>`,
  });
  const form = modal.body.querySelector('#report-form');
  modal.body.querySelector('[data-role="cancel"]').addEventListener('click', () => modal.close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const reason = form.querySelector('#report-reason').value;
    const details = form.querySelector('#report-details').value.trim().slice(0, 500);
    const errorEl = form.querySelector('#report-error');
    const submitBtn = form.querySelector('button[type="submit"]');
    if (!targetId || typeof targetId !== 'string' || targetId.length > 200) {
      errorEl.textContent = 'This report target is not valid.';
      errorEl.classList.remove('hidden');
      return;
    }
    submitBtn.disabled = true;
    try {
      const { collection, doc, setDoc, serverTimestamp } = fns();
      await setDoc(doc(collection(db(), 'reports')), {
        reporterId: uid(),
        targetType: isUser ? 'user' : 'message',
        targetId,
        reason: REPORT_REASONS.some((r) => r.value === reason) ? reason : 'other',
        details,
        status: 'open',
        createdAt: serverTimestamp(),
      });
      modal.close();
      toast('Report submitted. Thank you for helping keep MeChat254 safe.', 'success', { timeout: 3600 });
    } catch (err) {
      submitBtn.disabled = false;
      errorEl.textContent = friendly(err);
      errorEl.classList.remove('hidden');
    }
  });
}
