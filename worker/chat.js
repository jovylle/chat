// Chat Assistant Box — AI proxy to llm-gateway (Cloudflare Worker, streaming)
//
// The Worker calls our OpenAI-compatible llm-gateway at
// POST {GATEWAY_URL}/v1/chat/completions and passes its OpenAI-format SSE
// through to the client *unchanged*. A `ReadableStream.tee()` splits the body:
// one branch streams to the client, the other is accumulated so a persistence
// hook can save the assistant message (logged-in users). Net result: zero
// runtime deps in the Worker, and the gateway token never leaves the server.

import { buildMemorySystemMessage } from './memory.js';
import { prepareWebSearch } from './web-search.js';
import { buildProjectChatMessages } from './projects.js';

// Model aliases accepted by the gateway. Never provider model names.
// `vision` marks aliases whose chain can accept image_url content parts.
export const MODELS = {
  fast:  { label: 'Fast', vision: false },
  smart: { label: 'Smart', vision: true },
};

export const DEFAULT_MODEL = 'fast';
const MAX_TOKENS = 4096;
// Title requests (`purpose: 'title'`) only need a few words; never persisted.
export const TITLE_MAX_TOKENS = 64;
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful chat assistant.';
// Generous input guard — blocks obviously abusive payloads, not normal use.
// The gateway also enforces input caps, max_tokens and a daily token cap.
const MAX_INPUT_CHARS = 50000;
// Inline image parts (data URLs) are only accepted from vision-capable aliases.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CONTENT_PARTS = 6;
export const MAX_PAYLOAD_CHARS = 16 * 1024 * 1024;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

export function base64Bytes(b64) {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

// Validates OpenAI-style content parts. Returns an error string or null.
// Text parts carry text; image parts must be inline raster image data URLs
// (no remote URLs / HTML / SVG) within the size cap.
export function validateContentParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return 'Message must be a non-empty string or content parts array.';
  if (parts.length > MAX_CONTENT_PARTS) return 'Too many message parts.';
  for (const part of parts) {
    if (!part || typeof part !== 'object') return 'Invalid content part.';
    if (part.type === 'text') {
      if (typeof part.text !== 'string') return 'Text part must include text.';
      continue;
    }
    if (part.type === 'image_url') {
      const url = part.image_url && typeof part.image_url === 'object' ? part.image_url.url : null;
      if (typeof url !== 'string') return 'Image part must include image_url.url.';
      const match = IMAGE_DATA_URL_RE.exec(url);
      if (!match) return 'Image part must be a PNG, JPEG, WebP or GIF data URL.';
      if (base64Bytes(match[2]) > MAX_IMAGE_BYTES) return 'Each image must be 5MB or smaller.';
      continue;
    }
    return 'Unsupported content part type.';
  }
  return null;
}

function contentText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n\n');
  }
  return '';
}

function contentChars(c) {
  if (typeof c === 'string') return c.length;
  if (!Array.isArray(c)) return 0;
  return c.reduce((n, p) => n + (p && p.type === 'text' && typeof p.text === 'string' ? p.text.length : 0), 0);
}

function contentPayloadChars(c) {
  if (typeof c === 'string') return c.length;
  if (!Array.isArray(c)) return 0;
  return c.reduce((n, p) => {
    if (p && p.type === 'text' && typeof p.text === 'string') return n + p.text.length;
    if (p && p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string') return n + p.image_url.url.length;
    return n;
  }, 0);
}

function hasImagePart(c) {
  return Array.isArray(c) && c.some((p) => p && p.type === 'image_url');
}

// CORS: no `Access-Control-Allow-Origin` here by default. The entrypoint
// (worker/index.js) adds it back only for allowlisted origins via withCors().
// Same-origin and non-browser callers (curl, servers) don't need it.
export const corsHeaders = {
  'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Web-Sources',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0',
};

function jsonResponse(status, obj, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function retryHint(retryAfter) {
  const seconds = Number.parseInt(retryAfter || '', 10);
  if (Number.isFinite(seconds) && seconds > 0) return ` Please try again in ${seconds} seconds.`;
  return ' Please wait a moment and try again.';
}

// Map gateway error statuses to short, friendly browser messages.
function friendlyError(status, retryAfter) {
  if (status === 401) return 'The chat service is not configured correctly. Please try again later.';
  if (status === 403) return 'This chat service is currently disabled. Please try again later.';
  if (status === 413) return 'Your message is too long. Please shorten it or start a new conversation.';
  if (status === 429) return 'Rate limit reached.' + retryHint(retryAfter);
  if (status === 503) return 'All models are busy right now.' + retryHint(retryAfter);
  return "Sorry, I'm having trouble processing your request. Please try again.";
}

// GET /api/models — live alias list. The frontend rebuilds its dropdown from
// `models` (fired async after textarea focus, never blocking first paint).
export function handleModels() {
  const models = Object.entries(MODELS).map(([slug, m]) => ({
    slug,
    label: m.label || slug,
    vision: !!m.vision,
  }));
  return jsonResponse(200, {
    models,
    defaultModel: DEFAULT_MODEL,
  });
}

function recordUsage(ctx, persist, { selectedModel, provider, inChars, assistantText, userMessage, conversationId, editIndex, appendIndex }) {
  if (!ctx) return;
  ctx.waitUntil(
    Promise.resolve()
      .then(() => {
        console.log('Chat usage:', JSON.stringify({
          model: selectedModel, provider: provider || 'gateway',
          inChars, outChars: assistantText.length,
        }));
        if (persist) {
          return persist({
            userMessage: userMessage.trim(),
            model: selectedModel,
            provider: provider || null,
            assistantText,
            conversationId,
            editIndex,
            appendIndex,
          });
        }
        return null;
      })
      .catch((e) => console.error('Chat accumulate error:', e?.message || e))
  );
}

// POST /api/chat — proxy a completion through llm-gateway.
//
// `persist` is an optional async hook: it runs via ctx.waitUntil so it never
// blocks the client stream. `stream: false` in the request body returns the
// gateway's JSON response instead of SSE.
export async function handleChat(req, env, ctx, persist, user = null) {
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' });
  }

  const { message, history = [], model, systemPrompt, conversationId } = body;
  const isTitleRequest = body.purpose === 'title';
  const persistTurn = isTitleRequest ? null : persist;
  // Edited message: persisted thread is truncated at this index before the new turn.
  const editIndex = Number.isInteger(body.editIndex) && body.editIndex >= 0 ? body.editIndex : null;
  // Continued reply: the saved assistant message at this index gets the new text appended.
  const appendIndex = Number.isInteger(body.appendIndex) && body.appendIndex >= 0 ? body.appendIndex : null;

  // Message: a non-empty string, or OpenAI-style content parts (text/image_url).
  if (typeof message === 'string') {
    if (message.trim().length === 0) {
      return jsonResponse(400, { error: 'Message is required and must be a non-empty string' });
    }
  } else if (Array.isArray(message)) {
    const partError = validateContentParts(message);
    if (partError) return jsonResponse(400, { error: partError });
    const hasContent = message.some((p) => (p.type === 'text' && p.text.trim()) || p.type === 'image_url');
    if (!hasContent) return jsonResponse(400, { error: 'Message is required and must contain text or an image.' });
  } else {
    return jsonResponse(400, { error: 'Message is required and must be a non-empty string' });
  }
  if (!Array.isArray(history)) {
    return jsonResponse(400, { error: 'History must be an array' });
  }
  for (const m of history) {
    if (m && Array.isArray(m.content)) {
      const partError = validateContentParts(m.content);
      if (partError) return jsonResponse(400, { error: 'Invalid history content: ' + partError });
    }
  }

  // Generous input guard (message + history text; inline image data is capped
  // separately by MAX_PAYLOAD_CHARS). Content may be a string or content parts.
  const totalChars = contentChars(message) + history.reduce((n, m) => n + (m ? contentChars(m.content) : 0), 0);
  if (totalChars > MAX_INPUT_CHARS) {
    return jsonResponse(413, { error: 'Message is too long. Please shorten it or start a new conversation.' });
  }
  const totalPayload = contentPayloadChars(message) +
    history.reduce((n, m) => n + (m ? contentPayloadChars(m.content) : 0), 0);
  if (totalPayload > MAX_PAYLOAD_CHARS) {
    return jsonResponse(413, { error: 'Message payload is too large. Attach smaller images or fewer files.' });
  }

  const selectedModel = model == null || model === '' ? DEFAULT_MODEL : model;
  if (typeof selectedModel !== 'string' || !Object.prototype.hasOwnProperty.call(MODELS, selectedModel)) {
    return jsonResponse(400, { error: 'Unsupported model. Choose "fast" or "smart".' });
  }
  const containsImages = hasImagePart(message) || history.some((m) => m && hasImagePart(m.content));
  if (containsImages && !MODELS[selectedModel].vision) {
    return jsonResponse(400, { error: 'The selected model does not support images. Switch to a vision model.' });
  }

  const gatewayUrl = typeof env?.GATEWAY_URL === 'string' ? env.GATEWAY_URL.trim().replace(/\/+$/, '') : '';
  const gatewayToken = typeof env?.GATEWAY_TOKEN === 'string' ? env.GATEWAY_TOKEN.trim() : '';
  if (!gatewayUrl || !gatewayToken) {
    return jsonResponse(500, { error: 'The chat service is not configured. Please try again later.' });
  }

  const memoryMessage = buildMemorySystemMessage(body.memories);
  const webSearch = await prepareWebSearch(body, message, isTitleRequest, env);
  // Project context: resolved from D1 for logged-in users (body.project.id),
  // or validated/capped from body.projectContext for guests.
  const projectMessages = await buildProjectChatMessages(env, user, body);
  const userMessageText = contentText(message).trim();
  const messages = [
    ...(webSearch.systemMessage ? [webSearch.systemMessage] : []),
    ...(memoryMessage ? [memoryMessage] : []),
    ...projectMessages,
    { role: 'system', content: systemPrompt || DEFAULT_SYSTEM_PROMPT },
    ...history,
    { role: 'user', content: typeof message === 'string' ? message.trim() : message },
  ];
  const stream = body.stream !== false;

  // Forward client aborts (Stop button) to the gateway request.
  const abortController = new AbortController();
  if (req.signal) {
    if (req.signal.aborted) abortController.abort();
    else req.signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  let upstream;
  try {
    upstream = await fetch(gatewayUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + gatewayToken,
      },
      body: JSON.stringify({
        model: selectedModel,
        messages,
        stream,
        max_tokens: isTitleRequest ? TITLE_MAX_TOKENS : MAX_TOKENS,
      }),
      signal: abortController.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') return new Response(null, { status: 499 });
    console.error('Chat gateway error:', error?.message || error);
    return jsonResponse(502, { error: "The chat service is unreachable right now. Please try again." });
  }

  const provider = upstream.headers.get('x-gateway-provider');
  const gatewayHeaders = { ...webSearch.headers };
  if (provider) gatewayHeaders['X-Gateway-Provider'] = provider;

  if (!upstream.ok) {
    // Log status + type server-side for diagnosis; never log the token or
    // expose the raw gateway error to the browser.
    let snippet = '';
    try {
      snippet = await upstream.text();
      try {
        const parsed = JSON.parse(snippet);
        snippet = parsed?.error?.type || parsed?.error?.message || '';
      } catch { /* non-JSON error body */ }
    } catch { /* unreadable error body */ }
    console.error('Chat gateway non-ok:', upstream.status, selectedModel, String(snippet).slice(0, 200));
    const retryAfter = upstream.headers.get('retry-after');
    const errorHeaders = { ...gatewayHeaders };
    if (retryAfter) errorHeaders['Retry-After'] = retryAfter;
    return jsonResponse(upstream.status, { error: friendlyError(upstream.status, retryAfter) }, errorHeaders);
  }

  if (!upstream.body) {
    console.error('Chat gateway returned an empty body:', upstream.status, selectedModel);
    return jsonResponse(502, { error: "The chat service is unreachable right now. Please try again." }, gatewayHeaders);
  }

  const contentType = upstream.headers.get('content-type') || '';

  // Non-SSE success (JSON response). Honor `stream: false`; if a stream was
  // requested but the gateway answered with JSON, re-emit it as SSE so the
  // frontend's stream parser still works.
  if (!contentType.includes('text/event-stream')) {
    const raw = await upstream.text();
    let assistantText = '';
    try {
      const data = JSON.parse(raw);
      assistantText = data?.choices?.[0]?.message?.content || '';
    } catch { /* pass the raw body through */ }
    recordUsage(ctx, persistTurn, {
      selectedModel, provider, inChars: totalChars, assistantText, userMessage: userMessageText, conversationId, editIndex, appendIndex,
    });
    if (!stream) {
      return new Response(raw, {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', ...gatewayHeaders },
      });
    }
    const enc = new TextEncoder();
    const sse = assistantText
      ? 'data: ' + JSON.stringify({ choices: [{ delta: { content: assistantText } }] }) + '\n\n'
      : '';
    const streamBody = new ReadableStream({
      start(controller) {
        if (sse) controller.enqueue(enc.encode(sse));
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(streamBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
        ...gatewayHeaders,
      },
    });
  }

  // SSE: tee() one branch to the client verbatim, one accumulated for usage
  // logging (+ the persistence hook for logged-in users). The accumulate
  // branch runs in waitUntil so it never delays or blocks the client stream.
  const [clientBranch, persistBranch] = upstream.body.tee();

  if (ctx) {
    ctx.waitUntil(
      accumulateAssistantText(persistBranch)
        .then((assistantText) => {
          console.log('Chat usage:', JSON.stringify({
            model: selectedModel, provider: provider || 'gateway',
            inChars: totalChars, outChars: assistantText.length,
          }));
          if (persistTurn) {
            return persistTurn({
              userMessage: userMessageText,
              model: selectedModel,
              provider: provider || null,
              assistantText,
              conversationId,
              editIndex,
              appendIndex,
            });
          }
          return null;
        })
        .catch((e) => console.error('Chat accumulate error:', e?.message || e))
    );
  } else {
    // No execution context (tests): drain the second branch so it doesn't
    // apply backpressure.
    persistBranch.cancel().catch(() => {});
  }

  return new Response(clientBranch, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
      ...gatewayHeaders,
    },
  });
}

// Read an OpenAI-format SSE stream to completion, concatenating delta content
// into the full assistant reply text.
async function accumulateAssistantText(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const rawLine of rawEvent.split('\n')) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
            if (delta) full += delta;
          } catch { /* ignore keep-alive / non-JSON lines */ }
        }
      }
    }
  } catch { /* upstream aborted or errored mid-stream; keep partial text */ }
  return full;
}

// Server-side port of the frontend generateTitle (used from Phase 3).
export function generateTitle(firstMessage) {
  const title = String(firstMessage || '').substring(0, 40).trim();
  return title.length < String(firstMessage || '').length ? title + '...' : title;
}
