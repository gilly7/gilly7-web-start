// Compatibility entry point.
// MeChat254 uses a single service worker at /sw.js that handles both the PWA
// app-shell cache and Firebase Cloud Messaging background messages.
importScripts('/sw.js');
