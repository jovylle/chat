// Unit tests for the pure logic in public/js/feat-shortcuts.js. The file is a
// classic browser script, so load it in a bare vm context (no DOM) which runs
// only the exported pure part.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/feat-shortcuts.js', import.meta.url), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { SHORTCUTS, isMacPlatform, formatShortcut, matchShortcut } = sandbox.FeatShortcuts;

const ev = (key, mods = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
  ...mods,
});

const byId = (id) => SHORTCUTS.find((s) => s.id === id);

describe('platform detection and labels', () => {
  it('detects macOS/iOS and not Windows/Linux', () => {
    expect(isMacPlatform('MacIntel', '')).toBe(true);
    expect(isMacPlatform('', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe(true);
    expect(isMacPlatform('iPhone', '')).toBe(true);
    expect(isMacPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe(false);
    expect(isMacPlatform('Linux x86_64', '')).toBe(false);
  });

  it('shows Cmd on macOS and Ctrl elsewhere', () => {
    expect(formatShortcut(byId('newChat'), true)).toBe('Cmd + Shift + O');
    expect(formatShortcut(byId('newChat'), false)).toBe('Ctrl + Shift + O');
    expect(formatShortcut(byId('search'), true)).toBe('Cmd + K');
    expect(formatShortcut(byId('search'), false)).toBe('Ctrl + K');
    expect(formatShortcut(byId('toggleSidebar'), false)).toBe('Ctrl + Shift + S');
    expect(formatShortcut(byId('focusInput'), true)).toBe('/');
    expect(formatShortcut(byId('stop'), false)).toBe('Esc');
    expect(formatShortcut(byId('help'), true)).toBe('? or Cmd + /');
    expect(formatShortcut(byId('help'), false)).toBe('? or Ctrl + /');
  });
});

describe('matchShortcut', () => {
  it('matches new chat with the platform primary modifier only', () => {
    expect(matchShortcut(ev('O', { metaKey: true, shiftKey: true }), { isMac: true })).toBe('newChat');
    expect(matchShortcut(ev('o', { ctrlKey: true, shiftKey: true }), { isMac: false })).toBe('newChat');
    expect(matchShortcut(ev('o', { ctrlKey: true, shiftKey: true }), { isMac: true })).toBe(null);
    expect(matchShortcut(ev('o', { metaKey: true, shiftKey: true }), { isMac: false })).toBe(null);
    expect(matchShortcut(ev('o', { metaKey: true }), { isMac: true })).toBe(null);
    expect(matchShortcut(ev('o', { metaKey: true, shiftKey: true, altKey: true }), { isMac: true })).toBe(null);
  });

  it('matches search and sidebar toggle with exact shift state', () => {
    expect(matchShortcut(ev('k', { ctrlKey: true }), { isMac: false })).toBe('search');
    expect(matchShortcut(ev('k', { metaKey: true, shiftKey: true }), { isMac: true })).toBe(null);
    expect(matchShortcut(ev('s', { ctrlKey: true, shiftKey: true }), { isMac: false })).toBe('toggleSidebar');
    expect(matchShortcut(ev('s', { ctrlKey: true }), { isMac: false })).toBe(null);
  });

  it('modifier shortcuts still work while typing in a field', () => {
    expect(matchShortcut(ev('k', { ctrlKey: true }), { isMac: false, typing: true })).toBe('search');
    expect(matchShortcut(ev('o', { metaKey: true, shiftKey: true }), { isMac: true, typing: true })).toBe('newChat');
  });

  it('does not hijack "/" or "?" while typing, or with modifiers', () => {
    expect(matchShortcut(ev('/'), { isMac: false })).toBe('focusInput');
    expect(matchShortcut(ev('/'), { isMac: false, typing: true })).toBe(null);
    expect(matchShortcut(ev('/', { altKey: true }), { isMac: false })).toBe(null);
    expect(matchShortcut(ev('?', { shiftKey: true }), { isMac: false })).toBe('help');
    expect(matchShortcut(ev('?', { shiftKey: true }), { isMac: true, typing: true })).toBe(null);
  });

  it('Cmd/Ctrl+/ opens help anywhere, including while typing', () => {
    expect(matchShortcut(ev('/', { metaKey: true }), { isMac: true })).toBe('help');
    expect(matchShortcut(ev('/', { ctrlKey: true }), { isMac: false })).toBe('help');
    expect(matchShortcut(ev('/', { ctrlKey: true }), { isMac: false, typing: true })).toBe('help');
    expect(matchShortcut(ev('/', { ctrlKey: true }), { isMac: true })).toBe(null);
    expect(matchShortcut(ev('/', { metaKey: true, shiftKey: true }), { isMac: true })).toBe(null);
  });

  it('Escape stops generation only while streaming', () => {
    expect(matchShortcut(ev('Escape'), { isMac: false, streaming: true })).toBe('stop');
    expect(matchShortcut(ev('Escape'), { isMac: false, streaming: false })).toBe(null);
    expect(matchShortcut(ev('Escape', { ctrlKey: true }), { isMac: false, streaming: true })).toBe(null);
  });

  it('ignores IME composition and unrelated keys', () => {
    expect(matchShortcut(ev('/', { isComposing: true }), {})).toBe(null);
    expect(matchShortcut(ev('a'), {})).toBe(null);
    expect(matchShortcut(ev('Enter'), {})).toBe(null);
  });
});
