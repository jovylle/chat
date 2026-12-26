// Item 2.1 — worker/attachments.js against real SQLite (node:sqlite) + a fake
// in-memory R2 bucket. Run with `npm test`.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleAttachments, sniffImageType, MAX_ATTACHMENT_BYTES } from './attachments.js';
import { hashToken, SESSION_MAX_AGE_MS } from './db.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const GIF = new Uint8Array([...'GIF89a'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0, 0, 0]));
const WEBP = new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, 0], [...'WEBP'].map((c) => c.charCodeAt(0))));

function makeD1(db) {
  return {
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) { params = args; return stmt; },
        async first() {
          const row = db.prepare(sql).get(...params);
          return row ? { ...row } : null;
        },
        async all() {
          return { results: db.prepare(sql).all(...params).map((r) => ({ ...r })) };
        },
        async run() {
          const r = db.prepare(sql).run(...params);
          return { meta: { changes: Number(r.changes) } };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      for (const s of stmts) await s.run();
      return [];
    },
  };
}

function makeR2() {
  const store = new Map();
  return {
    store,
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      store.set(key, { bytes: bytes.slice(), contentType: opts?.httpMetadata?.contentType || '' });
    },
    async get(key) {
      const o = store.get(key);
      if (!o) return null;
      return { body: o.bytes, size: o.bytes.byteLength, httpMetadata: { contentType: o.contentType } };
    },
    async delete(key) { store.delete(key); },
  };
}

const TOKEN_A = 'test-session-token-a';
const TOKEN_B = 'test-session-token-b';

async function setup({ withR2 = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0002_conversations.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0004_attachments.sql', import.meta.url), 'utf8'));
  const insertUser = db.prepare(
    'INSERT INTO chat_users (id, username, password_hash, password_salt, email, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insertUser.run('u1', 'alice', 'x', 'y', null, 1);
  insertUser.run('u2', 'bob', 'x', 'y', null, 1);
  const expires = Date.now() + SESSION_MAX_AGE_MS;
  const insertSession = db.prepare(
    'INSERT INTO chat_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  );
  insertSession.run(await hashToken(TOKEN_A), 'u1', Date.now(), expires);
  insertSession.run(await hashToken(TOKEN_B), 'u2', Date.now(), expires);
  const r2 = makeR2();
  const env = { DB: makeD1(db) };
  if (withR2) env.ATTACHMENTS = r2;
  return { db, env, r2 };
}

function postReq({ token = TOKEN_A, contentType = 'image/png', body = PNG, filename = 'photo.png', headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Cookie = 'session=' + token;
  if (contentType) h['Content-Type'] = contentType;
  if (filename !== null) h['X-Filename'] = encodeURIComponent(filename);
  return new Request('http://x/api/attachments', { method: 'POST', headers: h, body });
}

function getReq(id, token = TOKEN_A) {
  return new Request('http://x/api/attachments/' + id, {
    method: 'GET',
    headers: token ? { Cookie: 'session=' + token } : {},
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('sniffImageType', () => {
  it('recognizes the allowlisted raster signatures', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(GIF)).toBe('image/gif');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    expect(sniffImageType(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(sniffImageType(null)).toBeNull();
  });
});

describe('POST /api/attachments', () => {
  it('requires a session', async () => {
    const { env } = await setup();
    const res = await handleAttachments(postReq({ token: null }), env, '/api/attachments');
    expect(res.status).toBe(401);
  });

  it('returns 501 when the R2 binding is missing', async () => {
    const { env } = await setup({ withR2: false });
    const res = await handleAttachments(postReq(), env, '/api/attachments');
    expect(res.status).toBe(501);
    expect((await res.json()).error).toMatch(/not configured/i);
  });

  it('stores an image in R2 under chat/<userId>/<uuid> and records ownership', async () => {
    const { env, r2, db } = await setup();
    const res = await handleAttachments(postReq({ filename: 'my photo.png' }), env, '/api/attachments');
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.attachment).toMatchObject({
      name: 'my photo.png',
      contentType: 'image/png',
      size: PNG.byteLength,
      url: '/api/attachments/' + data.attachment.id,
    });
    expect(data.attachment.id).toBeTruthy();

    const row = db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(data.attachment.id);
    expect(row.user_id).toBe('u1');
    expect(row.r2_key).toMatch(/^chat\/u1\/[0-9a-f-]{36}$/);
    expect(row.content_type).toBe('image/png');
    expect(row.filename).toBe('my photo.png');
    expect(r2.store.get(row.r2_key).bytes).toEqual(PNG);
  });

  it('accepts png, jpeg, webp and gif only', async () => {
    const { env } = await setup();
    for (const [type, body] of [
      ['image/png', PNG],
      ['image/jpeg', JPEG],
      ['image/webp', WEBP],
      ['image/gif', GIF],
    ]) {
      const res = await handleAttachments(postReq({ contentType: type, body }), env, '/api/attachments');
      expect(res.status).toBe(201);
    }
    const bad = await handleAttachments(postReq({ contentType: 'image/svg+xml', body: PNG }), env, '/api/attachments');
    expect(bad.status).toBe(415);
    const html = await handleAttachments(postReq({ contentType: 'text/html', body: PNG }), env, '/api/attachments');
    expect(html.status).toBe(415);
  });

  it('rejects bytes that do not match the declared type', async () => {
    const { env } = await setup();
    const res = await handleAttachments(postReq({ contentType: 'image/png', body: JPEG }), env, '/api/attachments');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/does not match/i);
  });

  it('enforces the 5MB size cap', async () => {
    const { env } = await setup();
    const huge = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    const res = await handleAttachments(postReq({ body: huge }), env, '/api/attachments');
    expect(res.status).toBe(413);

    const declared = postReq({ body: PNG, headers: { 'Content-Length': String(MAX_ATTACHMENT_BYTES + 1) } });
    const res2 = await handleAttachments(declared, env, '/api/attachments');
    expect(res2.status).toBe(413);
  });
});

describe('GET /api/attachments/:id', () => {
  it('returns the stored image to its owner', async () => {
    const { env } = await setup();
    const created = await (await handleAttachments(postReq(), env, '/api/attachments')).json();
    const id = created.attachment.id;
    const res = await handleAttachments(getReq(id), env, '/api/attachments/' + id);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toContain('private');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  it('hides another user’s attachment and unknown ids with 404', async () => {
    const { env } = await setup();
    const created = await (await handleAttachments(postReq(), env, '/api/attachments')).json();
    const id = created.attachment.id;
    expect((await handleAttachments(getReq(id, TOKEN_B), env, '/api/attachments/' + id)).status).toBe(404);
    expect((await handleAttachments(getReq(id, null), env, '/api/attachments/' + id)).status).toBe(401);
    expect((await handleAttachments(getReq('missing', TOKEN_A), env, '/api/attachments/missing')).status).toBe(404);
  });

  it('returns 501 when the R2 binding is missing', async () => {
    const { env } = await setup();
    const created = await (await handleAttachments(postReq(), env, '/api/attachments')).json();
    const id = created.attachment.id;
    const envNoR2 = { DB: env.DB };
    const res = await handleAttachments(getReq(id), envNoR2, '/api/attachments/' + id);
    expect(res.status).toBe(501);
  });
});
