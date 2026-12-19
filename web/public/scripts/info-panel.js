// MeChat254 — conversation info drawer (DM profile + group management)

import { state } from './state.js';
import {
  $, $$, icon, avatarHtml, escapeHtml, escapeAttr, toast, confirmDialog,
  formatLastSeen,
} from './utils.js';
import { getVisiblePresence } from './presence.js';
import {
  conversationPartner, toggleGroupAdmin, removeGroupMember, updateGroupInfo,
  uploadGroupPhoto, leaveGroup, closeConversation,
} from './chat.js';
import {
  setConvPref, toggleContact, blockUser, unblockUser, clearConversationForMe,
  hideConversationForMe, openReportModal,
} from './social.js';

let overlay = null;
let panel = null;
let bodyEl = null;
let titleEl = null;
let bound = false;
let isOpen = false;

const uid = () => state.authUser?.uid || '';

function currentConv() {
  const active = state.activeConv;
  if (active && active.id === state.activeConvId) return active;
  if (!state.activeConvId) return null;
  return state.conversations.find((c) => c.id === state.activeConvId) || active || null;
}

function profileName(profile, fallback = 'MeChat254 user') {
  return profile?.displayName || fallback;
}

function selfProfile() {
  return state.profile || { displayName: state.authUser?.displayName || 'You', photoURL: state.authUser?.photoURL || '', username: '' };
}

function dmHtml(conv) {
  const otherId = conversationPartner(conv);
  const profile = state.profiles.get(otherId) || { displayName: 'MeChat254 user', photoURL: '', username: '', about: '' };
  const name = profileName(profile);
  const visible = getVisiblePresence(otherId, profile);
  const online = Boolean(visible?.online);
  const presenceText = visible
    ? (online ? 'Online' : (visible.lastChanged ? formatLastSeen(new Date(visible.lastChanged), false) : 'Offline'))
    : '';
  const isContact = state.contacts.has(otherId);
  const isBlocked = state.blocked.has(otherId);
  const pref = state.convPrefs.get(conv.id) || {};
  const canReport = otherId;

  return `
    <div class="info-profile">
      <div class="info-avatar">
        ${avatarHtml(profile.photoURL, name, 'avatar-2xl')}
        ${online && profile.privacy?.showOnline !== false ? '<span class="presence-dot online"></span>' : ''}
      </div>
      <h3 class="info-name">${escapeHtml(name)}</h3>
      ${profile.username ? `<p class="info-handle">@${escapeHtml(profile.username)}</p>` : ''}
      ${presenceText ? `<p class="info-presence">${escapeHtml(presenceText)}</p>` : ''}
      ${profile.about ? `<p class="info-about">${escapeHtml(profile.about)}</p>` : ''}
    </div>

    <div class="info-actions">
      <button type="button" class="info-action" data-info-action="contact" data-uid="${escapeAttr(otherId)}">
        ${icon(isContact ? 'check' : 'userPlus')}
        <span>${isContact ? 'Remove from contacts' : 'Add to contacts'}</span>
      </button>
      <button type="button" class="info-action" data-info-action="mute">
        ${icon(pref.muted ? 'volume' : 'volumeX')}
        <span>${pref.muted ? 'Unmute notifications' : 'Mute notifications'}</span>
      </button>
      <button type="button" class="info-action" data-info-action="clear">
        ${icon('trash')}
        <span>Clear messages for me</span>
      </button>
    </div>

    <div>
      <p class="info-section-title">Privacy &amp; safety</p>
      <div class="info-actions">
        ${canReport ? `<button type="button" class="info-action" data-info-action="report" data-uid="${escapeAttr(otherId)}">${icon('flag')}<span>Report user</span></button>` : ''}
        <button type="button" class="info-action ${isBlocked ? '' : 'danger'}" data-info-action="block" data-uid="${escapeAttr(otherId)}">
          ${icon(isBlocked ? 'check' : 'ban')}
          <span>${isBlocked ? 'Unblock user' : 'Block user'}</span>
        </button>
      </div>
    </div>

    <div class="info-danger-zone">
      <button type="button" class="info-action danger" data-info-action="delete">
        ${icon('trash')}
        <span>Delete chat for me</span>
      </button>
    </div>`;
}

function memberRowHtml(member, conv, isAdmin) {
  const me = uid();
  const isSelf = member.uid === me;
  const isTargetAdmin = (conv.adminIds || []).includes(member.uid);
  return `
    <div class="member-row">
      ${avatarHtml(member.photoURL, member.displayName, 'avatar-sm')}
      <div class="member-info">
        <span class="member-name">${escapeHtml(member.displayName || 'MeChat254 user')}${isTargetAdmin ? '<span class="badge-admin">Admin</span>' : ''}${isSelf ? '<span class="badge-you">You</span>' : ''}</span>
        ${member.username ? `<span class="member-handle">@${escapeHtml(member.username)}</span>` : ''}
      </div>
      ${isAdmin && !isSelf ? `
        <div class="member-actions">
          <button type="button" class="icon-btn" data-info-action="toggle-admin" data-uid="${escapeAttr(member.uid)}" aria-label="${isTargetAdmin ? 'Dismiss as admin' : 'Make admin'}" title="${isTargetAdmin ? 'Dismiss as admin' : 'Make admin'}">${icon('shield')}</button>
          <button type="button" class="icon-btn" data-info-action="remove-member" data-uid="${escapeAttr(member.uid)}" aria-label="Remove from group" title="Remove from group">${icon('x')}</button>
        </div>` : ''}
    </div>`;
}

function groupHtml(conv) {
  const me = uid();
  const isAdmin = (conv.adminIds || []).includes(me);
  const memberIds = conv.memberIds || [];
  const members = memberIds.map((memberId) => {
    if (memberId === me) return { ...selfProfile(), uid: me };
    return state.profiles.get(memberId) || { uid: memberId, displayName: 'MeChat254 user', photoURL: '', username: '' };
  });
  members.sort((a, b) => {
    const aAdmin = (conv.adminIds || []).includes(a.uid) ? 0 : 1;
    const bAdmin = (conv.adminIds || []).includes(b.uid) ? 0 : 1;
    return aAdmin - bAdmin;
  });
  const pref = state.convPrefs.get(conv.id) || {};
  const name = conv.name || 'Group';
  const memberRows = members.map((m) => memberRowHtml(m, conv, isAdmin)).join('');

  return `
    <div class="info-profile">
      <div class="info-avatar info-group-photo">
        ${avatarHtml(conv.photoURL || '', name, 'avatar-2xl')}
        ${isAdmin ? `<button type="button" class="info-photo-btn" data-info-action="change-group-photo" aria-label="Change group photo" title="Change group photo">${icon('camera')}</button>` : ''}
      </div>
      <h3 class="info-name">${escapeHtml(name)}</h3>
      <p class="info-handle">Group · ${memberIds.length} member${memberIds.length === 1 ? '' : 's'}</p>
      ${conv.description ? `<p class="info-about">${escapeHtml(conv.description)}</p>` : ''}
      ${isAdmin ? '<input type="file" id="info-group-photo" accept="image/*" class="sr-only" tabindex="-1" aria-hidden="true">' : ''}
    </div>

    ${isAdmin ? `
      <div>
        <p class="info-section-title">Group details</p>
        <form id="info-group-form" class="info-form">
          <div class="field">
            <label for="info-group-name">Group name</label>
            <input type="text" id="info-group-name" name="name" maxlength="80" value="${escapeAttr(name)}" required>
          </div>
          <div class="field">
            <label for="info-group-description">Description</label>
            <textarea id="info-group-description" name="description" rows="2" maxlength="240" placeholder="What is this group about?">${escapeHtml(conv.description || '')}</textarea>
          </div>
          <div class="info-form-actions">
            <button type="submit" class="btn btn-primary btn-sm">Save changes</button>
          </div>
        </form>
      </div>` : ''}

    <div>
      <p class="info-section-title">Members · ${memberIds.length}</p>
      <div class="member-list">${memberRows}</div>
      ${isAdmin ? `<button type="button" class="info-action" style="margin-top:8px" data-info-action="add-members">${icon('userPlus')}<span>Add members</span></button>` : ''}
    </div>

    <div class="info-actions">
      <button type="button" class="info-action" data-info-action="mute">
        ${icon(pref.muted ? 'volume' : 'volumeX')}
        <span>${pref.muted ? 'Unmute notifications' : 'Mute notifications'}</span>
      </button>
      <button type="button" class="info-action" data-info-action="clear">
        ${icon('trash')}
        <span>Clear messages for me</span>
      </button>
    </div>

    <div class="info-danger-zone">
      <button type="button" class="info-action danger" data-info-action="leave">
        ${icon('logOut')}
        <span>Leave group</span>
      </button>
      <button type="button" class="info-action danger" data-info-action="delete">
        ${icon('trash')}
        <span>Delete chat for me</span>
      </button>
    </div>`;
}

function render() {
  if (!isOpen || !bodyEl) return;
  const conv = currentConv();
  if (!conv) {
    closeInfoPanel();
    return;
  }
  const mine = uid();
  if (!(conv.memberIds || []).includes(mine)) {
    closeInfoPanel();
    return;
  }
  if (titleEl) titleEl.textContent = conv.type === 'group' ? 'Group info' : 'Contact info';
  bodyEl.innerHTML = conv.type === 'group' ? groupHtml(conv) : dmHtml(conv);
}

export function initInfoPanel() {
  if (bound) return;
  bound = true;

  overlay = document.createElement('div');
  overlay.id = 'info-overlay';
  overlay.className = 'info-overlay hidden';
  overlay.innerHTML = `
    <aside class="info-panel" role="dialog" aria-modal="true" aria-labelledby="info-title" tabindex="-1">
      <header class="info-head">
        <h2 id="info-title">Details</h2>
        <button type="button" class="icon-btn" id="info-close-btn" aria-label="Close details">${icon('x')}</button>
      </header>
      <div class="info-body" id="info-body"></div>
    </aside>`;
  document.body.appendChild(overlay);
  panel = overlay.querySelector('.info-panel');
  bodyEl = overlay.querySelector('#info-body');
  titleEl = overlay.querySelector('#info-title');

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeInfoPanel();
  });
  overlay.querySelector('#info-close-btn').addEventListener('click', closeInfoPanel);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      e.stopPropagation();
      closeInfoPanel();
    }
  });

  bodyEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-info-action]');
    if (!btn) return;
    const action = btn.dataset.infoAction;
    const targetUid = btn.dataset.uid || '';
    if (action === 'change-group-photo') {
      bodyEl.querySelector('#info-group-photo')?.click();
      return;
    }
    handleAction(action, targetUid, btn);
  });

  bodyEl.addEventListener('change', (e) => {
    if (e.target.id === 'info-group-photo') {
      const file = e.target.files?.[0];
      e.target.value = '';
      const conv = currentConv();
      if (file && conv?.type === 'group') uploadGroupPhoto(conv.id, file);
    }
  });

  bodyEl.addEventListener('submit', async (e) => {
    if (e.target.id !== 'info-group-form') return;
    e.preventDefault();
    const conv = currentConv();
    if (!conv) return;
    const fd = new FormData(e.target);
    const saveBtn = e.target.querySelector('button[type="submit"]');
    if (saveBtn) saveBtn.disabled = true;
    const ok = await updateGroupInfo(conv.id, {
      name: String(fd.get('name') || ''),
      description: String(fd.get('description') || ''),
    });
    if (saveBtn) saveBtn.disabled = false;
    if (ok) {
      toast('Group updated', 'success', { timeout: 1800 });
      if (document.activeElement && bodyEl.contains(document.activeElement)) document.activeElement.blur();
      refreshInfoPanel(true);
    }
  });
}

async function handleAction(action, targetUid, btn) {
  const conv = currentConv();
  if (!conv) return;
  const cid = conv.id;
  const pref = state.convPrefs.get(cid) || {};
  const profile = state.profiles.get(targetUid);
  const name = profileName(profile);

  if (action === 'contact') {
    await toggleContact(targetUid);
    refreshInfoPanel(true);
    return;
  }
  if (action === 'mute') {
    try {
      await setConvPref(cid, { muted: !pref.muted });
      toast(pref.muted ? 'Notifications unmuted' : 'Notifications muted', 'info', { timeout: 1800 });
      refreshInfoPanel(true);
    } catch (err) {
      toast(err?.message || 'Could not update notification preference.', 'error');
    }
    return;
  }
  if (action === 'block') {
    if (state.blocked.has(targetUid)) await unblockUser(targetUid);
    else await blockUser(targetUid, name);
    refreshInfoPanel(true);
    return;
  }
  if (action === 'report') {
    openReportModal({ targetType: 'user', targetId: targetUid, label: name });
    return;
  }
  if (action === 'clear') {
    await clearConversationForMe(cid);
    return;
  }
  if (action === 'delete') {
    const ok = await hideConversationForMe(cid);
    if (ok) closeInfoPanel();
    return;
  }
  if (action === 'add-members') {
    document.dispatchEvent(new CustomEvent('mechat:request-add-members', { detail: { cid } }));
    return;
  }
  if (action === 'toggle-admin') {
    if (btn) btn.disabled = true;
    await toggleGroupAdmin(cid, targetUid);
    if (btn) btn.disabled = false;
    setTimeout(() => refreshInfoPanel(true), 350);
    return;
  }
  if (action === 'remove-member') {
    const ok = await confirmDialog({
      title: 'Remove member?',
      message: `${name} will be removed from “${conv.name || 'this group'}”.`,
      confirmText: 'Remove',
      danger: true,
    });
    if (!ok) return;
    await removeGroupMember(cid, targetUid);
    setTimeout(() => refreshInfoPanel(true), 350);
    return;
  }
  if (action === 'leave') {
    const left = await leaveGroup(cid);
    if (left) {
      closeInfoPanel();
      await closeConversation();
    }
  }
}

export function openInfoPanel() {
  if (!overlay) initInfoPanel();
  isOpen = true;
  overlay.classList.remove('hidden');
  render();
  requestAnimationFrame(() => {
    overlay.classList.add('show');
    overlay.querySelector('#info-close-btn')?.focus({ preventScroll: true });
  });
}

export function closeInfoPanel() {
  if (!overlay || !isOpen) return;
  isOpen = false;
  overlay.classList.remove('show');
  setTimeout(() => {
    if (!isOpen) overlay.classList.add('hidden');
  }, 180);
}

export function isInfoPanelOpen() {
  return isOpen;
}

/**
 * Re-render the drawer when conversation/profile/contact state changes.
 * Skips re-rendering while the user is typing in one of its form fields.
 */
export function refreshInfoPanel(force = false) {
  if (!isOpen) return;
  if (!force) {
    const active = document.activeElement;
    if (active && bodyEl?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
  }
  render();
}
