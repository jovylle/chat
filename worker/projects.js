// Item 2.4 — Projects: a project carries shared instructions (<= 4000 chars)
// and up to 5 text knowledge files (<= 100KB each). Chats in a project get
// the instructions as a system message plus a delimited knowledge context
// block, capped at 150KB total.
//
// CRUD over chat_projects / chat_project_files (every query scoped to the
// session user). Logged-in chat requests carry only `project: { id }`; the
// Worker loads and ownership-checks the content here (never trusts client
// text). Guests send `projectContext` which is validated and capped here.
// Project/file text is user content: never log it.

import { corsHeaders } from './chat.js';
import { now, newId, getSessionUser } from './db.js';

export const MAX_PROJECT_NAME = 80;
export const MAX_INSTRUCTIONS = 4000;
export const MAX_FILE_NAME = 120;
export const MAX_FILES = 5;
export const MAX_FILE_CHARS = 100 * 1024; // 100KB of text
export const MAX_CONTEXT_CHARS = 150 * 1024; // 150KB injected context cap
// Fixed budget for message titles/delimiters/truncation notice so the built
// system messages stay within MAX_CONTEXT_CHARS including framing.
export const CONTEXT_FRAMING_RESERVE = 512;

const ALLOWED_FILE_RE = /\.(txt|md|markdown|csv|tsv|json|js|mjs|cjs|jsx|ts|tsx|css|scss|less|html|htm|xml|svg|py|rb|go|rs|java|kt|c|h|cpp|cc|cs|php|sh|bash|zsh|sql|yml|yaml|toml|ini|cfg|conf|env|log)$/i;

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function readJson(request) {
  try {
    return { body: await request.json() };
  } catch {
    return { error: 'Invalid JSON body' };
  }
}

// --- validation -------------------------------------------------------------

export function normalizeProjectName(raw) {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

export function validateProjectName(raw) {
  const value = normalizeProjectName(raw);
  if (!value) return { error: 'Project name is required.' };
  if (value.length > MAX_PROJECT_NAME) {
    return { error: `Project name must be ${MAX_PROJECT_NAME} characters or fewer.` };
  }
  return { value };
}

// Instructions are optional; non-strings become ''. Over-long input is rejected.
export function validateInstructions(raw) {
  if (raw === undefined || raw === null) return { value: '' };
  if (typeof raw !== 'string') return { error: 'Instructions must be text.' };
  const value = raw.trim();
  if (value.length > MAX_INSTRUCTIONS) {
    return { error: `Instructions must be ${MAX_INSTRUCTIONS} characters or fewer.` };
  }
  return { value };
}

export function normalizeFileName(raw) {
  if (typeof raw !== 'string') return '';
  const base = raw.replace(/\\/g, '/').split('/').pop() || '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

export function validateProjectFile(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Invalid file.' };
  const name = normalizeFileName(raw.name);
  if (!name) return { error: 'File name is required.' };
  if (name.length > MAX_FILE_NAME) {
    return { error: `File name must be ${MAX_FILE_NAME} characters or fewer.` };
  }
  if (!ALLOWED_FILE_RE.test(name)) {
    return { error: 'Unsupported file type. Use .txt, .md, .csv, .json, or code files.' };
  }
  const rawText = typeof raw.text === 'string' ? raw.text : (typeof raw.content === 'string' ? raw.content : null);
  if (rawText === null) return { error: `File "${name}" must be a text file.` };
  if (rawText.length > MAX_FILE_CHARS) {
    return { error: `File "${name}" is too large (max 100KB).` };
  }
  return { value: { name, text: rawText, size: rawText.length } };
}

// --- context assembly -------------------------------------------------------

// Cap instructions + files in order to the 150KB budget (minus framing).
// Returns { instructions, files: [{name, text}], truncated }.
export function capProjectContext(instructions, files) {
  let instr = typeof instructions === 'string' ? instructions.trim() : '';
  if (instr.length > MAX_INSTRUCTIONS) instr = instr.slice(0, MAX_INSTRUCTIONS);
  const clean = [];
  if (Array.isArray(files)) {
    for (const raw of files) {
      if (clean.length >= MAX_FILES) break;
      const { value } = validateProjectFile(raw);
      if (value) clean.push(value);
    }
  }
  let budget = MAX_CONTEXT_CHARS - CONTEXT_FRAMING_RESERVE;
  let truncated = false;
  let outInstructions = instr;
  if (outInstructions.length > budget) {
    outInstructions = outInstructions.slice(0, budget);
    truncated = true;
    budget = 0;
  } else {
    budget -= outInstructions.length;
  }
  const outFiles = [];
  for (const f of clean) {
    if (budget <= 0) { truncated = true; break; }
    const overhead = f.name.length * 2 + 64;
    const room = budget - overhead;
    if (f.text.length <= room) {
      outFiles.push({ name: f.name, text: f.text });
      budget -= overhead + f.text.length;
    } else {
      if (room > 0) outFiles.push({ name: f.name, text: f.text.slice(0, room) });
      truncated = true;
      budget = 0;
      break;
    }
  }
  return { instructions: outInstructions, files: outFiles, truncated };
}

// Defensive parse of the guest `projectContext` body field: drop invalid
// entries, truncate over-long text, then apply the 150KB cap.
export function sanitizeGuestProjectContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const instructions = typeof raw.instructions === 'string'
    ? raw.instructions.trim().slice(0, MAX_INSTRUCTIONS)
    : '';
  const files = [];
  let dropped = false;
  if (Array.isArray(raw.files)) {
    for (const item of raw.files) {
      if (files.length >= MAX_FILES) { dropped = true; break; }
      if (!item || typeof item !== 'object') continue;
      const name = normalizeFileName(item.name);
      if (!name || name.length > MAX_FILE_NAME || !ALLOWED_FILE_RE.test(name)) continue;
      if (typeof item.text !== 'string') continue;
      let text = item.text;
      if (text.length > MAX_FILE_CHARS) { text = text.slice(0, MAX_FILE_CHARS); dropped = true; }
      files.push({ name, text });
    }
  }
  const capped = capProjectContext(instructions, files);
  if (dropped) capped.truncated = true;
  if (!capped.instructions && !capped.files.length) return null;
  return capped;
}

// Turn a capped context into system messages: instructions first, then the
// delimited knowledge files block (with a notice if truncated).
export function buildProjectMessages(name, context) {
  if (!context) return [];
  const messages = [];
  const label = name ? ` for "${name}"` : '';
  if (context.instructions) {
    messages.push({
      role: 'system',
      content: `Project instructions${label} (follow these for this conversation):\n${context.instructions}`,
    });
  }
  if (context.files && context.files.length) {
    let content = `Project knowledge files${label} (reference material attached to this project):\n`;
    for (const f of context.files) {
      content += `\n--- File: ${f.name} ---\n${f.text}\n--- End of file: ${f.name} ---\n`;
    }
    if (context.truncated) {
      content += '\n[Note: project context was truncated to fit the 150KB limit.]';
    }
    messages.push({ role: 'system', content });
  }
  return messages;
}

// Chat hook: returns the project system messages for a /api/chat request.
// Logged-in users are resolved from D1 by project id with an ownership check;
// guests are parsed from the validated `projectContext` field.
export async function buildProjectChatMessages(env, user, body) {
  if (!body || typeof body !== 'object') return [];
  if (user) {
    const rawId = body.project && typeof body.project === 'object' ? body.project.id : null;
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || id.length > 100) return [];
    const project = await env.DB.prepare(
      'SELECT id, name, instructions FROM chat_projects WHERE id = ? AND user_id = ?'
    ).bind(id, user.id).first();
    if (!project) return [];
    const { results } = await env.DB.prepare(
      'SELECT name, content FROM chat_project_files WHERE project_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC'
    ).bind(id, user.id).all();
    const context = capProjectContext(
      project.instructions || '',
      (results || []).map((r) => ({ name: r.name, text: r.content }))
    );
    return buildProjectMessages(project.name, context);
  }
  const context = sanitizeGuestProjectContext(body.projectContext);
  return context ? buildProjectMessages('', context) : [];
}

// --- storage ----------------------------------------------------------------

const rowToProject = (r, files) => ({
  id: r.id,
  name: r.name,
  instructions: r.instructions || '',
  created_at: r.created_at,
  updated_at: r.updated_at,
  files: files || [],
});

async function listProjects(env, userId) {
  const { results } = await env.DB.prepare(
    'SELECT id, name, instructions, created_at, updated_at FROM chat_projects WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC, rowid DESC'
  ).bind(userId).all();
  const fileRows = await env.DB.prepare(
    'SELECT id, project_id, name, size FROM chat_project_files WHERE user_id = ? ORDER BY created_at ASC, rowid ASC'
  ).bind(userId).all();
  const byProject = new Map();
  for (const f of fileRows.results || []) {
    if (!byProject.has(f.project_id)) byProject.set(f.project_id, []);
    byProject.get(f.project_id).push({ id: f.id, name: f.name, size: f.size });
  }
  return json(200, { projects: (results || []).map((r) => rowToProject(r, byProject.get(r.id) || [])) });
}

async function createProject(env, userId, body) {
  const name = validateProjectName(body && body.name);
  if (name.error) return json(400, { error: name.error });
  const instructions = validateInstructions(body && body.instructions);
  if (instructions.error) return json(400, { error: instructions.error });

  const files = [];
  if (body && body.files !== undefined) {
    if (!Array.isArray(body.files)) return json(400, { error: 'files must be an array.' });
    if (body.files.length > MAX_FILES) {
      return json(400, { error: `A project can have at most ${MAX_FILES} files.` });
    }
    const seen = new Set();
    for (const raw of body.files) {
      const { value, error } = validateProjectFile(raw);
      if (error) return json(400, { error });
      const key = value.name.toLowerCase();
      if (seen.has(key)) return json(409, { error: `Duplicate file name "${value.name}".` });
      seen.add(key);
      files.push(value);
    }
  }

  // Accept a client-generated id (lets the frontend keep a stable local id);
  // fall back to a fresh one on collision or invalid input.
  let id = body && typeof body.id === 'string' ? body.id.trim() : '';
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) id = '';
  if (id) {
    const taken = await env.DB.prepare('SELECT id FROM chat_projects WHERE id = ?').bind(id).first();
    if (taken) id = '';
  }
  if (!id) id = 'proj_' + newId();

  const ts = now();
  await env.DB.prepare(
    'INSERT INTO chat_projects (id, user_id, name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, userId, name.value, instructions.value, ts, ts).run();

  const savedFiles = [];
  for (const f of files) {
    const fid = 'pfile_' + newId();
    await env.DB.prepare(
      'INSERT INTO chat_project_files (id, project_id, user_id, name, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(fid, id, userId, f.name, f.text, f.size, ts).run();
    savedFiles.push({ id: fid, name: f.name, size: f.size });
  }
  return json(201, {
    project: {
      id, name: name.value, instructions: instructions.value,
      created_at: ts, updated_at: ts, files: savedFiles,
    },
  });
}

async function getProject(env, userId, id) {
  const row = await env.DB.prepare(
    'SELECT id, name, instructions, created_at, updated_at FROM chat_projects WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first();
  if (!row) return json(404, { error: 'Not found' });
  const { results } = await env.DB.prepare(
    'SELECT id, name, size, content FROM chat_project_files WHERE project_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC'
  ).bind(id, userId).all();
  const files = (results || []).map((f) => ({ id: f.id, name: f.name, size: f.size, text: f.content }));
  return json(200, { project: rowToProject(row, files) });
}

async function patchProject(env, userId, id, body) {
  const row = await env.DB.prepare(
    'SELECT id, name, instructions, created_at, updated_at FROM chat_projects WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first();
  if (!row) return json(404, { error: 'Not found' });

  let name = row.name;
  let instructions = row.instructions || '';
  if (body && body.name !== undefined) {
    const res = validateProjectName(body.name);
    if (res.error) return json(400, { error: res.error });
    name = res.value;
  }
  if (body && body.instructions !== undefined) {
    const res = validateInstructions(body.instructions);
    if (res.error) return json(400, { error: res.error });
    instructions = res.value;
  }
  const ts = now();
  await env.DB.prepare(
    'UPDATE chat_projects SET name = ?, instructions = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(name, instructions, ts, id, userId).run();
  const { results } = await env.DB.prepare(
    'SELECT id, name, size FROM chat_project_files WHERE project_id = ? AND user_id = ? ORDER BY created_at ASC, rowid ASC'
  ).bind(id, userId).all();
  return json(200, {
    project: {
      id, name, instructions, created_at: row.created_at, updated_at: ts, files: results || [],
    },
  });
}

async function deleteProject(env, userId, id) {
  const row = await env.DB.prepare(
    'SELECT id FROM chat_projects WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first();
  if (!row) return json(404, { error: 'Not found' });
  // Explicit child delete so it works even if FK cascades are off. Chat
  // conversations are local-only for projectId and are never touched here.
  await env.DB.prepare('DELETE FROM chat_project_files WHERE project_id = ? AND user_id = ?').bind(id, userId).run();
  await env.DB.prepare('DELETE FROM chat_projects WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json(200, { ok: true });
}

async function addFile(env, userId, projectId, body) {
  const owned = await env.DB.prepare(
    'SELECT id FROM chat_projects WHERE id = ? AND user_id = ?'
  ).bind(projectId, userId).first();
  if (!owned) return json(404, { error: 'Not found' });
  const { value, error } = validateProjectFile(body);
  if (error) return json(400, { error });
  const dup = await env.DB.prepare(
    'SELECT id FROM chat_project_files WHERE project_id = ? AND user_id = ? AND lower(name) = lower(?)'
  ).bind(projectId, userId, value.name).first();
  if (dup) return json(409, { error: `A file named "${value.name}" already exists in this project.` });
  const countRow = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM chat_project_files WHERE project_id = ? AND user_id = ?'
  ).bind(projectId, userId).first();
  if ((countRow && countRow.n ? countRow.n : 0) >= MAX_FILES) {
    return json(400, { error: `A project can have at most ${MAX_FILES} files.` });
  }
  const fid = 'pfile_' + newId();
  const ts = now();
  await env.DB.prepare(
    'INSERT INTO chat_project_files (id, project_id, user_id, name, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(fid, projectId, userId, value.name, value.text, value.size, ts).run();
  await env.DB.prepare(
    'UPDATE chat_projects SET updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(ts, projectId, userId).run();
  return json(201, { file: { id: fid, name: value.name, size: value.size } });
}

async function deleteFile(env, userId, projectId, fileId) {
  const owned = await env.DB.prepare(
    'SELECT id FROM chat_projects WHERE id = ? AND user_id = ?'
  ).bind(projectId, userId).first();
  if (!owned) return json(404, { error: 'Not found' });
  const fid = typeof fileId === 'string' ? fileId.trim() : '';
  if (!fid) return json(400, { error: 'fileId is required.' });
  const res = await env.DB.prepare(
    'DELETE FROM chat_project_files WHERE id = ? AND project_id = ? AND user_id = ?'
  ).bind(fid, projectId, userId).run();
  if (!res.meta.changes) return json(404, { error: 'Not found' });
  await env.DB.prepare(
    'UPDATE chat_projects SET updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(now(), projectId, userId).run();
  return json(200, { ok: true });
}

// Router for /api/projects, /api/projects/:id and /api/projects/:id/files.
// Auth required for all methods.
export async function handleProjects(request, env, pathname) {
  const user = await getSessionUser(request, env);
  if (!user) return json(401, { error: 'Not authenticated.' });
  const method = request.method;

  if (pathname === '/api/projects') {
    if (method === 'GET') return listProjects(env, user.id);
    if (method === 'POST') {
      const { body, error } = await readJson(request);
      if (error) return json(400, { error });
      return createProject(env, user.id, body);
    }
    return json(404, { error: 'Not found' });
  }

  let segments;
  try {
    segments = pathname.slice('/api/projects/'.length).split('/').map(decodeURIComponent);
  } catch {
    return json(404, { error: 'Not found' });
  }
  const projectId = segments[0];
  if (!projectId || projectId.length > 100) return json(404, { error: 'Not found' });

  if (segments.length === 1) {
    if (method === 'GET') return getProject(env, user.id, projectId);
    if (method === 'PATCH') {
      const { body, error } = await readJson(request);
      if (error) return json(400, { error });
      return patchProject(env, user.id, projectId, body);
    }
    if (method === 'DELETE') return deleteProject(env, user.id, projectId);
    return json(404, { error: 'Not found' });
  }

  if (segments[1] === 'files' && segments.length <= 3) {
    if (method === 'POST' && segments.length === 2) {
      const { body, error } = await readJson(request);
      if (error) return json(400, { error });
      return addFile(env, user.id, projectId, body);
    }
    if (method === 'DELETE') {
      let fileId = segments[2] || '';
      if (!fileId) {
        const url = new URL(request.url);
        fileId = url.searchParams.get('fileId') || '';
      }
      if (!fileId) {
        try {
          const body = await request.json();
          fileId = (body && (body.fileId || body.id)) || '';
        } catch { /* no JSON body */ }
      }
      return deleteFile(env, user.id, projectId, fileId);
    }
  }
  return json(404, { error: 'Not found' });
}
