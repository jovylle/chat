// Chat Assistant Box — Cloudflare Worker entrypoint.
//
// One Worker serves both the API and the static PWA:
//   /api/*  → handled here (wrangler `run_worker_first: ["/api/*"]`)
//   else    → env.ASSETS.fetch(request) serves public/ verbatim, with the
//             single-page-application fallback configured in wrangler.jsonc.
//
// Bindings (see wrangler.jsonc): ASSETS (static), DB (D1), ATTACHMENTS (R2,
// Phase 4). Secrets: GATEWAY_TOKEN + SESSION_SECRET; var: GATEWAY_URL.

import { handleChat, handleModels, corsHeaders } from './chat.js';
import { handleAuth } from './auth.js';
import { handleAttachments } from './attachments.js';
import { handleConversations, persistChatTurn } from './conversations.js';
import { handleFeedback } from './feedback.js';
import { handleMemories } from './memory.js';
import { handleProjects } from './projects.js';
import { handleResearch } from './research.js';
import { handleShares } from './share.js';
import { handleImageGen } from './image-gen.js';
import { getSessionUser } from './db.js';

// Browser origins allowed to read /api/* responses. Same-origin app, staging
// host, and local dev. Non-browser callers (curl, servers) send no Origin and
// are unaffected. A browser app on a new origin must be added here.
export const ALLOWED_ORIGINS = new Set([
  'https://chat.uft1.com',
  'https://chat-assistant-box.jovyllebermudez.workers.dev',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
]);

// Reflect an allowlisted Origin onto the response; otherwise leave the
// response without ACAO so browsers block cross-origin reads. All downstream
// handlers return through here, so no per-handler CORS code is needed.
export function withCors(request, res) {
  const origin = request.headers.get('Origin');
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return res;
  const headers = new Headers(res.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function notFound() {
  return new Response(JSON.stringify({ error: 'Not found' }), {
    status: 404,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // Everything outside /api/* is a static asset. (With run_worker_first
    // scoped to /api/*, the Worker isn't even invoked for those — this is a
    // belt-and-suspenders fallback.)
    if (!pathname.startsWith('/api/')) {
      // Public share links: /s/<token> renders the static share.html shell
      // (its script reads the token from the URL and fetches /api/shares/:id).
      // Assets serve the shell at its clean URL `/share` (/share.html 307s there).
      if (pathname === '/s' || pathname.startsWith('/s/')) {
        return env.ASSETS.fetch(new Request(new URL('/share', url).toString(), request));
      }
      return env.ASSETS.fetch(request);
    }

    // CORS preflight for any API route.
    if (request.method === 'OPTIONS') {
      return withCors(request, new Response('', { status: 200, headers: corsHeaders }));
    }

    // --- API routing ---------------------------------------------------------
    if (pathname === '/api/models' && request.method === 'GET') {
      return withCors(request, handleModels(env));
    }

    if (pathname === '/api/chat' && request.method === 'POST') {
      // Logged-in users get their chat turns persisted to D1 (guests don't).
      const user = await getSessionUser(request, env);
      const persist = user
        ? (data) => persistChatTurn(env, user.id, data)
        : null;
      return withCors(request, await handleChat(request, env, ctx, persist, user));
    }

    if (pathname === '/api/research') {
      return withCors(request, await handleResearch(request, env, ctx));
    }

    if (pathname.startsWith('/api/auth/')) {
      return withCors(request, await handleAuth(request, env, pathname));
    }

    if (pathname === '/api/conversations' || pathname.startsWith('/api/conversations/') || pathname === '/api/sync/import') {
      return withCors(request, await handleConversations(request, env, pathname));
    }

    if (pathname === '/api/attachments' || pathname.startsWith('/api/attachments/')) {
      return withCors(request, await handleAttachments(request, env, pathname));
    }

    if (pathname === '/api/feedback' && request.method === 'POST') {
      return withCors(request, await handleFeedback(request, env));
    }

    if (pathname === '/api/memories' || pathname.startsWith('/api/memories/')) {
      return withCors(request, await handleMemories(request, env, pathname));
    }

    if (pathname === '/api/projects' || pathname.startsWith('/api/projects/')) {
      return withCors(request, await handleProjects(request, env, pathname));
    }

    if (pathname === '/api/shares' || pathname.startsWith('/api/shares/')) {
      return withCors(request, await handleShares(request, env, pathname));
    }

    if (pathname === '/api/images/generate') {
      return withCors(request, await handleImageGen(request, env, pathname));
    }

    return withCors(request, notFound());
  },
};
