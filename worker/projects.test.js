// Worker tests for item 2.4: /api/projects CRUD + ownership + caps (node:sqlite
// with the real migrations) and project prompt assembly for /api/chat.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  handleProjects, buildProjectChatMessages, buildProjectMessages,
  capProjectContext, sanitizeGuestProjectContext, validateProjectFile,
  MAX_PROJECT_NAME, MAX_INSTRUCTIONS, MAX_FILES, MAX_FILE_CHARS, MAX_CONTEXT_CHARS,
} from './projects.js';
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
  for (const file of [
    '0001_init.sql', '0002_conversations.sql', '0003_feedback.sql',
    '0005_memories.sql', '0006_projects.sql',
  ]) {
    db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u1', 'tester', 'x', 'y', 1)`);
  db.exec(`INSERT INTO chat_users (id, username, password_hash, password_salt, created_at)
           VALUES ('u2', 'other', 'x', 'y', 1)`);
  return {
    db,
    env: { DB: makeD1(db), GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 'fake-token' },
  };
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

async function createProject(env, token, body) {
  const res = await handleProjects(req('POST', '/api/projects', token, body), env, '/api/projects');
  return { status: res.status, body: await res.json() };
}

async function getProject(env, token, id) {
  const path = '/api/projects/' + encodeURIComponent(id);
  const res = await handleProjects(req('GET', path, token), env, path);
  return { status: res.status, body: await res.json() };
}

async function authed() {
  const { db, env } = seededDb();
  await addSession(db, 'u1', 'tok-u1');
  await addSession(db, 'u2', 'tok-u2');
  return { db, env };
}

describe('project validation helpers', () => {
  it('validates files (extension, size, path basename)', () => {
    expect(validateProjectFile({ name: 'notes.md', text: '# hi' }).value)
      .toEqual({ name: 'notes.md', text: '# hi', size: 4 });
    expect(validateProjectFile({ name: 'dir/data.csv', text: 'a,b' }).value.name).toBe('data.csv');
    expect(validateProjectFile({ name: 'run.exe', text: 'x' }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'big.txt', text: 'x'.repeat(MAX_FILE_CHARS + 1) }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'a.txt', text: null }).error).toBeTruthy();
  });

  it('caps context at 150KB in order and marks truncation', () => {
    const big = 'a'.repeat(MAX_FILE_CHARS);
    const ctx = capProjectContext('rules', [
      { name: 'one.txt', text: big },
      { name: 'two.txt', text: big },
      { name: 'three.txt', text: 'late' },
    ]);
    expect(ctx.truncated).toBe(true);
    expect(ctx.files.map((f) => f.name)).toEqual(['one.txt', 'two.txt']);
    expect(ctx.files[1].text.length).toBeGreaterThan(0);
    expect(ctx.files[1].text.length).toBeLessThan(MAX_FILE_CHARS);
    const used = ctx.instructions.length + ctx.files.reduce((n, f) => n + f.name.length * 2 + 64 + f.text.length, 0);
    expect(used).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });

  it('sanitizes guest projectContext (drops bad entries, caps files)', () => {
    expect(sanitizeGuestProjectContext(null)).toBeNull();
    expect(sanitizeGuestProjectContext({ instructions: '   ', files: [] })).toBeNull();
    expect(sanitizeGuestProjectContext({ instructions: 42, files: 'nope' })).toBeNull();
    const ctx = sanitizeGuestProjectContext({
      instructions: '  Be brief ',
      files: [
        { name: 'a.md', text: 'alpha' },
        { name: 'bad.exe', text: 'no' },
        { name: 'b.csv', text: 5 },
        { name: '../c.txt', text: 'gamma' },
        ...Array.from({ length: 6 }, (_, i) => ({ name: 'f' + i + '.txt', text: 't' })),
      ],
    });
    expect(ctx.instructions).toBe('Be brief');
    expect(ctx.files.map((f) => f.name)).toEqual(['a.md', 'c.txt', 'f0.txt', 'f1.txt', 'f2.txt']);
    expect(ctx.truncated).toBe(true); // extra files were dropped
  });

  it('builds delimited system messages and stays within 150KB total', () => {
    const big = 'b'.repeat(MAX_FILE_CHARS);
    const ctx = capProjectContext('Follow the rubric.', [
      { name: 'notes.md', text: big },
      { name: 'more.md', text: big },
      { name: 'more2.md', text: big },
    ]);
    const messages = buildProjectMessages('Thesis', ctx);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('Follow the rubric.');
    expect(messages[0].content).toContain('Thesis');
    expect(messages[1].content).toContain('--- File: notes.md ---');
    expect(messages[1].content).toContain('--- End of file: notes.md ---');
    expect(messages[1].content).toContain('truncated');
    expect(messages[1].content).not.toContain('more2.md');
    const total = messages.reduce((n, m) => n + m.content.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });
});

describe('/api/projects', () => {
  it('requires authentication for every route and method', async () => {
    const { env } = await authed();
    expect((await handleProjects(req('GET', '/api/projects'), env, '/api/projects')).status).toBe(401);
    expect((await handleProjects(req('POST', '/api/projects', null, { name: 'x' }), env, '/api/projects')).status).toBe(401);
    expect((await handleProjects(req('GET', '/api/projects/p1'), env, '/api/projects/p1')).status).toBe(401);
    expect((await handleProjects(req('PATCH', '/api/projects/p1', null, { name: 'x' }), env, '/api/projects/p1')).status).toBe(401);
    expect((await handleProjects(req('DELETE', '/api/projects/p1'), env, '/api/projects/p1')).status).toBe(401);
    expect((await handleProjects(req('POST', '/api/projects/p1/files', null, { name: 'a.txt', text: 'x' }), env, '/api/projects/p1/files')).status).toBe(401);
    expect((await handleProjects(req('DELETE', '/api/projects/p1/files', null, { fileId: 'f' }), env, '/api/projects/p1/files')).status).toBe(401);
  });

  it('creates, lists, gets, edits and deletes a project with files', async () => {
    const { db, env } = await authed();
    let res = await handleProjects(req('GET', '/api/projects', 'tok-u1'), env, '/api/projects');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: [] });

    const created = await createProject(env, 'tok-u1', {
      id: 'proj_client_1',
      name: '  Thesis   Research ',
      instructions: 'Cite sources.',
      files: [{ name: 'notes.md', text: '# Notes' }, { name: 'data.csv', text: 'a,b\n1,2' }],
    });
    expect(created.status).toBe(201);
    const project = created.body.project;
    expect(project).toMatchObject({
      id: 'proj_client_1', name: 'Thesis Research', instructions: 'Cite sources.',
    });
    expect(project.files).toHaveLength(2);
    expect(project.files[0]).toEqual({ id: expect.any(String), name: 'notes.md', size: 7 });

    // List returns metadata (no file text).
    res = await handleProjects(req('GET', '/api/projects', 'tok-u1'), env, '/api/projects');
    const list = (await res.json()).projects;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'proj_client_1', name: 'Thesis Research', instructions: 'Cite sources.' });
    expect(list[0].files).toEqual(project.files);
    expect(list[0].files[0].text).toBeUndefined();

    // Detail includes file text.
    const detail = await getProject(env, 'tok-u1', 'proj_client_1');
    expect(detail.status).toBe(200);
    expect(detail.body.project.files[0]).toMatchObject({ name: 'notes.md', text: '# Notes' });
    expect(detail.body.project.files[1]).toMatchObject({ name: 'data.csv', text: 'a,b\n1,2' });

    // PATCH updates name/instructions and leaves files alone.
    res = await handleProjects(
      req('PATCH', '/api/projects/proj_client_1', 'tok-u1', { name: 'Thesis v2', instructions: '' }),
      env, '/api/projects/proj_client_1'
    );
    expect(res.status).toBe(200);
    const patched = (await res.json()).project;
    expect(patched).toMatchObject({ id: 'proj_client_1', name: 'Thesis v2', instructions: '' });
    expect(patched.files).toHaveLength(2);
    // Partial PATCH keeps the untouched field.
    res = await handleProjects(
      req('PATCH', '/api/projects/proj_client_1', 'tok-u1', { name: 'Thesis v3' }),
      env, '/api/projects/proj_client_1'
    );
    expect((await res.json()).project).toMatchObject({ name: 'Thesis v3', instructions: '' });

    // A server-generated id is used when no client id is given.
    const anon = await createProject(env, 'tok-u1', { name: 'No id' });
    expect(anon.status).toBe(201);
    expect(anon.body.project.id).toMatch(/^proj_/);

    // DELETE removes project + files; a second delete is 404.
    res = await handleProjects(req('DELETE', '/api/projects/proj_client_1', 'tok-u1'), env, '/api/projects/proj_client_1');
    expect(res.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_project_files WHERE project_id = ?').get('proj_client_1').n).toBe(0);
    res = await handleProjects(req('DELETE', '/api/projects/proj_client_1', 'tok-u1'), env, '/api/projects/proj_client_1');
    expect(res.status).toBe(404);
    expect((await getProject(env, 'tok-u1', 'proj_client_1')).status).toBe(404);
  });

  it('rejects invalid project payloads and enforces caps', async () => {
    const { env } = await authed();
    expect((await handleProjects(req('POST', '/api/projects', 'tok-u1', '{bad'), env, '/api/projects')).status).toBe(400);
    expect((await createProject(env, 'tok-u1', {})).status).toBe(400);
    expect((await createProject(env, 'tok-u1', { name: '   ' })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', { name: 'x'.repeat(MAX_PROJECT_NAME + 1) })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', { name: 'ok', instructions: 'x'.repeat(MAX_INSTRUCTIONS + 1) })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', { name: 'ok', files: 'nope' })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', {
      name: 'ok', files: Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ name: 'f' + i + '.txt', text: 'x' })),
    })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', { name: 'ok', files: [{ name: 'a.exe', text: 'x' }] })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', {
      name: 'ok', files: [{ name: 'big.txt', text: 'x'.repeat(MAX_FILE_CHARS + 1) }],
    })).status).toBe(400);
    expect((await createProject(env, 'tok-u1', {
      name: 'ok', files: [{ name: 'a.txt', text: '1' }, { name: 'A.TXT', text: '2' }],
    })).status).toBe(409);
    // Exactly at the caps is accepted.
    const atCap = await createProject(env, 'tok-u1', {
      name: 'x'.repeat(MAX_PROJECT_NAME),
      instructions: 'i'.repeat(MAX_INSTRUCTIONS),
      files: [{ name: 'max.txt', text: 'y'.repeat(MAX_FILE_CHARS) }],
    });
    expect(atCap.status).toBe(201);
  });

  it('adds and deletes project files with caps and duplicate checks', async () => {
    const { db, env } = await authed();
    const { body } = await createProject(env, 'tok-u1', {
      name: 'Files',
      files: Array.from({ length: MAX_FILES - 1 }, (_, i) => ({ name: 'f' + i + '.txt', text: 'v' + i })),
    });
    const id = body.project.id;
    const filesPath = '/api/projects/' + id + '/files';

    let res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'extra.md', text: '# Extra' }), env, filesPath);
    expect(res.status).toBe(201);
    const added = (await res.json()).file;
    expect(added).toMatchObject({ name: 'extra.md', size: 7 });

    // Now at 5 files: a sixth is rejected.
    res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'sixth.txt', text: 'x' }), env, filesPath);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/at most 5/i);

    // Duplicate name / invalid payload.
    res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'extra.md', text: 'dup' }), env, filesPath);
    expect(res.status).toBe(409);
    res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'bad.exe', text: 'x' }), env, filesPath);
    expect(res.status).toBe(400);
    res = await handleProjects(req('POST', filesPath, 'tok-u1', '{bad'), env, filesPath);
    expect(res.status).toBe(400);

    // Delete via JSON body, query string and path segment.
    res = await handleProjects(req('DELETE', filesPath, 'tok-u1', { fileId: added.id }), env, filesPath);
    expect(res.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_project_files WHERE project_id = ?').get(id).n).toBe(MAX_FILES - 1);
    expect((await handleProjects(req('DELETE', filesPath, 'tok-u1', { fileId: added.id }), env, filesPath)).status).toBe(404);

    res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'extra2.md', text: 'x' }), env, filesPath);
    const second = (await res.json()).file;
    const qPath = filesPath + '?fileId=' + encodeURIComponent(second.id);
    expect((await handleProjects(req('DELETE', qPath, 'tok-u1'), env, filesPath)).status).toBe(200);

    res = await handleProjects(req('POST', filesPath, 'tok-u1', { name: 'extra3.md', text: 'x' }), env, filesPath);
    const third = (await res.json()).file;
    const pPath = filesPath + '/' + encodeURIComponent(third.id);
    expect((await handleProjects(req('DELETE', pPath, 'tok-u1'), env, pPath)).status).toBe(200);
    expect((await handleProjects(req('DELETE', filesPath, 'tok-u1'), env, filesPath)).status).toBe(400);
  });

  it('scopes every operation to the owner', async () => {
    const { db, env } = await authed();
    const { body } = await createProject(env, 'tok-u1', { name: 'Private', instructions: 'secret', files: [{ name: 's.txt', text: 'top secret' }] });
    const id = body.project.id;
    const fileId = body.project.files[0].id;

    // u2 sees an empty list and gets 404 everywhere on u1's project.
    expect((await (await handleProjects(req('GET', '/api/projects', 'tok-u2'), env, '/api/projects')).json()).projects).toEqual([]);
    expect((await getProject(env, 'tok-u2', id)).status).toBe(404);
    expect((await handleProjects(req('PATCH', '/api/projects/' + id, 'tok-u2', { name: 'hacked' }), env, '/api/projects/' + id)).status).toBe(404);
    expect((await handleProjects(req('DELETE', '/api/projects/' + id, 'tok-u2'), env, '/api/projects/' + id)).status).toBe(404);
    expect((await handleProjects(req('POST', '/api/projects/' + id + '/files', 'tok-u2', { name: 'x.txt', text: 'x' }), env, '/api/projects/' + id + '/files')).status).toBe(404);
    expect((await handleProjects(req('DELETE', '/api/projects/' + id + '/files', 'tok-u2', { fileId }), env, '/api/projects/' + id + '/files')).status).toBe(404);

    // u2 cannot delete u1's file through their own project either.
    const mine = await createProject(env, 'tok-u2', { name: 'Mine' });
    const mineId = mine.body.project.id;
    expect((await handleProjects(
      req('DELETE', '/api/projects/' + mineId + '/files', 'tok-u2', { fileId }),
      env, '/api/projects/' + mineId + '/files'
    )).status).toBe(404);

    // u1's data is untouched.
    const still = await getProject(env, 'tok-u1', id);
    expect(still.body.project.name).toBe('Private');
    expect(still.body.project.files[0].text).toBe('top secret');
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_project_files WHERE project_id = ?').get(id).n).toBe(1);
  });

  it('deleting a project leaves conversations intact; user delete cascades', async () => {
    const { db, env } = await authed();
    db.exec(`INSERT INTO chat_conversations (id, user_id, title, model, created_at, updated_at)
             VALUES ('conv1', 'u1', 'Chat', 'fast', 1, 1)`);
    const { body } = await createProject(env, 'tok-u1', { name: 'Temp', files: [{ name: 'a.txt', text: 'x' }] });
    const res = await handleProjects(req('DELETE', '/api/projects/' + body.project.id, 'tok-u1'), env, '/api/projects/' + body.project.id);
    expect(res.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_conversations WHERE id = ?').get('conv1').n).toBe(1);

    const keep = await createProject(env, 'tok-u1', { name: 'Keep', files: [{ name: 'b.txt', text: 'y' }] });
    expect(keep.status).toBe(201);
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare('DELETE FROM chat_users WHERE id = ?').run('u1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_projects WHERE user_id = ?').get('u1').n).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_project_files WHERE user_id = ?').get('u1').n).toBe(0);
  });

  it('is routed by the Worker entrypoint with CORS for allowlisted origins', async () => {
    const { env } = await authed();
    const request = new Request('https://chat.uft1.com/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://chat.uft1.com', Cookie: 'session=tok-u1' },
      body: JSON.stringify({ name: 'Routed', instructions: 'Be nice', files: [{ name: 'a.txt', text: 'hi' }] }),
    });
    const res = await worker.fetch(request, env, {});
    expect(res.status).toBe(201);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');
    const created = (await res.json()).project;
    expect(created.name).toBe('Routed');

    const listRes = await worker.fetch(new Request('https://chat.uft1.com/api/projects', {
      headers: { Cookie: 'session=tok-u1' },
    }), env, {});
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).projects.map((p) => p.name)).toEqual(['Routed']);
  });
});

describe('/api/chat project prompt assembly', () => {
  function captureGateway() {
    const captured = [];
    const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
    vi.stubGlobal('fetch', async (url, init) => {
      captured.push(JSON.parse(init.body));
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    return captured;
  }

  async function sendChat(env, body, user = null) {
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const res = await handleChat(
      new Request('http://x/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env, ctx, null, user
    );
    await res.text();
    await Promise.all(waits);
    return res;
  }

  it('logged-in users get server-stored instructions and files by project id', async () => {
    const { env } = await authed();
    const { body } = await createProject(env, 'tok-u1', {
      name: 'Thesis',
      instructions: 'Always cite the rubric.',
      files: [{ name: 'notes.md', text: 'Chapter one notes' }, { name: 'data.csv', text: 'x,y\n1,2' }],
    });
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Client-sent projectContext text must be ignored for logged-in users.
      const res = await sendChat(env, {
        message: 'Summarize',
        project: { id: body.project.id },
        projectContext: { instructions: 'INJECTED BY CLIENT', files: [{ name: 'evil.txt', text: 'INJECTED FILE' }] },
      }, { id: 'u1', username: 'tester' });
      expect(res.status).toBe(200);
      expect(captured).toHaveLength(1);
      const messages = captured[0].messages;
      const systemTexts = messages.filter((m) => m.role === 'system').map((m) => m.content);
      expect(systemTexts).toHaveLength(3);
      expect(systemTexts[0]).toContain('Always cite the rubric.');
      expect(systemTexts[0]).toContain('Thesis');
      expect(systemTexts[1]).toContain('--- File: notes.md ---');
      expect(systemTexts[1]).toContain('Chapter one notes');
      expect(systemTexts[1]).toContain('--- File: data.csv ---');
      expect(systemTexts[1]).toContain('--- End of file: data.csv ---');
      expect(systemTexts[2]).toBe('You are a helpful chat assistant.');
      expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Summarize' });
      const all = JSON.stringify(messages);
      expect(all).not.toContain('INJECTED BY CLIENT');
      expect(all).not.toContain('INJECTED FILE');
      // Project text must never be logged.
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain('Always cite the rubric');
      expect(logged).not.toContain('Chapter one notes');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses another user’s project (ownership check, no leak)', async () => {
    const { env } = await authed();
    const { body } = await createProject(env, 'tok-u1', {
      name: 'Secret Project', instructions: 'TOP SECRET RULES', files: [{ name: 's.txt', text: 'TOP SECRET FILE' }],
    });
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const user of [{ id: 'u2', username: 'other' }, null]) {
        await sendChat(env, { message: 'hi', project: { id: body.project.id } }, user);
      }
      expect(captured).toHaveLength(2);
      for (const bodySent of captured) {
        expect(bodySent.messages).toEqual([
          { role: 'system', content: 'You are a helpful chat assistant.' },
          { role: 'user', content: 'hi' },
        ]);
        const all = JSON.stringify(bodySent.messages);
        expect(all).not.toContain('TOP SECRET');
        expect(all).not.toContain('Secret Project');
      }
    } finally {
      log.mockRestore();
    }
  });

  it('guests send validated + capped projectContext', async () => {
    const guestEnv = { GATEWAY_URL: 'https://gw.test', GATEWAY_TOKEN: 'fake-token' };
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let res = await sendChat(guestEnv, {
        message: 'Use my notes',
        projectContext: {
          instructions: '  Answer in bullet points. ',
          files: [
            { name: 'notes.md', text: 'Guest notes' },
            { name: 'bad.exe', text: 'dropped' },
          ],
        },
      });
      expect(res.status).toBe(200);
      let messages = captured[0].messages;
      expect(messages[0].content).toContain('Answer in bullet points.');
      expect(messages[1].content).toContain('--- File: notes.md ---');
      expect(messages[1].content).toContain('Guest notes');
      expect(JSON.stringify(messages)).not.toContain('dropped');
      expect(messages[2]).toEqual({ role: 'system', content: 'You are a helpful chat assistant.' });

      // Oversized guest context is truncated with a notice and capped at 150KB.
      const big = 'z'.repeat(MAX_FILE_CHARS);
      await sendChat(guestEnv, {
        message: 'big',
        projectContext: {
          instructions: 'I'.repeat(MAX_INSTRUCTIONS),
          files: [
            { name: 'a.txt', text: big },
            { name: 'b.txt', text: big },
            { name: 'c.txt', text: big },
          ],
        },
      });
      messages = captured[1].messages;
      const systemTexts = messages.filter((m) => m.role === 'system' && m.content !== 'You are a helpful chat assistant.');
      expect(systemTexts).toHaveLength(2);
      expect(systemTexts[1].content).toContain('truncated');
      expect(systemTexts[1].content).not.toContain('--- File: c.txt ---');
      const total = messages.reduce((n, m) => n + String(m.content).length, 0);
      expect(total).toBeLessThanOrEqual(MAX_CONTEXT_CHARS + 100);

      // Absent/empty context adds nothing; a guest `project` id is ignored (no DB lookup).
      await sendChat(guestEnv, { message: 'plain', projectContext: null });
      await sendChat(guestEnv, { message: 'plain', project: { id: 'proj_x' } });
      expect(captured[2].messages).toHaveLength(2);
      expect(captured[3].messages).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  it('index.js passes the session user to /api/chat for server-side lookup', async () => {
    const { env } = await authed();
    const { body } = await createProject(env, 'tok-u1', {
      name: 'Server Project', instructions: 'Server instructions', files: [{ name: 's.md', text: 'Server file body' }],
    });
    const captured = captureGateway();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const waits = [];
      const request = new Request('https://chat.uft1.com/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://chat.uft1.com', Cookie: 'session=tok-u1' },
        body: JSON.stringify({ message: 'hello', project: { id: body.project.id } }),
      });
      const res = await worker.fetch(request, env, { waitUntil: (p) => waits.push(p) });
      await res.text();
      await Promise.all(waits);
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');
      expect(captured).toHaveLength(1);
      const all = JSON.stringify(captured[0].messages);
      expect(all).toContain('Server instructions');
      expect(all).toContain('Server file body');
    } finally {
      log.mockRestore();
    }
  });
});
