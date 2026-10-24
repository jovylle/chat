// Chat Assistant Box — AI proxy (Cloudflare Worker, streaming)
//
// Every supported provider exposes an OpenAI-compatible /chat/completions
// endpoint with SSE streaming. Instead of an SDK, the Worker calls each
// provider with plain `fetch` and passes the upstream OpenAI-format SSE
// through to the client *unchanged*. A `ReadableStream.tee()` splits the body:
// one branch streams to the client, the other is accumulated so a persistence
// hook can save the assistant message (used from Phase 3 for logged-in users).
// Net result: zero runtime deps in the Worker.

// Provider registry: base URL + which secret holds the server-side key.
// Most providers are OpenAI-compatible /chat/completions. Providers with
// `api: 'responses'` (Muse Spark via OpenCode Go) use the OpenAI Responses
// API instead — see the adapter in handleChat.
export const PROVIDERS = {
  openai:       { baseURL: 'https://api.openai.com/v1',                                apiKeyEnv: 'MY_OPENAI_API' },
  gemini:       { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'MY_GEMINI_API' },
  deepseek:     { baseURL: 'https://api.deepseek.com',                                 apiKeyEnv: 'MY_DEEPSEEK_API' },
  qwen:         { baseURL: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1',     apiKeyEnv: 'MY_QWEN_API' },
  glm:          { baseURL: 'https://api.z.ai/api/paas/v4',                             apiKeyEnv: 'MY_GLM_API' },
  'opencode-go': { baseURL: 'https://opencode.ai/inference/go/openai/v1',              apiKeyEnv: 'MY_OPENCODE_GO_API', api: 'responses' },
};

// Model registry (mirrors the frontend MODELS list). Maps slug -> provider so
// routing keys off the model, never off a client-supplied provider string.
// `vision` marks models that accept image_url content parts (Phase 4).
// `label` is served to the frontend by GET /api/models (live dropdown).
export const MODELS = {
  'muse-spark-1.3-contributor': { provider: 'opencode-go', vision: true,  label: 'Muse Spark 1.3', api: 'responses' },
  'glm-5.3-flash': { provider: 'opencode-go', vision: false, label: 'GLM 5.3 Flash', api: 'chat' },
  'gpt-4o-mini':       { provider: 'openai',   vision: true,  label: 'GPT-4o Mini' },
  'gemini-2.5-flash':  { provider: 'gemini',   vision: true,  label: 'Gemini 2.5 Flash' },
  'deepseek-v4-flash': { provider: 'deepseek', vision: false, label: 'DeepSeek V4 Flash' },
  'qwen-flash':        { provider: 'qwen',     vision: false, label: 'Qwen Flash' },
  'glm-4.6':           { provider: 'glm',      vision: false, label: 'GLM 4.6' },
};

const DEFAULT_MODEL = 'muse-spark-1.3-contributor';
const MAX_TOKENS = 4096;
const TEMPERATURE = 0.7;
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful chat assistant.';
// Generous input guard — blocks obviously abusive payloads, not normal use.
// Real spend safety lives in each provider's dashboard cap (the user's keys).
const MAX_INPUT_CHARS = 50000;

// CORS: no `Access-Control-Allow-Origin` here by default. The entrypoint
// (worker/index.js) adds it back only for allowlisted origins via withCors().
// Same-origin and non-browser callers (curl, servers) don't need it.
export const corsHeaders = {
  'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0',
};

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Build the OpenAI-compatible completions URL, tolerant of a trailing slash.
function completionsUrl(baseURL) {
  return baseURL.replace(/\/+$/, '') + '/chat/completions';
}

function friendlyError(status, code) {
  if (code === 'insufficient_quota') return 'API quota exceeded. Please try again later.';
  if (code === 'rate_limit_exceeded' || status === 429) return 'Rate limit exceeded. Please wait a moment and try again.';
  if (status === 401) return 'API key was rejected. Check your key configuration.';
  return "Sorry, I'm having trouble processing your request. Please try again.";
}

function providerAvailability(env) {
  const providers = {};
  for (const [name, cfg] of Object.entries(PROVIDERS)) {
    providers[name] = !!env[cfg.apiKeyEnv];
  }
  return providers;
}

// GET /api/models — live model list + availability probe: which providers
// have a server key set. The frontend rebuilds its dropdown from `models`
// (fired async after textarea focus, never blocking first paint).
export function handleModels(env) {
  const models = Object.entries(MODELS).map(([slug, m]) => ({
    slug,
    label: m.label || slug,
    provider: m.provider,
    ...(m.api ? { api: m.api } : {}),
  }));
  return jsonResponse(200, {
    providers: providerAvailability(env),
    models,
    defaultModel: DEFAULT_MODEL,
  });
}

// POST /api/chat — proxy a streaming completion.
//
// `persist` is an optional async hook: `persist({ userMessage, model, provider,
// getAssistantText })` where `getAssistantText()` resolves to the full
// accumulated assistant reply once the upstream stream ends. It runs via
// ctx.waitUntil so it never blocks the client stream. No-op before Phase 3.
export async function handleChat(req, env, ctx, persist) {
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' });
  }

  const { message, history = [], customApiKey, provider: bodyProvider, model, systemPrompt, conversationId } = body;

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return jsonResponse(400, { error: 'Message is required and must be a non-empty string' });
  }
  if (!Array.isArray(history)) {
    return jsonResponse(400, { error: 'History must be an array' });
  }

  // Generous input guard (message + history). Content may be a string or an
  // array of OpenAI content parts (vision); only count text length.
  const contentLen = (c) => {
    if (typeof c === 'string') return c.length;
    if (Array.isArray(c)) return c.reduce((n, p) => n + (typeof p?.text === 'string' ? p.text.length : 0), 0);
    return 0;
  };
  const totalChars = message.length + history.reduce((n, m) => n + (m ? contentLen(m.content) : 0), 0);
  if (totalChars > MAX_INPUT_CHARS) {
    return jsonResponse(413, { error: 'Message is too long. Please shorten it or start a new conversation.' });
  }

  const selectedModel = model || DEFAULT_MODEL;
  // Custom-key requests trust the client-selected provider; proxy requests
  // resolve the provider from the model registry.
  const provider = customApiKey
    ? (bodyProvider || MODELS[selectedModel]?.provider)
    : (MODELS[selectedModel]?.provider || bodyProvider);

  if (!provider || !PROVIDERS[provider]) {
    return jsonResponse(400, { error: `Unsupported model or provider for "${selectedModel}".` });
  }

  const cfg = PROVIDERS[provider];
  const apiKey = customApiKey || env[cfg.apiKeyEnv];
  if (!apiKey) {
    return jsonResponse(500, { error: `The ${provider} API key is not configured.` });
  }

  const messages = [
    { role: 'system', content: systemPrompt || DEFAULT_SYSTEM_PROMPT },
    ...history,
    { role: 'user', content: message.trim() },
  ];

  // Forward client aborts (Stop button) to the upstream request.
  const abortController = new AbortController();
  if (req.signal) {
    if (req.signal.aborted) abortController.abort();
    else req.signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  // Wire API is per-model (a provider's models need not share one): the model
  // entry's `api` wins, else the provider default, else chat completions.
  const isResponses = (MODELS[selectedModel]?.api || cfg.api || 'chat') === 'responses';
  const upstreamUrl = isResponses
    ? cfg.baseURL.replace(/\/+$/, '') + '/responses'
    : completionsUrl(cfg.baseURL);
  // Responses API takes `input` + `max_output_tokens`; chat completions take
  // `messages` + `max_tokens`. Same system-prompt-first message array either way.
  const upstreamBody = isResponses
    ? {
        model: selectedModel,
        input: messages,
        max_output_tokens: MAX_TOKENS,
        temperature: TEMPERATURE,
        stream: true,
      }
    : {
        model: selectedModel,
        max_tokens: MAX_TOKENS,
        temperature: TEMPERATURE,
        messages,
        stream: true,
      };
  // Go requires a stable per-conversation session id on every request
  // (MissingSessionID 400 otherwise) — conversationId when the client has it,
  // else a fresh id so the request still routes.
  const extraHeaders = (provider === 'opencode-go')
    ? { 'x-opencode-session': String(conversationId || crypto.randomUUID()) }
    : {};

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        ...extraHeaders,
      },
      body: JSON.stringify(upstreamBody),
      signal: abortController.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') return new Response(null, { status: 499 });
    console.error('Chat upstream error:', error?.message || error);
    return jsonResponse(500, { error: friendlyError(500) });
  }

  if (!upstream.ok || !upstream.body) {
    // Surface the provider error as a friendly message, extracting its code.
    // Log status + body snippet server-side (tail) — otherwise undiagnosable.
    let code = null;
    try {
      const errText = await upstream.text();
      try {
        const errBody = JSON.parse(errText);
        code = errBody?.error?.code || errBody?.error?.type || null;
      } catch { /* non-JSON error body */ }
      console.error('Chat upstream non-ok:', upstream.status, provider, selectedModel, errText.slice(0, 500));
    } catch { /* unreadable error body */ }
    const status = upstream.status === 429 ? 429 : upstream.status;
    return jsonResponse(status, { error: friendlyError(upstream.status, code) });
  }

  // Responses SSE (`response.output_text.delta`) is translated into OpenAI
  // chat-completion SSE (`choices[0].delta.content`) so the client parser and
  // the persist accumulator below stay provider-agnostic.
  let clientSource = upstream.body;
  if (isResponses) clientSource = translateResponsesStream(upstream.body);

  // tee() the (translated) body: one branch to the client verbatim, one
  // accumulated for usage logging (+ the persistence hook for logged-in
  // users). The accumulate branch runs in waitUntil so it never delays or
  // blocks the client stream. Char counts ≈ tokens ÷ 4 for cost visibility.
  const [clientBranch, persistBranch] = clientSource.tee();

  if (ctx) {
    ctx.waitUntil(
      accumulateAssistantText(persistBranch)
        .then((assistantText) => {
          console.log('Chat usage:', JSON.stringify({
            model: selectedModel, provider,
            inChars: totalChars, outChars: assistantText.length,
          }));
          if (persist) {
            return persist({
              userMessage: message.trim(),
              model: selectedModel,
              provider,
              assistantText,
              conversationId,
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
    },
  });
}

// Translate an OpenAI Responses SSE stream into OpenAI chat-completion SSE
// (`data: {"choices":[{"delta":{"content":...}}]}` … `data: [DONE]`), so the
// frontend's single parseOpenAIStreamEvent and accumulateAssistantText below
// never need provider special-casing. Non-delta events (created, done,
// completed) are swallowed; error events are re-emitted as `{error}` chunks.
function translateResponsesStream(upstreamBody) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const doneChunk = encoder.encode('data: [DONE]\n\n');
  return new ReadableStream({
    async start(controller) {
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
              let obj;
              try { obj = JSON.parse(data); } catch { continue; }
              if (typeof obj?.delta === 'string' && obj.delta) {
                controller.enqueue(encoder.encode(
                  'data: ' + JSON.stringify({ choices: [{ delta: { content: obj.delta } }] }) + '\n\n'
                ));
              } else if (obj?.error) {
                controller.enqueue(encoder.encode(
                  'data: ' + JSON.stringify({ error: obj.error }) + '\n\n'
                ));
              }
            }
          }
        }
      } catch { /* upstream aborted mid-stream; close with what we have */ }
      try { controller.enqueue(doneChunk); } catch { /* already closed */ }
      controller.close();
    },
    cancel() {
      reader.cancel().catch(() => {});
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
