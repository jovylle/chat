// Worker tests for item 2.3: /api/memories CRUD + ownership (node:sqlite with
// the real migrations) and the chat-prompt memory system message.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  handleMemories, buildMemorySystemMessage, normalizeMemoryText, validateMemoryText,
  MAX_MEMORIES, MAX_MEMORY_LEN,
} from './memory.js';
import { handleChat } from './chat.js';
import { hashToken } from './db.js';
import worker from './index.js';

afterEach(() => vi.unstubAllGlobals());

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

function seededDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0002_conversations.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_feedback.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0005_memories.sql', import.meta.url), 'utf8'));
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u2', 'other', 'x', 'y', 1)`);
  return { db, env: { DB: makeD1(db) } };
}

async function addSession(db, userId, token) {
  const hash = await hashToken(token);
  db.prepare('INSERT INTO chat_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash, userId, 1, Date.now() + 60_000);
}

function req(method, path, token, body) {
  const headers = {};
  if (token) headers.Cookie = 'session=' + token;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request('http://x' + path, init);
}

async function jsonBody(res) {
  return res.json();
}

describe('buildMemorySystemMessage', () => {
  it('builds the system message from a list of memory strings', () => {
    expect(buildMemorySystemMessage(['Likes tea', 'Lives in Manila'])).toEqual({
      role: 'system',
      content: 'Things the user asked you to remember about them:\n- Likes tea\n- Lives in Manila',
    });
  });

  it('returns null for missing, empty or non-array input', () => {
    expect(buildMemorySystemMessage(undefined)).toBeNull();
    expect(buildMemorySystemMessage(null)).toBeNull();
    expect(buildMemorySystemMessage('Likes tea')).toBeNull();
    expect(buildMemorySystemMessage([])).toBeNull();
    expect(buildMemorySystemMessage([42, null, '   ', {}])).toBeNull();
  });

  it('drops non-strings, normalizes, dedupes and enforces per-item and count caps', () => {
    const long = 'z'.repeat(MAX_MEMORY_LEN + 50);
    const msg = buildMemorySystemMessage(['  Likes   tea ', 'likes TEA', 7, null, '', long]);
    const lines = msg.content.split('\n');
    expect(lines[0]).toBe('Things the user asked you to remember about them:');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('- Likes tea');
    expect(lines[2]).toBe('- ' + 'z'.repeat(MAX_MEMORY_LEN));
    expect(lines[2].length).toBe(MAX_MEMORY_LEN + 2);

    const many = Array.from({ length: MAX_MEMORIES + 10 }, (_, i) => 'fact ' + i);
    const capped = buildMemorySystemMessage(many);
    expect(capped.content.split('\n')).toHaveLength(MAX_MEMORIES + 1);
    expect(capped.content).not.toContain('fact ' + MAX_MEMORIES);
  });
});

describe('text validation helpers', () => {
  it('normalizes whitespace and enforces the 300-char cap', () => {
    expect(normalizeMemoryText('  a   b\n c ')).toBe('a b c');
    expect(normalizeMemoryText(5)).toBe('');
    expect(validateMemoryText('  hi  ')).toEqual({ value: 'hi' });
    expect(validateMemoryText('').error).toBeTruthy();
    expect(validateMemoryText('x'.repeat(MAX_MEMORY_LEN)).value).toHaveLength(MAX_MEMORY_LEN);
    expect(validateMemoryText('x'.repeat(MAX_MEMORY_LEN + 1)).error).toBeTruthy();
  });
});

describe('/api/memories', () => {
  it('requires authentication for every method', async () => {
    const { env } = seededDb();
    expect((await handleMemories(req('GET', '/api/memories'), env, '/api/memories')).status).toBe(401);
    expect((await handleMemories(req('POST', '/api/memories', null, { text: 'x' }), env, '/api/memories')).status).toBe(401);
    expect((await handleMemories(req('PATCH', '/api/memories/a', null, { text: 'x' }), env, '/api/memories/a')).status).toBe(401);
    expect((await handleMemories(req('DELETE', '/api/memories/a'), env, '/api/memories/a')).status).toBe(401);
  });

  it('creates, lists, dedupes and normalizes memories for the session user only', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await addSession(db, 'u2', 'tok-u2');

    let res = await handleMemories(req('GET', '/api/memories', 'tok-u1'), env, '/api/memories');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ memories: [] });

    res = await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: '  Likes   tea ' }), env, '/api/memories');
    expect(res.status).toBe(201);
    const created = (await res.json()).memory;
    expect(created).toMatchObject({ text: 'Likes tea', created_at: expect.any(Number), updated_at: expect.any(Number) });
    expect(created.id).toBeTruthy();

    // Case-insensitive duplicate returns the existing row and inserts nothing.
    res = await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'LIKES TEA' }), env, '/api/memories');
    expect(res.status).toBe(200);
    const dup = await res.json();
    expect(dup.duplicate).toBe(true);
    expect(dup.memory.id).toBe(created.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_memories').get().n).toBe(1);

    // Another user has a separate, empty list.
    res = await handleMemories(req('GET', '/api/memories', 'tok-u2'), env, '/api/memories');
    expect(await res.json()).toEqual({ memories: [] });
    res = await handleMemories(req('POST', '/api/memories', 'tok-u2', { text: 'Likes tea' }), env, '/api/memories');
    expect(res.status).toBe(201);

    res = await handleMemories(req('GET', '/api/memories', 'tok-u1'), env, '/api/memories');
    expect(await res.json()).toEqual({ memories: [created] });
  });

  it('rejects malformed JSON, empty text and over-long text', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    expect((await handleMemories(req('POST', '/api/memories', 'tok-u1', '{bad'), env, '/api/memories')).status).toBe(400);
    expect((await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: '   ' }), env, '/api/memories')).status).toBe(400);
    expect((await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'x'.repeat(MAX_MEMORY_LEN + 1) }), env, '/api/memories')).status).toBe(400);
    expect((await handleMemories(req('POST', '/api/memories', 'tok-u1', {}), env, '/api/memories')).status).toBe(400);
  });

  it('enforces the 50-item cap per user', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await addSession(db, 'u2', 'tok-u2');
    for (let i = 0; i < MAX_MEMORIES; i++) {
      const res = await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'fact ' + i }), env, '/api/memories');
      expect(res.status).toBe(201);
    }
    const over = await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'one too many' }), env, '/api/memories');
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/limit/i);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_memories WHERE user_id = ?').get('u1').n).toBe(MAX_MEMORIES);

    // Cap is per user: u2 can still add.
    const other = await handleMemories(req('POST', '/api/memories', 'tok-u2', { text: 'my own fact' }), env, '/api/memories');
    expect(other.status).toBe(201);
  });

  it('edits and deletes only the owner’s memories', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await addSession(db, 'u2', 'tok-u2');

    const { memory: m1 } = await (await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'likes tea' }), env, '/api/memories')).json();
    const { memory: m2 } = await (await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'lives in Manila' }), env, '/api/memories')).json();

    // Owner edit.
    let res = await handleMemories(req('PATCH', '/api/memories/' + m1.id, 'tok-u1', { text: ' likes green tea ' }), env, '/api/memories/' + m1.id);
    expect(res.status).toBe(200);
    const edited = (await res.json()).memory;
    expect(edited).toMatchObject({ id: m1.id, text: 'likes green tea', created_at: m1.created_at });
    expect(edited.updated_at).toBeGreaterThanOrEqual(m1.updated_at);

    // Duplicate of another memory is rejected.
    res = await handleMemories(req('PATCH', '/api/memories/' + m1.id, 'tok-u1', { text: 'Lives in manila' }), env, '/api/memories/' + m1.id);
    expect(res.status).toBe(409);

    // Validation errors.
    expect((await handleMemories(req('PATCH', '/api/memories/' + m1.id, 'tok-u1', { text: '' }), env, '/api/memories/' + m1.id)).status).toBe(400);
    expect((await handleMemories(req('PATCH', '/api/memories/' + m1.id, 'tok-u1', '{bad'), env, '/api/memories/' + m1.id)).status).toBe(400);

    // Another user cannot edit or delete it (404, row untouched).
    expect((await handleMemories(req('PATCH', '/api/memories/' + m1.id, 'tok-u2', { text: 'hacked' }), env, '/api/memories/' + m1.id)).status).toBe(404);
    expect((await handleMemories(req('DELETE', '/api/memories/' + m1.id, 'tok-u2'), env, '/api/memories/' + m1.id)).status).toBe(404);
    expect((await handleMemories(req('PATCH', '/api/memories/missing', 'tok-u1', { text: 'x' }), env, '/api/memories/missing')).status).toBe(404);

    // Owner delete, then delete again → 404.
    res = await handleMemories(req('DELETE', '/api/memories/' + m1.id, 'tok-u1'), env, '/api/memories/' + m1.id);
    expect(res.status).toBe(200);
    expect((await handleMemories(req('DELETE', '/api/memories/' + m1.id, 'tok-u1'), env, '/api/memories/' + m1.id)).status).toBe(404);

    const rows = db.prepare('SELECT id, text FROM chat_memories WHERE user_id = ? ORDER BY created_at').all('u1');
    expect(rows).toEqual([{ id: m2.id, text: 'lives in Manila' }]);
  });

  it('cascades rows when the user is deleted', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await handleMemories(req('POST', '/api/memories', 'tok-u1', { text: 'likes tea' }), env, '/api/memories');
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('DELETE FROM chat_users WHERE id = ?').run('u1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_memories').get().n).toBe(0);
  });

  it('is routed by the Worker entrypoint with CORS for allowlisted origins', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    const request = new Request('https://chat.uft1.com/api/memories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://chat.uft1.com', Cookie: 'session=tok-u1' },
      body: JSON.stringify({ text: 'likes tea' }),
    });
    const res = await worker.fetch(request, env, {});
    expect(res.status).toBe(201);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');

    const listRes = await worker.fetch(new Request('https://chat.uft1.com/api/memories', {
      headers: { Cookie: 'session=tok-u1' },
    }), env, {});
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).memories.map((m) => m.text)).toEqual(['likes tea']);
  });
});

describe('POST /api/chat memory system message', () => {
  function captureGateway() {
    const captured = [];
    const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal('fetch', async (url, init) => {
      captured.push(JSON.parse(init.body));
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    return captured;
  }

  async function sendChat(body) {
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const res = await handleChat(
      new Request('http://x/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 'fake-token' },
      ctx,
      null,
    );
    await res.text();
    await Promise.all(waits);
    return res;
  }

  it('prepends a validated memory system message before the default prompt', async () => {
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await sendChat({
        message: 'What should I drink?',
        history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
        memories: ['Likes tea', 'likes tea', 5, '', 'x'.repeat(400)],
      });
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(1);
      const messages = captured[0].messages;
      expect(messages[0]).toEqual({
        role: 'system',
        content: 'Things the user asked you to remember about them:\n- Likes tea\n- ' + 'x'.repeat(MAX_MEMORY_LEN),
      });
      expect(messages[1]).toEqual({ role: 'system', content: 'You are a helpful chat assistant.' });
      expect(messages[2]).toEqual({ role: 'user', content: 'hi' });
      expect(messages[4]).toEqual({ role: 'user', content: 'What should I drink?' });
      expect(messages).toHaveLength(5);

      // Memory text must never be logged.
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain('Likes tea');
      expect(logged).not.toContain('x'.repeat(20));
    } finally {
      log.mockRestore();
    }
  });

  it('adds no memory message when memories are absent, empty or invalid', async () => {
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const memories of [undefined, [], 'Likes tea', [null, 7]]) {
        await sendChat({ message: 'hello', memories });
      }
      expect(captured).toHaveLength(4);
      for (const body of captured) {
        expect(body.messages[0]).toEqual({ role: 'system', content: 'You are a helpful chat assistant.' });
        expect(body.messages.every((m) => !String(m.content).includes('remember'))).toBe(true);
      }
    } finally {
      log.mockRestore();
    }
  });
});
