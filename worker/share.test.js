// Worker tests for item 2.5 (read-only share links: /api/shares + chat_shares).
// Real SQLite via node:sqlite with the same migrations the Worker applies.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleShares, buildSnapshot, shareToken } from './share.js';
import { hashToken } from './db.js';

const MB = 1024 * 1024;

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
  for (const f of ['0001_init.sql', '0002_conversations.sql', '0003_feedback.sql', '0004_shares.sql']) {
    db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u2', 'other', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
           VALUES ('c1', 'u1', 'My chat', 'fast', 0, 0, 1, 1)`);
  db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, pinned, token_count, created_at, updated_at)
           VALUES ('c2', 'u2', 'Their chat', 'fast', 0, 0, 1, 1)`);
  return { db, env: { DB: makeD1(db) } };
}

async function addSession(db, userId, token) {
  const hash = await hashToken(token);
  db.prepare('INSERT INTO chat_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(hash, userId, 1, Date.now() + 60_000);
}

function request(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Cookie = 'session=' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request('http://x' + path, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

function shareBody(overrides = {}) {
  return {
    conversationId: 'c1',
    title: 'My chat',
    model: 'Fast',
    messages: [
      { role: 'user', content: 'Hello **there**', createdAt: 100, email: 'secret@example.com' },
      { role: 'assistant', content: 'Hi!', createdAt: 101, attachments: [{ url: 'r2://x' }], apiKey: 'sk-nope' },
      { role: 'system', content: 'must be dropped' },
    ],
    ...overrides,
  };
}

describe('shareToken', () => {
  it('is 22 chars of url-safe base64 and random per call', () => {
    const a = shareToken();
    const b = shareToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a).not.toBe(b);
  });
});

describe('buildSnapshot', () => {
  it('keeps only role, content, timestamp and model label', () => {
    const { value } = buildSnapshot(shareBody(), 'fallback title');
    expect(value.title).toBe('My chat');
    expect(value.model).toBe('Fast');
    expect(typeof value.createdAt).toBe('number');
    expect(value.messages).toEqual([
      { role: 'user', content: 'Hello **there**', createdAt: 100 },
      { role: 'assistant', content: 'Hi!', createdAt: 101 },
    ]);
    expect(JSON.stringify(value)).not.toContain('secret@example.com');
    expect(JSON.stringify(value)).not.toContain('r2://x');
    expect(JSON.stringify(value)).not.toContain('sk-nope');
  });

  it('rejects empty or malformed snapshots', () => {
    expect(buildSnapshot(null).error).toBeTruthy();
    expect(buildSnapshot({ messages: [] }).error).toBeTruthy();
    expect(buildSnapshot({ messages: [{ role: 'system', content: 'x' }] }).error).toBeTruthy();
  });
});

describe('/api/shares', () => {
  it('creates a share, serves it publicly, and lists it for the owner', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');

    const res = await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: shareBody() }), env, '/api/shares');
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(created.url).toBe('/s/' + created.id);
    expect(created.share).toMatchObject({ conversationId: 'c1', title: 'My chat', model: 'Fast', messageCount: 2 });

    const row = db.prepare('SELECT * FROM chat_shares WHERE id = ?').get(created.id);
    expect(row.user_id).toBe('u1');
    expect(row.revoked_at).toBeNull();
    expect(JSON.parse(row.snapshot_json).messages).toHaveLength(2);

    // Public fetch: no cookie required.
    const pub = await handleShares(request('GET', '/api/shares/' + created.id), env, '/api/shares/' + created.id);
    expect(pub.status).toBe(200);
    expect(pub.headers.get('Cache-Control')).toBe('no-store');
    const data = await pub.json();
    expect(data).toMatchObject({ id: created.id, title: 'My chat', model: 'Fast' });
    expect(data.messages).toEqual([
      { role: 'user', content: 'Hello **there**', createdAt: 100 },
      { role: 'assistant', content: 'Hi!', createdAt: 101 },
    ]);
    expect(JSON.stringify(data)).not.toContain('u1');
    expect(JSON.stringify(data)).not.toContain('c1');

    const list = await handleShares(request('GET', '/api/shares', { token: 'tok-u1' }), env, '/api/shares');
    expect(list.status).toBe(200);
    const { shares } = await list.json();
    expect(shares).toEqual([
      { id: created.id, conversationId: 'c1', title: 'My chat', createdAt: created.share.createdAt },
    ]);
  });

  it('revoking returns 404 for the public link and for a second revoke', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    const created = await (await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: shareBody() }), env, '/api/shares')).json();

    const del = await handleShares(request('DELETE', '/api/shares/' + created.id, { token: 'tok-u1' }), env, '/api/shares/' + created.id);
    expect(del.status).toBe(200);
    expect(db.prepare('SELECT revoked_at FROM chat_shares WHERE id = ?').get(created.id).revoked_at).toBeGreaterThan(0);

    const pub = await handleShares(request('GET', '/api/shares/' + created.id), env, '/api/shares/' + created.id);
    expect(pub.status).toBe(404);
    expect((await handleShares(request('DELETE', '/api/shares/' + created.id, { token: 'tok-u1' }), env, '/api/shares/' + created.id)).status).toBe(404);

    const list = await (await handleShares(request('GET', '/api/shares', { token: 'tok-u1' }), env, '/api/shares')).json();
    expect(list.shares).toEqual([]);
  });

  it('enforces ownership and authentication', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    await addSession(db, 'u2', 'tok-u2');

    // Guests cannot create, list or revoke.
    expect((await handleShares(request('POST', '/api/shares', { body: shareBody() }), env, '/api/shares')).status).toBe(401);
    expect((await handleShares(request('GET', '/api/shares'), env, '/api/shares')).status).toBe(401);
    expect((await handleShares(request('DELETE', '/api/shares/abcdefghijklmnopqrstuv', {}), env, '/api/shares/abcdefghijklmnopqrstuv')).status).toBe(401);

    // u2 cannot snapshot u1's conversation.
    const foreign = await handleShares(request('POST', '/api/shares', { token: 'tok-u2', body: shareBody() }), env, '/api/shares');
    expect(foreign.status).toBe(404);

    const created = await (await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: shareBody() }), env, '/api/shares')).json();

    // u2 cannot revoke u1's share, and it stays public.
    const steal = await handleShares(request('DELETE', '/api/shares/' + created.id, { token: 'tok-u2' }), env, '/api/shares/' + created.id);
    expect(steal.status).toBe(404);
    expect((await handleShares(request('GET', '/api/shares/' + created.id), env, '/api/shares/' + created.id)).status).toBe(200);

    // u2's list does not include u1's share.
    const list = await (await handleShares(request('GET', '/api/shares', { token: 'tok-u2' }), env, '/api/shares')).json();
    expect(list.shares).toEqual([]);
  });

  it('rejects snapshots over the 1 MB cap', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');

    const tooBig = shareBody({ messages: [{ role: 'user', content: 'a'.repeat(MB + 1) }] });
    const res = await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: tooBig }), env, '/api/shares');
    expect(res.status).toBe(413);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_shares').get().n).toBe(0);

    // Just under the cap (accounting for the JSON wrapper) is accepted.
    const fits = shareBody({ messages: [{ role: 'user', content: 'a'.repeat(MB - 200) }] });
    const ok = await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: fits }), env, '/api/shares');
    expect(ok.status).toBe(201);
  });

  it('validates bodies, ids and unknown routes', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');

    expect((await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: '{bad' }), env, '/api/shares')).status).toBe(400);
    expect((await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: { messages: [] } }), env, '/api/shares')).status).toBe(400);
    expect((await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: shareBody({ messages: [] }) }), env, '/api/shares')).status).toBe(400);
    expect((await handleShares(request('GET', '/api/shares/not-a-token'), env, '/api/shares/not-a-token')).status).toBe(404);
    expect((await handleShares(request('GET', '/api/shares/aaaaaaaaaaaaaaaaaaaaaa'), env, '/api/shares/aaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
    expect((await handleShares(request('PUT', '/api/shares/' + 'a'.repeat(22)), env, '/api/shares/' + 'a'.repeat(22))).status).toBe(405);
    expect((await handleShares(request('DELETE', '/api/shares'), env, '/api/shares')).status).toBe(405);
    expect((await handleShares(request('GET', '/api/shares/x/y'), env, '/api/shares/x/y')).status).toBe(404);
  });

  it('cascades shares when the conversation is deleted', async () => {
    const { db, env } = seededDb();
    await addSession(db, 'u1', 'tok-u1');
    const created = await (await handleShares(request('POST', '/api/shares', { token: 'tok-u1', body: shareBody() }), env, '/api/shares')).json();
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('DELETE FROM chat_conversations WHERE id = ?').run('c1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_shares').get().n).toBe(0);
    expect((await handleShares(request('GET', '/api/shares/' + created.id), env, '/api/shares/' + created.id)).status).toBe(404);
  });
});
