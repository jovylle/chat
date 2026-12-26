// Server-side edit persistence: persistChatTurn(editIndex) truncates the saved
// thread with real SQLite (node:sqlite in-memory) + /api/chat forwards editIndex
// to the persist hook. Run with `npm test`.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { persistChatTurn } from '../worker/conversations.js';
import { handleChat } from '../worker/chat.js';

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
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
           VALUES ('c1', 'u1', 'Original title', 'fast', 0, 0, 1, 1)`);
  const insert = db.prepare(
    'INSERT INTO chat_messages (id, conversation_id, role, content, model, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insert.run('m1', 'c1', 'user', 'first', 'fast', 10);
  insert.run('m2', 'c1', 'assistant', 'reply one', 'fast', 11);
  insert.run('m3', 'c1', 'user', 'second', 'fast', 12);
  insert.run('m4', 'c1', 'assistant', 'reply two', 'fast', 13);
  return { db, env: { DB: makeD1(db) } };
}

const listMessages = (db) =>
  db.prepare('SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY created_at, id')
    .all('c1').map((r) => ({ role: r.role, content: r.content }));

describe('persistChatTurn — editIndex', () => {
  it('truncates the thread at the edited user message and saves the new turn', async () => {
    const { db, env } = seededDb();
    await persistChatTurn(env, 'u1', {
      conversationId: 'c1',
      userMessage: 'second edited',
      assistantText: 'fresh reply',
      model: 'fast',
      editIndex: 2,
    });
    expect(listMessages(db)).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply one' },
      { role: 'user', content: 'second edited' },
      { role: 'assistant', content: 'fresh reply' },
    ]);
    const convo = db.prepare('SELECT title, token_count, updated_at FROM chat_conversations WHERE id = ?').get('c1');
    expect(convo.title).toBe('Original title');
    expect(convo.token_count).toBeGreaterThan(0);
    expect(convo.updated_at).toBeGreaterThan(1);
  });

  it('editing the first message replaces the whole thread and the title', async () => {
    const { db, env } = seededDb();
    await persistChatTurn(env, 'u1', {
      conversationId: 'c1',
      userMessage: 'new opener',
      assistantText: 'new reply',
      model: 'fast',
      editIndex: 0,
    });
    expect(listMessages(db)).toEqual([
      { role: 'user', content: 'new opener' },
      { role: 'assistant', content: 'new reply' },
    ]);
    const convo = db.prepare('SELECT title FROM chat_conversations WHERE id = ?').get('c1');
    expect(convo.title).toBe('new opener');
  });

  it('without editIndex a normal turn is appended', async () => {
    const { db, env } = seededDb();
    await persistChatTurn(env, 'u1', {
      conversationId: 'c1',
      userMessage: 'third',
      assistantText: 'reply three',
      model: 'fast',
    });
    expect(listMessages(db)).toHaveLength(6);
    expect(listMessages(db).at(-2)).toEqual({ role: 'user', content: 'third' });
  });
});

describe('POST /api/chat forwards editIndex to persist', () => {
  it('passes editIndex through the streaming persist hook', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"fresh"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal('fetch', async () => new Response(sse, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const persist = vi.fn(async () => null);
    const req = new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'second edited',
        history: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply one' }],
        conversationId: 'c1',
        editIndex: 2,
      }),
    });
    const res = await handleChat(req, { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 't' }, ctx, persist);
    await res.text();
    await Promise.all(waits);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'c1',
      userMessage: 'second edited',
      assistantText: 'fresh',
      editIndex: 2,
    }));
  });

  it('ignores an invalid editIndex', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"choices":[{"message":{"content":"ok"}}]}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const persist = vi.fn(async () => null);
    const req = new Request('http://x/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', conversationId: 'c1', editIndex: -3, stream: false }),
    });
    const res = await handleChat(req, { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 't' }, ctx, persist);
    await res.text();
    await Promise.all(waits);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ editIndex: null }));
  });
});
