// Unit tests for the pure logic in public/js/feat-projects.js (item 2.4):
// validation, caps, context truncation and chat payload shape.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadFeatProjects() {
  const source = readFileSync(new URL('../public/js/feat-projects.js', import.meta.url), 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.FeatProjects;
}

const {
  MAX_PROJECT_NAME, MAX_INSTRUCTIONS, MAX_FILES, MAX_FILE_CHARS, MAX_CONTEXT_CHARS,
  validateProjectName, validateInstructions, normalizeFileName, validateProjectFile,
  sanitizeProjects, capProjectContext, getChatPayloadFor, projectsStorageKey,
} = loadFeatProjects();

describe('project validation', () => {
  it('normalizes and caps project names at 80 characters', () => {
    expect(validateProjectName('  My   Project ')).toEqual({ value: 'My Project' });
    expect(validateProjectName('x'.repeat(MAX_PROJECT_NAME)).value).toHaveLength(MAX_PROJECT_NAME);
    expect(validateProjectName('x'.repeat(MAX_PROJECT_NAME + 1)).error).toBeTruthy();
    expect(validateProjectName('   ').error).toBeTruthy();
    expect(validateProjectName(null).error).toBeTruthy();
  });

  it('validates instructions up to 4000 characters (optional)', () => {
    expect(validateInstructions(undefined)).toEqual({ value: '' });
    expect(validateInstructions(null)).toEqual({ value: '' });
    expect(validateInstructions('  be brief  ')).toEqual({ value: 'be brief' });
    expect(validateInstructions('x'.repeat(MAX_INSTRUCTIONS)).value).toHaveLength(MAX_INSTRUCTIONS);
    expect(validateInstructions('x'.repeat(MAX_INSTRUCTIONS + 1)).error).toBeTruthy();
    expect(validateInstructions(42).error).toBeTruthy();
  });

  it('normalizes file names and only allows text/code extensions', () => {
    expect(normalizeFileName('dir/sub/notes.md')).toBe('notes.md');
    expect(normalizeFileName('C:\\docs\\data.csv')).toBe('data.csv');
    expect(validateProjectFile({ name: 'notes.md', text: 'hello' }).value)
      .toEqual({ name: 'notes.md', text: 'hello', size: 5 });
    expect(validateProjectFile({ name: 'app.js', text: 'x' }).value.name).toBe('app.js');
    expect(validateProjectFile({ name: 'photo.exe', text: 'x' }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'archive.zip', text: 'x' }).error).toBeTruthy();
    expect(validateProjectFile({ name: '', text: 'x' }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'a.txt', text: 5 }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'a.txt' }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'big.txt', text: 'x'.repeat(MAX_FILE_CHARS + 1) }).error).toBeTruthy();
    expect(validateProjectFile({ name: 'big.txt', text: 'x'.repeat(MAX_FILE_CHARS) }).value.size).toBe(MAX_FILE_CHARS);
  });
});

describe('sanitizeProjects', () => {
  it('drops junk, dedupes ids, caps instructions and filters files', () => {
    const out = sanitizeProjects([
      null,
      { id: '', name: 'no id' },
      { id: 'p1', name: '  Alpha   One ', instructions: 'x'.repeat(MAX_INSTRUCTIONS + 50), files: [
        { id: 'f1', name: 'a.md', text: 'hi' },
        { id: 'f2', name: 'bad.exe', text: 'x' },
        { id: 'f3', name: 'meta.json' },
        ...Array.from({ length: 6 }, (_, i) => ({ id: 'x' + i, name: 'f' + i + '.txt', text: 't' })),
      ] },
      { id: 'p1', name: 'duplicate id' },
      { id: 'p2', name: '   ' },
      { id: 'p3', name: 'Beta', created_at: 10, updated_at: 20 },
    ]);
    expect(out.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(out[0].name).toBe('Alpha One');
    expect(out[0].instructions).toHaveLength(MAX_INSTRUCTIONS);
    expect(out[0].files).toHaveLength(MAX_FILES);
    expect(out[0].files[0]).toEqual({ id: 'f1', name: 'a.md', text: 'hi', size: 2 });
    expect(out[0].files[1]).toEqual({ id: 'f3', name: 'meta.json', text: '', size: 0 });
    expect(out[1]).toMatchObject({ name: 'Beta', created_at: 10, updated_at: 20, files: [] });
  });
});

describe('capProjectContext', () => {
  it('keeps small instructions and files intact', () => {
    const ctx = capProjectContext('  Be concise.  ', [
      { name: 'a.md', text: 'alpha' },
      { name: 'b.json', text: '{"b":1}' },
    ]);
    expect(ctx).toEqual({
      instructions: 'Be concise.',
      files: [{ name: 'a.md', text: 'alpha' }, { name: 'b.json', text: '{"b":1}' }],
      truncated: false,
    });
  });

  it('drops unsupported files and keeps at most 5 files in order', () => {
    const files = Array.from({ length: 7 }, (_, i) => ({ name: 'f' + i + '.txt', text: 't' + i }));
    files.splice(1, 0, { name: 'evil.exe', text: 'nope' });
    const ctx = capProjectContext('', files);
    expect(ctx.files.map((f) => f.name)).toEqual(['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt']);
    expect(ctx.truncated).toBe(false);
  });

  it('includes files in order, truncates the overflow file and stops', () => {
    const big = 'a'.repeat(MAX_FILE_CHARS);
    const ctx = capProjectContext('instructions', [
      { name: 'one.txt', text: big },
      { name: 'two.txt', text: big },
      { name: 'three.txt', text: 'never included' },
    ]);
    expect(ctx.truncated).toBe(true);
    expect(ctx.files.map((f) => f.name)).toEqual(['one.txt', 'two.txt']);
    expect(ctx.files[0].text).toHaveLength(MAX_FILE_CHARS);
    expect(ctx.files[1].text.length).toBeGreaterThan(0);
    expect(ctx.files[1].text.length).toBeLessThan(MAX_FILE_CHARS);
    expect(ctx.files[1].text).toBe(big.slice(0, ctx.files[1].text.length));
    const used = ctx.instructions.length + ctx.files.reduce((n, f) => n + f.name.length * 2 + 64 + f.text.length, 0);
    expect(used).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
    expect(used).toBeGreaterThan(MAX_CONTEXT_CHARS - 512 - 1024);
  });

  it('leaves framing headroom so the built messages stay within 150KB', () => {
    const big = 'b'.repeat(MAX_FILE_CHARS);
    const ctx = capProjectContext('i'.repeat(MAX_INSTRUCTIONS), [
      { name: 'x'.repeat(60) + '.txt', text: big },
      { name: 'y'.repeat(60) + '.txt', text: big },
    ]);
    // Worst-case framing added by worker/projects.js buildProjectMessages:
    // instructions title (~140) + knowledge title (~160) + per-file headers
    // (2*name+39 each, budgeted 2*name+64) + notice (~70) < 512 reserve.
    const content = ctx.instructions.length +
      ctx.files.reduce((n, f) => n + f.text.length + 2 * f.name.length + 39, 0);
    expect(content + 400).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });
});

describe('getChatPayloadFor', () => {
  const project = {
    id: 'proj_abc',
    name: 'Research',
    instructions: 'Use formal tone.',
    files: [{ name: 'notes.md', text: 'Some notes' }],
  };

  it('logged-in users send only the project id, never project text', () => {
    expect(getChatPayloadFor(project, true)).toEqual({ project: { id: 'proj_abc' } });
    expect(JSON.stringify(getChatPayloadFor(project, true))).not.toContain('formal');
    expect(JSON.stringify(getChatPayloadFor(project, true))).not.toContain('Some notes');
    expect(getChatPayloadFor({ id: '', instructions: 'x', files: [] }, true)).toEqual({});
  });

  it('guests send the validated, capped projectContext', () => {
    expect(getChatPayloadFor(project, false)).toEqual({
      projectContext: {
        instructions: 'Use formal tone.',
        files: [{ name: 'notes.md', text: 'Some notes' }],
      },
    });
    expect(getChatPayloadFor({ id: 'p', instructions: '', files: [] }, false)).toEqual({});
    expect(getChatPayloadFor(null, false)).toEqual({});
  });

  it('caps guest payloads at 150KB', () => {
    const big = 'z'.repeat(MAX_FILE_CHARS);
    const payload = getChatPayloadFor({
      id: 'p',
      instructions: 'x'.repeat(MAX_INSTRUCTIONS),
      files: [{ name: 'a.txt', text: big }, { name: 'b.txt', text: big }, { name: 'c.txt', text: big }],
    }, false);
    const ctx = payload.projectContext;
    expect(ctx.files.length).toBeLessThan(3);
    const used = ctx.instructions.length +
      ctx.files.reduce((n, f) => n + f.name.length * 2 + 64 + f.text.length, 0);
    expect(used).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
  });
});

describe('storage keys and folder grouping', () => {
  it('namespaces project storage per logged-in user', () => {
    expect(projectsStorageKey(null)).toBe('quickgpt_projects');
    expect(projectsStorageKey('u1')).toBe('quickgpt_projects::u1');
  });

  it('feat-folders keeps project conversations out of the folder/root list', () => {
    const source = readFileSync(new URL('../public/js/feat-folders.js', import.meta.url), 'utf8');
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox);
    const store = {
      root1: { title: 'Root', updated: 5 },
      inProject: { title: 'Project chat', projectId: 'proj_1', updated: 10 },
    };
    const grouped = sandbox.FeatFolders.groupConversations(store, []);
    expect(grouped.folders).toEqual([]);
    expect(grouped.root.map((item) => item.id)).toEqual(['root1']);
  });
});
