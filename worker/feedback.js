// Item 1.3 — thumbs up/down feedback on assistant replies (logged-in users).
// POST /api/feedback upserts one row per (user, conversation, message index);
// rating null clears it. Guests never call this (feedback stays local).

import { corsHeaders } from './chat.js';
import { now, newId, getSessionUser } from './db.js';

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export const FEEDBACK_RATINGS = ['up', 'down'];
const MAX_REASON = 64;
const MAX_DETAIL = 1000;

// Validate + normalize a feedback body. Returns { error } or { value }.
export function validateFeedback(body) {
  if (!body || typeof body !== 'object') return { error: 'Invalid JSON body' };
  const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
  if (!conversationId || conversationId.length > 100) return { error: 'conversationId is required.' };
  if (!Number.isInteger(body.messageIndex) || body.messageIndex < 0) {
    return { error: 'messageIndex must be a non-negative integer.' };
  }
  const rating = body.rating === null || body.rating === undefined ? null : body.rating;
  if (rating !== null && !FEEDBACK_RATINGS.includes(rating)) {
    return { error: 'rating must be "up", "down", or null.' };
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, MAX_REASON) : '';
  const detail = typeof body.detail === 'string' ? body.detail.trim().slice(0, MAX_DETAIL) : '';
  return { value: { conversationId, messageIndex: body.messageIndex, rating, reason, detail } };
}

export async function handleFeedback(request, env) {
  const user = await getSessionUser(request, env);
  if (!user) return json(401, { error: 'Not authenticated.' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'Invalid JSON body' }); }
  const { error, value } = validateFeedback(body);
  if (error) return json(400, { error });

  const owned = await env.DB.prepare(
    'SELECT id FROM chat_conversations WHERE id = ? AND user_id = ?'
  ).bind(value.conversationId, user.id).first();
  if (!owned) return json(404, { error: 'Not found' });

  const ts = now();
  if (value.rating === null) {
    await env.DB.prepare(
      'DELETE FROM chat_feedback WHERE user_id = ? AND conversation_id = ? AND message_index = ?'
    ).bind(user.id, value.conversationId, value.messageIndex).run();
    return json(200, { ok: true, rating: null });
  }

  await env.DB.prepare(
    `INSERT INTO chat_feedback
       (id, user_id, conversation_id, message_index, rating, reason, detail, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, conversation_id, message_index) DO UPDATE SET
       rating = excluded.rating,
       reason = excluded.reason,
       detail = excluded.detail,
       updated_at = excluded.updated_at`
  ).bind(
    newId(), user.id, value.conversationId, value.messageIndex, value.rating,
    value.reason || null, value.detail || null, ts, ts
  ).run();
  return json(200, { ok: true, rating: value.rating });
}
