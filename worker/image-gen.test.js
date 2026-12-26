// Item 3.3 — worker/image-gen.js against real SQLite (node:sqlite) + a fake AI
// binding and fake R2 bucket. Run with `npm test`.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  handleImageGen, validatePrompt, normalizeSteps, IMAGE_MODEL,
  MAX_PROMPT_CHARS, DAILY_IMAGE_LIMIT, USAGE_WINDOW_MS,
} from './image-gen.js';
import { hashToken, SESSION_MAX_AGE_MS } from './db.js';
import worker from './index.js';

// 1x1 PNG (valid signature for sniffImageType).
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));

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

function makeAI({ image = PNG_B64, error = null } = {}) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      if (error) throw error;
      return { image };
    },
  };
}

const TOKEN_A = 'image-gen-token-a';
const TOKEN_B = 'image-gen-token-b';

async function setup({ withR2 = true, withAI = true, aiOpts = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0002_conversations.sql', '0004_attachments.sql', '0007_image_gen.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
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

  const ai = withAI ? makeAI(aiOpts) : null;
  const r2 = makeR2();
  const env = { DB: makeD1(db) };
  if (ai) env.AI = ai;
  if (withR2) env.ATTACHMENTS = r2;
  return { db, env, ai, r2 };
}

// Worker.fetch needs env.ASSETS only for non-API paths; API routing works without it.
function imageReq({ token = TOKEN_A, body = { prompt: 'a red fox' }, method = 'POST', rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Cookie = 'session=' + token;
  const init = { method, headers: h };
  if (method === 'POST') {
    h['Content-Type'] = 'application/json';
    init.body = rawBody !== undefined ? rawBody : JSON.stringify(body);
  }
  return new Request('http://x/api/images/generate', init);
}

function seedUsage(db, userId, count, createdAt) {
  const stmt = db.prepare('INSERT INTO chat_image_gen_usage (id, user_id, created_at) VALUES (?, ?, ?)');
  for (let i = 0; i < count; i++) stmt.run(`${userId}-seed-${createdAt}-${i}`, userId, createdAt);
}

afterEach(() => vi.restoreAllMocks());

describe('validatePrompt / normalizeSteps', () => {
  it('validates required prompt and the 1000-char cap', () => {
    expect(validatePrompt('').error).toMatch(/required/i);
    expect(validatePrompt('   ').error).toMatch(/required/i);
    expect(validatePrompt(42).error).toMatch(/required/i);
    expect(validatePrompt('x'.repeat(MAX_PROMPT_CHARS)).prompt).toHaveLength(1000);
    expect(validatePrompt('x'.repeat(MAX_PROMPT_CHARS + 1)).error).toMatch(/1000/);
  });

  it('clamps steps to 1..8 with default 4', () => {
    expect(normalizeSteps(undefined)).toBe(4);
    expect(normalizeSteps(null)).toBe(4);
    expect(normalizeSteps('')).toBe(4);
    expect(normalizeSteps('abc')).toBe(4);
    expect(normalizeSteps(2)).toBe(2);
    expect(normalizeSteps(99)).toBe(8);
    expect(normalizeSteps(0)).toBe(1);
    expect(normalizeSteps(-5)).toBe(1);
    expect(normalizeSteps(4.9)).toBe(4);
  });
});

describe('POST /api/images/generate', () => {
  it('requires a session', async () => {
    const { env, ai } = await setup();
    const res = await handleImageGen(imageReq({ token: null }), env, '/api/images/generate');
    expect(res.status).toBe(401);
    expect(ai.calls).toHaveLength(0);
  });

  it('rejects missing / non-string prompts without calling the model', async () => {
    const { env, ai } = await setup();
    const res = await handleImageGen(imageReq({ body: { prompt: '   ' } }), env, '/api/images/generate');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/required/i);
    const res2 = await handleImageGen(imageReq({ rawBody: 'not json' }), env, '/api/images/generate');
    expect(res2.status).toBe(400);
    expect(ai.calls).toHaveLength(0);
  });

  it('rejects prompts over 1000 characters', async () => {
    const { env, ai, db } = await setup();
    const res = await handleImageGen(imageReq({ body: { prompt: 'x'.repeat(MAX_PROMPT_CHARS + 1) } }), env, '/api/images/generate');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/1000/);
    expect(ai.calls).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage').get().n).toBe(0);
  });

  it('returns 501 when the AI binding is absent', async () => {
    const { env, db } = await setup({ withAI: false });
    expect(env.AI).toBeUndefined();
    const res = await handleImageGen(imageReq(), env, '/api/images/generate');
    expect(res.status).toBe(501);
    expect((await res.json()).error).toMatch(/not configured/i);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage').get().n).toBe(0);
  });

  it('generates, stores in R2 + chat_attachments, and returns id + url', async () => {
    const { env, ai, r2, db } = await setup();
    const res = await handleImageGen(imageReq({ body: { prompt: '  a red fox  ' } }), env, '/api/images/generate');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBeTruthy();
    expect(data.url).toBe('/api/attachments/' + data.id);
    expect(data.dataUrl).toBeUndefined();
    expect(data.remaining).toBe(DAILY_IMAGE_LIMIT - 1);
    expect(data.limit).toBe(DAILY_IMAGE_LIMIT);
    expect(data.resetAt).toBeGreaterThan(Date.now());
    expect(data.contentType).toBe('image/png');

    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0].model).toBe(IMAGE_MODEL);
    expect(ai.calls[0].input).toEqual({ prompt: 'a red fox', steps: 4 });

    const row = db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(data.id);
    expect(row.user_id).toBe('u1');
    expect(row.content_type).toBe('image/png');
    expect(row.r2_key).toMatch(/^chat\/u1\/[0-9a-f-]{36}$/);
    expect(r2.store.get(row.r2_key).bytes).toEqual(PNG_BYTES);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage WHERE user_id = ?').get('u1').n).toBe(1);
  });

  it('clamps steps to 8 when the model is called', async () => {
    const { env, ai } = await setup();
    await handleImageGen(imageReq({ body: { prompt: 'a fox', steps: 50 } }), env, '/api/images/generate');
    expect(ai.calls[0].input.steps).toBe(8);
  });

  it('falls back to a data URL when R2 is not bound', async () => {
    const { env, db } = await setup({ withR2: false });
    const res = await handleImageGen(imageReq(), env, '/api/images/generate');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBeUndefined();
    expect(data.url).toBeUndefined();
    expect(data.dataUrl).toBe('data:image/png;base64,' + PNG_B64);
    expect(data.remaining).toBe(DAILY_IMAGE_LIMIT - 1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_attachments').get().n).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage').get().n).toBe(1);
  });

  it('enforces 20 images per rolling 24h with resetAt and Retry-After', async () => {
    const { env, ai, db } = await setup();
    const now = Date.now();
    // 19 rows inside the window + one outside (must be ignored).
    seedUsage(db, 'u1', 19, now - 60 * 60 * 1000);
    seedUsage(db, 'u1', 1, now - USAGE_WINDOW_MS - 60 * 1000);
    const ok = await handleImageGen(imageReq(), env, '/api/images/generate');
    expect(ok.status).toBe(200);
    expect((await ok.json()).remaining).toBe(0);

    const callsAfterOk = ai.calls.length;
    const limited = await handleImageGen(imageReq(), env, '/api/images/generate');
    expect(limited.status).toBe(429);
    const body = await limited.json();
    expect(body.error).toMatch(/limit reached/i);
    expect(body.limit).toBe(20);
    expect(body.remaining).toBe(0);
    expect(body.resetAt).toBeGreaterThan(now);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(ai.calls.length).toBe(callsAfterOk);

    // Another user is unaffected.
    const other = await handleImageGen(imageReq({ token: TOKEN_B }), env, '/api/images/generate');
    expect(other.status).toBe(200);
  });

  it('rolls back the usage slot and does not log the prompt when the model fails', async () => {
    const secret = 'SECRET-PROMPT-xyz';
    const { env, db } = await setup({ withAI: false });
    env.AI = { calls: [], async run() { throw new Error('upstream failed for: ' + secret); } };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleImageGen(imageReq({ body: { prompt: secret } }), env, '/api/images/generate');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage').get().n).toBe(0);
    const logged = errSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain(secret);
  });

  it('rejects non-image model output with 502 and rolls back usage', async () => {
    const { env, db, r2 } = await setup({ aiOpts: { image: btoa('not an image at all') } });
    const res = await handleImageGen(imageReq(), env, '/api/images/generate');
    expect(res.status).toBe(502);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_image_gen_usage').get().n).toBe(0);
    expect(r2.store.size).toBe(0);
  });

  it('persists the /image turn to an owned conversation (upserting when missing)', async () => {
    const { env, db } = await setup();
    const res = await handleImageGen(imageReq({
      body: { prompt: 'a blue whale', conversationId: 'conv-new' },
    }), env, '/api/images/generate');
    expect(res.status).toBe(200);
    const { id, url } = await res.json();
    expect(id).toBeTruthy();

    const convo = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get('conv-new');
    expect(convo.user_id).toBe('u1');
    expect(convo.title).toBe('a blue whale');
    expect(convo.token_count).toBeGreaterThan(0);
    const msgs = db.prepare(
      'SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY created_at, id'
    ).all('conv-new');
    expect(msgs).toEqual([
      { role: 'user', content: '/image a blue whale' },
      { role: 'assistant', content: `![generated image](${url})` },
    ]);
  });

  it('does not write into another user’s conversation', async () => {
    const { env, db } = await setup();
    const now = Date.now();
    db.prepare(
      `INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
       VALUES ('conv-bob', 'u2', 'Bob chat', NULL, 0, 0, ?, ?)`
    ).run(now, now);
    const res = await handleImageGen(imageReq({
      body: { prompt: 'a fox', conversationId: 'conv-bob' },
    }), env, '/api/images/generate');
    expect(res.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ?').get('conv-bob').n).toBe(0);
    expect(db.prepare('SELECT user_id FROM chat_conversations WHERE id = ?').get('conv-bob').user_id).toBe('u2');
  });

  it('is routed through the Worker entrypoint with CORS for allowlisted origins', async () => {
    const { env } = await setup();
    const req = imageReq({ headers: { Origin: 'https://chat.uft1.com' } });
    const res = await worker.fetch(req, env, { waitUntil() {} });
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');
    const getRes = await worker.fetch(imageReq({ method: 'GET' }), env, { waitUntil() {} });
    expect(getRes.status).toBe(405);
  });

  it('test-only IMAGE_GEN_MOCK=1 works without an AI binding (never set in prod)', async () => {
    const { env } = await setup({ withR2: false, withAI: false });
    env.IMAGE_GEN_MOCK = '1';
    const res = await handleImageGen(imageReq({ body: { prompt: 'mock me' } }), env, '/api/images/generate');
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(data.contentType).toBe('image/png');
  });
});
