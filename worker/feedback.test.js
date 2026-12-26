// Worker tests for item 1.3 (/api/feedback + chat_feedback) and item 1.11
// (continuation persistence). Uses real SQLite via node:sqlite in-memory with
// the same migrations the Worker applies.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleFeedback, validateFeedback } from './feedback.js';
import { handleChat } from './chat.js';
import { persistChatTurn } from './conversations.js';
import { hashToken } from './db.js';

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
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u2', 'other', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
           VALUES ('c1', 'u1', 'My chat', 'fast', 0, 0, 1, 1)`);
  const insert = db.prepare(
    'INSERT INTO chat_messages (id, conversation_id, role, content, model, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insert.run('m1', 'c1', 'user', 'first', 'fast', 10);
  insert.run('m2', 'c1', 'assistant', 'partial reply', 'fast', 11);
  insert.run('m3', 'c1', 'user', 'second', 'fast', 12);
  insert.run('m4', 'c1', 'assistant', 'second reply', 'fast', 13);
  return { db, env: { DB: makeD1(db) } };
}

async function sessionRequest(token, body) {
  return new Request('http://x/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'session=' + token },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function addSession(db, userId, token) {
  const hash = await hashToken(token);
  db.prepare('INSERT INTO chat_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash, userId, 1, Date.now() + 60_000);
}

describe('validateFeedback', () => {
  it('normalizes a valid body', () => {
    expect(validateFeedback({ conversationId: ' c1 ', messageIndex: 1, rating: 'down', reason: ' Unsafe ', detail: ' bad ' })).toEqual({
      value: { conversationId: 'c1', messageIndex: 1, rating: 'down', reason: 'Unsafe', detail: 'bad' },
    });
  });

  it('allows clearing with a null rating and rejects invalid input', () => {
    expect(validateFeedback({ conversationId: 'c1', messageIndex: 0, rating: null }).value.rating).toBeNull();
    expect(validateFeedback(null).error).toBeTruthy();
    expect(validateFeedback({ conversationId: '', messageIndex: 0, rating: 'up' }).error).toBeTruthy();
    expect(validateFeedback({ conversationId: 'c1', messageIndex: -1, rating: 'up' }).error).toBeTruthy();
    expect(validateFeedback({ conversationId: 'c1', messageIndex: 1.5, rating: 'up' }).error).toBeTruthy();
    expect(validateFeedback({ conversationId: 'c1', messageIndex: 0, rating: 'meh' }).error).toBeTruthy();
  });
});

describe('POST /api/feedback', () => {
  it('rejects guests with 401', async () => {
    const { env } = seededDb();
    const req = new Request('http://x/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: 'c1', messageIndex: 1, rating: 'up' }),
    });
    const res = await handleFeedback(req, env);
    expect(res.status).toBe(401);
  });

  it('inserts, upserts the reason, and clears the rating', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');

    let res = await handleFeedback(await sessionRequest('tok-u1', { conversationId: 'c1', messageIndex: 1, rating: 'up' }), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, rating: 'up' });
    let rows = db.prepare('SELECT user_id, conversation_id, message_index, rating, reason, detail FROM chat_feedback').all();
    expect(rows).toEqual([{ user_id: 'u1', conversation_id: 'c1', message_index: 1, rating: 'up', reason: null, detail: null }]);

    res = await handleFeedback(await sessionRequest('tok-u1', {
      conversationId: 'c1', messageIndex: 1, rating: 'down', reason: 'Inaccurate', detail: 'wrong fact',
    }), env);
    expect(res.status).toBe(200);
    rows = db.prepare('SELECT rating, reason, detail FROM chat_feedback').all();
    expect(rows).toEqual([{ rating: 'down', reason: 'Inaccurate', detail: 'wrong fact' }]);

    res = await handleFeedback(await sessionRequest('tok-u1', { conversationId: 'c1', messageIndex: 1, rating: null }), env);
    expect(res.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_feedback').get().n).toBe(0);
  });

  it('rejects malformed JSON, invalid bodies, and conversations not owned by the user', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await addSession(db, 'u2', 'tok-u2');

    expect((await handleFeedback(await sessionRequest('tok-u1', '{bad'), env)).status).toBe(400);
    expect((await handleFeedback(await sessionRequest('tok-u1', { conversationId: 'c1', messageIndex: 1, rating: 'x' }), env)).status).toBe(400);
    expect((await handleFeedback(await sessionRequest('tok-u2', { conversationId: 'c1', messageIndex: 1, rating: 'up' }), env)).status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_feedback').get().n).toBe(0);
  });

  it('cascades rows when the conversation is deleted', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await handleFeedback(await sessionRequest('tok-u1', { conversationId: 'c1', messageIndex: 1, rating: 'down', reason: 'Other' }), env);
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('DELETE FROM chat_conversations WHERE id = ?').run('c1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_feedback').get().n).toBe(0);
  });
});

describe('persistChatTurn — appendIndex (Continue generating)', () => {
  it('appends continuation text to the saved assistant reply in place', async () => {
    const { db, env } = seededDb();
    await persistChatTurn(env, 'u1', {
      conversationId: 'c1',
      userMessage: 'Continue from where you left off, do not repeat',
      assistantText: ' and the rest',
      model: 'fast',
      appendIndex: 1,
    });
    const rows = db.prepare('SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY created_at, id').all('c1');
    expect(rows).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'partial reply and the rest' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'second reply' },
    ]);
    const convo = db.prepare('SELECT token_count, updated_at FROM chat_conversations WHERE id = ?').get('c1');
    expect(convo.token_count).toBeGreaterThan(0);
    expect(convo.updated_at).toBeGreaterThan(1);
  });

  it('does nothing when the index is not an assistant row or text is empty', async () => {
    const { db, env } = seededDb();
    await persistChatTurn(env, 'u1', { conversationId: 'c1', userMessage: 'continue', assistantText: 'x', appendIndex: 0 });
    await persistChatTurn(env, 'u1', { conversationId: 'c1', userMessage: 'continue', assistantText: '', appendIndex: 1 });
    const rows = db.prepare('SELECT content FROM chat_messages WHERE id IN (?, ?) ORDER BY created_at').all('m1', 'm2');
    expect(rows).toEqual([{ content: 'first' }, { content: 'partial reply' }]);
  });
});

describe('POST /api/chat forwards appendIndex to persist', () => {
  it('passes appendIndex through the streaming persist hook', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":" and more"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal('fetch', async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const persist = vi.fn(async () => null);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const req = new Request('http://x/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Continue from where you left off, do not repeat',
          history: [
            { role: 'user', content: 'first' },
            { role: 'assistant', content: 'partial reply' },
          ],
          conversationId: 'c1',
          appendIndex: 1,
        }),
      });
      const res = await handleChat(req, { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 't' }, ctx, persist);
      await res.text();
      await Promise.all(waits);
      expect(persist).toHaveBeenCalledWith(expect.objectContaining({
        conversationId: 'c1',
        assistantText: ' and more',
        appendIndex: 1,
      }));
    } finally {
      log.mockRestore();
    }
  });
});
