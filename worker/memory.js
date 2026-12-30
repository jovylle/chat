// Item 2.3 — saved memory (logged-in users).
// CRUD over chat_memories (every query scoped to the session user) plus the
// chat-prompt helper that prepends saved memories as a system message.
// Memory text is user-supplied personal context: never log it.

import { corsHeaders } from './chat.js';
import { now, newId, getSessionUser } from './db.js';

export const MAX_MEMORIES = 50;
export const MAX_MEMORY_LEN = 300;

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Collapse whitespace and trim; non-strings become ''.
export function normalizeMemoryText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

// Validate a single memory text. Returns { error } or { value }.
export function validateMemoryText(text) {
  const value = normalizeMemoryText(text);
  if (!value) return { error: 'Memory text is required.' };
  if (value.length > MAX_MEMORY_LEN) {
    return { error: `Memory must be ${MAX_MEMORY_LEN} characters or fewer.` };
  }
  return { value };
}

// Build the system message prepended to the chat prompt from the client's
// `memories` list. Defensive: strings only, trimmed, deduped (case-insensitive),
// each <= 300 chars, at most 50 items. Returns null when nothing usable.
export function buildMemorySystemMessage(memories) {
  if (!Array.isArray(memories)) return null;
  const seen = new Set();
  const items = [];
  for (const raw of memories) {
    if (typeof raw !== 'string') continue;
    const text = normalizeMemoryText(raw).slice(0, MAX_MEMORY_LEN);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(text);
    if (items.length >= MAX_MEMORIES) break;
  }
  if (!items.length) return null;
  return {
    role: 'system',
    content: 'Things the user asked you to remember about them:\n' + items.map((t) => '- ' + t).join('\n'),
  };
}

const rowToMemory = (r) => ({ id: r.id, text: r.text, created_at: r.created_at, updated_at: r.updated_at });

const SELECT_COLS = 'id, text, created_at, updated_at';

async function listMemories(env, userId) {
  const { results } = await env.DB.prepare(
    `SELECT ${SELECT_COLS} FROM chat_memories WHERE user_id = ? ORDER BY created_at ASC, id ASC`
  ).bind(userId).all();
  return json(200, { memories: (results || []).map(rowToMemory) });
}

async function createMemory(env, userId, body) {
  const { error, value } = validateMemoryText(body && body.text);
  if (error) return json(400, { error });

  const existing = await env.DB.prepare(
    `SELECT ${SELECT_COLS} FROM chat_memories WHERE user_id = ? AND lower(text) = lower(?)`
  ).bind(userId, value).first();
  if (existing) return json(200, { memory: rowToMemory(existing), duplicate: true });

  const countRow = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM chat_memories WHERE user_id = ?'
  ).bind(userId).first();
  if ((countRow && countRow.n ? countRow.n : 0) >= MAX_MEMORIES) {
    return json(400, { error: `Memory limit reached (${MAX_MEMORIES}). Delete one first.` });
  }

  const id = newId();
  const ts = now();
  await env.DB.prepare(
    `INSERT INTO chat_memories (id, user_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).bind(id, userId, value, ts, ts).run();
  return json(201, { memory: { id, text: value, created_at: ts, updated_at: ts } });
}

async function patchMemory(env, userId, id, body) {
  const { error, value } = validateMemoryText(body && body.text);
  if (error) return json(400, { error });

  const owned = await env.DB.prepare(
    'SELECT id FROM chat_memories WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first();
  if (!owned) return json(404, { error: 'Not found' });

  const dupe = await env.DB.prepare(
    'SELECT id FROM chat_memories WHERE user_id = ? AND lower(text) = lower(?) AND id != ?'
  ).bind(userId, value, id).first();
  if (dupe) return json(409, { error: 'That memory already exists.' });

  const ts = now();
  await env.DB.prepare(
    'UPDATE chat_memories SET text = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(value, ts, id, userId).run();
  const row = await env.DB.prepare(
    `SELECT ${SELECT_COLS} FROM chat_memories WHERE id = ? AND user_id = ?`
  ).bind(id, userId).first();
  return json(200, { memory: rowToMemory(row) });
}

async function deleteMemory(env, userId, id) {
  const res = await env.DB.prepare(
    'DELETE FROM chat_memories WHERE id = ? AND user_id = ?'
  ).bind(id, userId).run();
  if (!res.meta.changes) return json(404, { error: 'Not found' });
  return json(200, { ok: true });
}

async function readJson(request) {
  try {
    return { body: await request.json() };
  } catch {
    return { error: 'Invalid JSON body' };
  }
}

// Router for /api/memories and /api/memories/:id. Auth required for all methods.
export async function handleMemories(request, env, pathname) {
  const user = await getSessionUser(request, env);
  if (!user) return json(401, { error: 'Not authenticated.' });
  const method = request.method;

  if (pathname === '/api/memories') {
    if (method === 'GET') return listMemories(env, user.id);
    if (method === 'POST') {
      const { body, error } = await readJson(request);
      if (error) return json(400, { error });
      return createMemory(env, user.id, body);
    }
    return json(404, { error: 'Not found' });
  }

  let id;
  try {
    id = decodeURIComponent(pathname.slice('/api/memories/'.length));
  } catch {
    return json(404, { error: 'Not found' });
  }
  if (!id || id.includes('/')) return json(404, { error: 'Not found' });

  if (method === 'PATCH') {
    const { body, error } = await readJson(request);
    if (error) return json(400, { error });
    return patchMemory(env, user.id, id, body);
  }
  if (method === 'DELETE') return deleteMemory(env, user.id, id);
  return json(404, { error: 'Not found' });
}
