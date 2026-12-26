// Item 2.1 — image attachments in R2 (binding ATTACHMENTS) with ownership rows
// in D1 (`chat_attachments`). Raw binary uploads only, zero runtime deps.
// When the R2 binding is absent (bucket not created yet) both routes return
// 501 so the rest of the app keeps working.

import { corsHeaders } from './chat.js';
import { getSessionUser, now, newId } from './db.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function json(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function normalizeContentType(raw) {
  return String(raw || '').split(';')[0].trim().toLowerCase();
}

// Magic-byte check so a file can't be stored under a mismatched content type.
export function sniffImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const head6 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  return null;
}

function cleanFilename(raw) {
  let value = String(raw || '').trim();
  try { value = decodeURIComponent(value); } catch { /* keep raw */ }
  value = value.replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return value.slice(0, 120) || 'image';
}

// Reads at most maxBytes from the body; null means the cap was exceeded.
async function readCapped(request, maxBytes) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function uploadAttachment(request, env, user) {
  if (!env.ATTACHMENTS) return json(501, { error: 'Attachment storage is not configured yet.' });
  const contentType = normalizeContentType(request.headers.get('Content-Type'));
  if (!ALLOWED_IMAGE_TYPES.includes(contentType)) {
    return json(415, { error: 'Only PNG, JPEG, WebP and GIF images are supported.' });
  }
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
    return json(413, { error: 'Image is too large (max 5MB).' });
  }
  const body = await readCapped(request, MAX_ATTACHMENT_BYTES);
  if (body === null) return json(413, { error: 'Image is too large (max 5MB).' });
  if (!body.byteLength) return json(400, { error: 'Image body is empty.' });
  if (sniffImageType(body) !== contentType) {
    return json(400, { error: 'Image data does not match the declared type.' });
  }

  const id = newId();
  const key = `chat/${user.id}/${newId()}`;
  const filename = cleanFilename(request.headers.get('X-Filename'));
  try {
    await env.ATTACHMENTS.put(key, body, { httpMetadata: { contentType } });
  } catch (e) {
    console.error('Attachment R2 put failed:', e?.message || e);
    return json(502, { error: 'Could not store the image. Please try again.' });
  }
  try {
    await env.DB.prepare(
      'INSERT INTO chat_attachments (id, user_id, r2_key, filename, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, user.id, key, filename, contentType, body.byteLength, now()).run();
  } catch (e) {
    try { await env.ATTACHMENTS.delete(key); } catch { /* best effort */ }
    console.error('Attachment row insert failed:', e?.message || e);
    return json(500, { error: 'Could not save the image.' });
  }
  return json(201, {
    attachment: { id, name: filename, contentType, size: body.byteLength, url: '/api/attachments/' + id },
  });
}

async function getAttachment(env, user, id) {
  if (!env.ATTACHMENTS) return json(501, { error: 'Attachment storage is not configured yet.' });
  const row = await env.DB.prepare(
    'SELECT id, user_id, r2_key, content_type, filename, size FROM chat_attachments WHERE id = ?'
  ).bind(id).first();
  if (!row || row.user_id !== user.id) return json(404, { error: 'Not found' });
  const object = await env.ATTACHMENTS.get(row.r2_key);
  if (!object) return json(404, { error: 'Not found' });

  const headers = new Headers(corsHeaders);
  headers.set('Content-Type', row.content_type || 'application/octet-stream');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'private, max-age=86400');
  headers.set('Content-Disposition', 'inline; filename="' + String(row.filename || 'image').replace(/["\\]/g, '_') + '"');
  const size = typeof object.size === 'number' ? object.size : row.size;
  if (typeof size === 'number') headers.set('Content-Length', String(size));
  return new Response(object.body, { status: 200, headers });
}

// Router for /api/attachments and /api/attachments/:id (auth required).
export async function handleAttachments(request, env, pathname) {
  const user = await getSessionUser(request, env);
  if (!user) return json(401, { error: 'Sign in to use attachments.' });

  if (pathname === '/api/attachments') {
    if (request.method === 'POST') return uploadAttachment(request, env, user);
    return json(405, { error: 'Method Not Allowed' });
  }
  const match = pathname.match(/^\/api\/attachments\/([^/]+)$/);
  if (match) {
    if (request.method === 'GET') return getAttachment(env, user, decodeURIComponent(match[1]));
    return json(405, { error: 'Method Not Allowed' });
  }
  return json(404, { error: 'Not found' });
}
