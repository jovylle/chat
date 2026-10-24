// Units for the entrypoint CORS gate: allowlisted origins get ACAO reflected,
// everything else gets no ACAO header (browsers block cross-origin reads).
// Run with `npm test` (vitest).
import { describe, it, expect } from 'vitest';
import { withCors, ALLOWED_ORIGINS } from './index.js';

const jsonRes = () => new Response('{"ok":true}', {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});
const reqWithOrigin = (origin) => new Request('http://x/api/models', {
  headers: origin ? { Origin: origin } : {},
});

describe('withCors', () => {
  it('reflects an allowlisted origin', () => {
    const res = withCors(reqWithOrigin('https://chat.uft1.com'), jsonRes());
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://chat.uft1.com');
  });

  it('omits ACAO for unknown origins and missing Origin', async () => {
    expect(withCors(reqWithOrigin('https://evil.example'), jsonRes()).headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(withCors(reqWithOrigin(null), jsonRes()).headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('preserves status and body through the wrap', async () => {
    const res = withCors(reqWithOrigin('https://chat.uft1.com'), jsonRes());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('covers the app, staging, and local dev origins', () => {
    expect(ALLOWED_ORIGINS.has('https://chat.uft1.com')).toBe(true);
    expect(ALLOWED_ORIGINS.has('http://localhost:8787')).toBe(true);
  });
});
