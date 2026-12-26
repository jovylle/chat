// Item 2.5 — read-only share links.
// POST   /api/shares       (auth) snapshot an owned conversation into chat_shares
// GET    /api/shares       (auth) list the caller's active links
// DELETE /api/shares/:id   (auth, owner) revoke a link
// GET    /api/shares/:id   (public) JSON snapshot; 404 when unknown/revoked
// Snapshots keep only role, content, timestamps and a model label — never
// attachments, emails, keys or other message fields.

import { corsHeaders } from './chat.js';
import { now, getSessionUser } from './db.js';

const MAX_SNAPSHOT_BYTES = 1024 * 1024; // 1 MB
const MAX_TITLE = 200;
const MAX_MODEL = 100;
const MAX_BODY_BYTES = MAX_SNAPSHOT_BYTES * 2; // JSON escaping can double size
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// 16 random bytes → 22-char base64url (no padding).
export function shareToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// Allow-list what a snapshot may contain. Returns { error, status } or { value }.
export function buildSnapshot(body, fallbackTitle) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Invalid JSON body', status: 400 };
  }
  if (!Array.isArray(body.messages)) return { error: 'messages is required.', status: 400 };

  const messages = [];
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'user' || m.role === 'assistant' ? m.role : null;
    if (!role || typeof m.content !== 'string') continue;
    const msg = { role, content: m.content };
    const ts = m.createdAt ?? m.timestamp ?? m.created;
    if (typeof ts === 'number' && Number.isFinite(ts)) msg.createdAt = ts;
    const model = cleanText(m.model, MAX_MODEL);
    if (model) msg.model = model;
    messages.push(msg);
  }
  if (!messages.length) return { error: 'No messages to share.', status: 400 };

  const title = cleanText(body.title, MAX_TITLE) || cleanText(fallbackTitle, MAX_TITLE) || 'New Chat';
  return { value: { title, model: cleanText(body.model, MAX_MODEL), createdAt: now(), messages } };
}

async function createShare(request, env, user) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return json(413, { error: 'Snapshot too large (max 1 MB).' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid JSON body' }); }
  const conversationId = typeof body?.conversationId === 'string' ? body.conversationId.trim() : '';
  if (!conversationId || conversationId.length > 100) {
    return json(400, { error: 'conversationId is required.' });
  }

  const owned = await env.DB.prepare(
    'SELECT id, title FROM chat_conversations WHERE id = ? AND user_id = ?'
  ).bind(conversationId, user.id).first();
  if (!owned) return json(404, { error: 'Not found' });

  const { error, status, value } = buildSnapshot(body, owned.title);
  if (error) return json(status, { error });

  const snapshotJson = JSON.stringify(value);
  if (new TextEncoder().encode(snapshotJson).length > MAX_SNAPSHOT_BYTES) {
    return json(413, { error: 'Snapshot too large (max 1 MB).' });
  }

  const id = shareToken();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO chat_shares (id, user_id, conversation_id, title, snapshot_json, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`
  ).bind(id, user.id, conversationId, value.title, snapshotJson, ts).run();

  return json(201, {
    id,
    url: '/s/' + id,
    share: {
      id,
      conversationId,
      title: value.title,
      model: value.model,
      createdAt: ts,
      messageCount: value.messages.length,
    },
  });
}

async function listShares(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT id, conversation_id, title, created_at
       FROM chat_shares
      WHERE user_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC`
  ).bind(user.id).all();
  return json(200, {
    shares: (results || []).map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      title: r.title || 'New Chat',
      createdAt: r.created_at,
    })),
  });
}

async function revokeShare(env, user, id) {
  const res = await env.DB.prepare(
    'UPDATE chat_shares SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
  ).bind(now(), id, user.id).run();
  if (!res.meta.changes) return json(404, { error: 'Not found' });
  return json(200, { ok: true });
}

async function getPublicShare(env, id) {
  const row = await env.DB.prepare(
    'SELECT id, title, snapshot_json, created_at FROM chat_shares WHERE id = ? AND revoked_at IS NULL'
  ).bind(id).first();
  if (!row) return json(404, { error: 'Not found' });
  let snapshot;
  try { snapshot = JSON.parse(row.snapshot_json); } catch { return json(404, { error: 'Not found' }); }
  const payload = {
    id: row.id,
    title: row.title || snapshot.title || 'Shared chat',
    model: snapshot.model || '',
    createdAt: row.created_at,
    messages: Array.isArray(snapshot.messages) ? snapshot.messages : [],
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

// Router for /api/shares and /api/shares/:id.
export async function handleShares(request, env, pathname) {
  const method = request.method;

  if (pathname === '/api/shares') {
    if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method Not Allowed' });
    const user = await getSessionUser(request, env);
    if (!user) return json(401, { error: 'Not authenticated.' });
    return method === 'GET' ? listShares(env, user) : createShare(request, env, user);
  }

  const m = pathname.match(/^\/api\/shares\/([^/]+)$/);
  if (!m) return json(404, { error: 'Not found' });
  let id;
  try { id = decodeURIComponent(m[1]); } catch { return json(404, { error: 'Not found' }); }

  if (method === 'GET') {
    return TOKEN_RE.test(id) ? getPublicShare(env, id) : json(404, { error: 'Not found' });
  }
  if (method === 'DELETE') {
    const user = await getSessionUser(request, env);
    if (!user) return json(401, { error: 'Not authenticated.' });
    return revokeShare(env, user, id);
  }
  return json(405, { error: 'Method Not Allowed' });
}
