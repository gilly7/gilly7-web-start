// MeChat254 — media helpers: image compression, uploads with progress, voice recorder

import { state } from './state.js';

const MAX_CHAT_FILE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_INPUT_BYTES = 30 * 1024 * 1024;
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

const ALLOWED_DOC_MIME = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/x-zip-compressed',
  'application/rtf',
]);

export const DOC_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.rtf';

// Browsers sometimes report an empty MIME type for documents picked from the
// file system. Map the allowed extensions to the same MIME types accepted by
// storage.rules so uploads are never sent as application/octet-stream.
const EXTENSION_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
  rtf: 'application/rtf',
};

export function documentContentType(file) {
  const reported = (file?.type || '').toLowerCase();
  if (ALLOWED_DOC_MIME.has(reported)) return reported;
  const ext = String(file?.name || '').toLowerCase().split('.').pop();
  return EXTENSION_MIME[ext] || 'application/octet-stream';
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read image'));
    };
    img.src = url;
  });
}

export async function compressImage(file, { maxDim = 1600, quality = 0.82, maxBytes = 2.5 * 1024 * 1024 } = {}) {
  // GIFs/SVGs are left untouched (animated GIFs would lose animation).
  if (file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  let img;
  try {
    img = await loadImageFromFile(file);
  } catch {
    return file;
  }
  let { naturalWidth: width, naturalHeight: height } = img;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  // White matte for transparent PNGs converted to JPEG.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  const targetType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  let blob = await new Promise((resolve) => canvas.toBlob(resolve, targetType, quality));
  if (!blob) return file;
  // If PNG is still heavy, fall back to JPEG.
  if (blob.size > maxBytes && targetType === 'image/png') {
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  }
  // Try progressively lower quality once if still too large.
  if (blob && blob.size > maxBytes) {
    const smaller = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.65));
    if (smaller && smaller.size < blob.size) blob = smaller;
  }
  return blob || file;
}

export function validateImageFile(file) {
  if (!file) return 'No file selected';
  if (!file.type.startsWith('image/')) return 'Only image files are supported';
  if (file.size > MAX_IMAGE_INPUT_BYTES) return 'Image is too large (max 30 MB before optimisation)';
  return null;
}

export function validateAvatarFile(file) {
  if (!file) return 'No file selected';
  if (!file.type.startsWith('image/')) return 'Profile photo must be an image';
  if (file.size > MAX_AVATAR_BYTES) return 'Image is too large (max 10 MB)';
  return null;
}

export function validateDocFile(file) {
  if (!file) return 'No file selected';
  if (file.size > MAX_CHAT_FILE_BYTES) return 'File is too large (max 25 MB)';
  const ok = ALLOWED_DOC_MIME.has(file.type) || /\.(pdf|docx?|xlsx?|pptx?|txt|csv|zip|rtf)$/i.test(file.name);
  if (!ok) return 'File type is not supported';
  return null;
}

export function validateChatMediaBlob(blob, filename = 'file') {
  if (!blob) return 'No data';
  if (blob.size > MAX_CHAT_FILE_BYTES) return 'File is too large (max 25 MB)';
  return null;
}

export function fileKindLabel(file) {
  if (!file) return '';
  if (file.type.startsWith('image/')) return 'Image';
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')) return 'PDF';
  if (file.type.startsWith('audio/')) return 'Audio';
  if (file.type.startsWith('video/')) return 'Video';
  return 'Document';
}

/**
 * Upload arbitrary data to a Storage path with progress reporting.
 * Resolves with { url, path, size }.
 */
export function uploadToStorage(path, data, { contentType, onProgress } = {}) {
  const fb = state.fb;
  if (!fb?.storage) return Promise.reject(new Error('Storage unavailable'));
  const { ref, uploadBytesResumable, getDownloadURL } = fb.storageMod;
  return new Promise((resolve, reject) => {
    let task;
    try {
      task = uploadBytesResumable(ref(fb.storage, path), data, contentType ? { contentType } : undefined);
    } catch (err) {
      reject(err);
      return;
    }
    task.on(
      'state_changed',
      (snap) => {
        const pct = snap.totalBytes ? Math.round((snap.bytesTransferred / snap.totalBytes) * 100) : 0;
        onProgress?.(pct, snap.bytesTransferred, snap.totalBytes, snap.state);
      },
      (err) => reject(err),
      async () => {
        try {
          const url = await getDownloadURL(task.snapshot.ref);
          resolve({ url, path, size: task.snapshot.metadata?.size || data.size || 0 });
        } catch (err) {
          reject(err);
        }
      }
    );
  });
}

export function chatMediaPath(conversationId, uid, filename) {
  const safe = String(filename || 'file').replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'file';
  return `chatMedia/${conversationId}/${uid}/${Date.now()}_${safe}`;
}

// ---------------------------------------------------------------------------
// Voice notes (MediaRecorder)
// ---------------------------------------------------------------------------

function pickAudioMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const type of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch { /* ignore */ }
  }
  return '';
}

export function isVoiceRecordingSupported() {
  return Boolean(
    navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== 'undefined' &&
    pickAudioMime()
  );
}

export class VoiceRecorder {
  constructor() {
    this.mediaRecorder = null;
    this.stream = null;
    this.chunks = [];
    this.mimeType = '';
    this.startTime = 0;
    this.stopped = false;
  }

  static isSupported() {
    return isVoiceRecordingSupported();
  }

  async start() {
    if (!isVoiceRecordingSupported()) {
      throw new Error('Voice recording is not supported in this browser');
    }
    this.mimeType = pickAudioMime();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.chunks = [];
    this.stopped = false;
    this.mediaRecorder = new MediaRecorder(this.stream, this.mimeType ? { mimeType: this.mimeType } : undefined);
    this.mediaRecorder.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data);
    });
    this.startTime = Date.now();
    this.mediaRecorder.start(250);
  }

  get elapsedMs() {
    return this.startTime ? Date.now() - this.startTime : 0;
  }

  stop() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder || this.stopped) {
        reject(new Error('Recorder is not active'));
        return;
      }
      this.stopped = true;
      const durationMs = this.elapsedMs;
      const recorder = this.mediaRecorder;
      recorder.addEventListener('stop', () => {
        const blob = new Blob(this.chunks, { type: this.mimeType || 'audio/webm' });
        this._release();
        resolve({ blob, durationMs, mimeType: blob.type || this.mimeType || 'audio/webm' });
      }, { once: true });
      try {
        recorder.stop();
      } catch (err) {
        this._release();
        reject(err);
      }
    });
  }

  cancel() {
    try {
      if (this.mediaRecorder && !this.stopped && this.mediaRecorder.state !== 'inactive') {
        this.stopped = true;
        this.mediaRecorder.stop();
      }
    } catch { /* ignore */ }
    this.chunks = [];
    this._release();
  }

  _release() {
    this.startTime = 0;
    if (this.stream) {
      this.stream.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* ignore */ }
      });
      this.stream = null;
    }
    this.mediaRecorder = null;
  }
}

export function setMediaSessionEnabled() {
  return 'mediaSession' in navigator;
}
