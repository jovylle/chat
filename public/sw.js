const CACHE_NAME = 'chat-assistant-box-shell-v28';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/css/app.css',
  '/js/models-and-state.js',
  '/js/storage-and-sync.js',
  '/js/chat-stream.js',
  '/js/render-and-markdown.js',
  '/js/ui-events.js',
  '/js/feat-shortcuts.js',
  '/js/feat-search.js',
  '/js/feat-folders.js',
  '/js/feat-projects.js',
  '/js/feat-artifacts.js',
  '/js/feat-code-exec.js',
  '/js/feat-code-blocks.js',
  '/js/feat-auto-titles.js',
  '/js/feat-edit-resend.js',
  '/js/feat-math-diagrams.js',
  '/js/feat-versions.js',
  '/js/feat-feedback.js',
  '/js/feat-continue.js',
  '/js/feat-memory.js',
  '/js/feat-dictation.js',
  '/js/feat-attachments.js',
  '/js/feat-web-search.js',
  '/js/feat-deep-research.js',
  '/js/feat-share.js',
  '/js/feat-image-gen.js',
  '/js/feat-voice-mode.js',
  '/styles.css',
  '/prism.css',
  '/prism.js',
  '/manifest.webmanifest',
  '/chat-assistant-box-icon.png',
  '/chat-assistant-box-icon-192.png',
  '/chat-assistant-box-screenshot.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache or intercept the API (auth, chat SSE, sync). Always go to
  // network so streaming and session cookies work correctly.
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).catch(() => caches.match('/index.html'));
    })
  );
});
