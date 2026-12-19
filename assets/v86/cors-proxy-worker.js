// Cloudflare Worker — CORS proxy + Groq AI Gateway
// Deploy: wrangler deploy cors-proxy-worker.js --name 0

// Browser routes require an allowlisted Origin (unconditionally — no
// "only when the header is present" bypass). localhost/127.0.0.1 ports are
// for local dev; production is the bare dvxb.io / www.dvxb.io / Pages pair.
const ALLOWED_ORIGIN_EXACT = new Set([
  'https://dvxb.io',
  'https://www.dvxb.io',
  'https://aptitudepi.github.io',
]);
const ALLOWED_ORIGIN_LOCAL = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;
const BROWSER_ROUTE_PATHS = new Set(['/ai', '/ai/v1/chat/completions', '/wall', '/api/guestbook', '/ip', '/search', '/weather']);

function isAllowedOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) {
    return false;
  }
  return ALLOWED_ORIGIN_EXACT.has(origin) || ALLOWED_ORIGIN_LOCAL.test(origin);
}

// Echo only an allowlisted Origin, never `*`. Browser calls always arrive
// cross-origin from the site itself, so a wildcard buys nothing and only
// widens abuse. Header-less clients (curl, cron) simply carry no ACAO.
function corsHeadersFor(request) {
  const origin = request.headers.get('Origin');
  const corsHeaders = {
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
    'access-control-allow-headers': request.headers.get('access-control-request-headers') || 'content-type',
    'access-control-max-age': '86400',
  };
  if (isAllowedOrigin(origin)) {
    corsHeaders['access-control-allow-origin'] = origin;
    corsHeaders['vary'] = 'Origin';
  }
  return corsHeaders;
}

function forbiddenOriginResponse() {
  return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  });
}

// WAVE 9a guestbook foundation: server-side name sanitize plus slug helpers.
// WAVE 9b: the moniker is assembled server-side at POST as
// visitor-<maskedip>@<city> (IPv4 first two octets e.g. 203.0.xx.xx, IPv6
// first hextet e.g. 2001:xx, never a full IP; city from the Cloudflare IP
// lookup slug plus sanitize server-side, visitor-<maskedip>@<random-handle>
// or visitor@<random-handle> fallback when the city is unknown, never
// trusting a client-sent moniker/name/ip field).
// WAVE 9b guestbook private telemetry: owner-eyes-only encrypted blob plus
// sanitized public copy. Transport is POST {name, message, gpg} where gpg is
// the browser-encrypted armored blob (or null when client collection failed).
// The worker NEVER parses or decrypts the blob: it validates the public copy,
// persists the public post in WALL_KV, and stores the opaque blob in the
// TELEMETRY R2 bucket when bound (httpMetadata contentType
// application/pgp-encrypted plus private no-store; customMetadata postId,
// createdAt, fpHash) or in WALL_KV under telemetry:<post-id>.asc otherwise.
// Blob writes run via ctx.waitUntil so the visitor response is never gated.
// NOTE (2026-09-08): R2 is not enabled on this Cloudflare account (API 10042
// "Please enable R2 through the Cloudflare Dashboard"), so `wrangler r2
// bucket create` is BLOCKED until the owner enables R2 in the dashboard. The
// KV fallback below is the active path; add an r2_buckets TELEMETRY binding
// to wrangler.jsonc once R2 is enabled — no worker code change needed.
// Raw visitor IPs are never persisted outside the encrypted blob: rate
// limiting keeps transient HMAC daily-salt keyed counters only, and the
// moniker keeps an IP-derived city slug (random-handle fallback).
// Post shape stays {id, name, message, timestamp}: post-moderation stance (no
// queue), keep-forever (no TTL on the posts put), no archival job, no email
// anywhere. Delete tokens are random 128-bit values returned once at submit;
// the server stores ONLY a salted SHA-256 hash beside the public record and
// verifies deletes without decrypting the blob.
const WALL_OWNER_KEY_FINGERPRINT = '7301fa8f5d533ef7940695fcdfc72721be0bdde2';
const WALL_POSTS_MAX = 50;
const WALL_MESSAGE_MAX = 280;
const WALL_LINK_MAX = 2;
const WALL_RATE_LIMIT_MAX = 10;
const WALL_RATE_LIMIT_TTL_SECONDS = 3600;

const WALL_HANDLE_ADJECTIVES = [
  'amber', 'brisk', 'calm', 'dapple', 'eager', 'fable', 'glint', 'harbor',
  'ivory', 'juniper', 'kindred', 'lumen', 'mossy', 'nimble', 'opal', 'prism',
];
const WALL_HANDLE_NOUNS = [
  'fox', 'heron', 'ibis', 'jay', 'koala', 'lark', 'moth', 'newt',
  'otter', 'pipit', 'quail', 'raven', 'stoat', 'tern', 'urchin', 'wren',
];

function wallRandomHex(byteCount) {
  const randomBytes = new Uint8Array(byteCount);
  crypto.getRandomValues(randomBytes);
  const hexParts = [];
  for (const randomByte of randomBytes) {
    hexParts.push(randomByte.toString(16).padStart(2, '0'));
  }
  return hexParts.join('');
}

async function wallSha256Hex(sourceText) {
  const textBytes = new TextEncoder().encode(sourceText);
  const digestBytes = await crypto.subtle.digest('SHA-256', textBytes);
  const digestView = new Uint8Array(digestBytes);
  const hexParts = [];
  for (const digestByte of digestView) {
    hexParts.push(digestByte.toString(16).padStart(2, '0'));
  }
  return hexParts.join('');
}

async function wallHmacHex(secretText, valueText) {
  const textEncoder = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secretText),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signatureBytes = await crypto.subtle.sign('HMAC', hmacKey, textEncoder.encode(valueText));
  const signatureView = new Uint8Array(signatureBytes);
  const hexParts = [];
  for (const signatureByte of signatureView) {
    hexParts.push(signatureByte.toString(16).padStart(2, '0'));
  }
  return hexParts.join('');
}

function wallStripHtml(rawText) {
  return String(rawText ?? '').replace(/<[^>]*>/g, '');
}

function wallStripAnsi(rawText) {
  const sourceText = String(rawText ?? '');
  let cleanText = '';
  for (const glyph of sourceText) {
    const codePoint = glyph.codePointAt(0);
    const isBadControl =
      codePoint < 0x20 ? codePoint !== 0x0a && codePoint !== 0x0d && codePoint !== 0x09 : codePoint === 0x7f;
    if (isBadControl === false) {
      cleanText = `${cleanText}${glyph}`;
    }
  }
  return cleanText;
}

// Spam heuristics on the public fields only: empty, over-length, or
// link-stuffed posts are rejected with a plan-language message. Returns an
// error string, or null when the message is acceptable.
function wallSpamVerdict(cleanMessage) {
  if (cleanMessage.length === 0) {
    return 'Message cannot be empty';
  }
  if (Array.from(cleanMessage).length > WALL_MESSAGE_MAX) {
    return 'Message is too long (kept to 280 characters)';
  }
  const schemeLinks = cleanMessage.match(/https?:\/\//g) ?? [];
  const bareLinks = cleanMessage.match(/www\./g) ?? [];
  if (schemeLinks.length + bareLinks.length > WALL_LINK_MAX) {
    return 'Message looks like link spam — keep it to two links or fewer';
  }
  return null;
}

// HMAC daily-salt keyed counter with a short TTL. Only the digest is
// persisted — raw IPs never touch storage outside the encrypted blob.
async function wallRateLimitExceeded(observedIp, requestAgent, env) {
  if (env === null || env === undefined || env.WALL_KV === undefined) {
    return false;
  }
  const dayString = new Date().toISOString().slice(0, 10);
  const rateSecret =
    typeof env.RATE_LIMIT_SECRET === 'string' && env.RATE_LIMIT_SECRET.length > 0
      ? env.RATE_LIMIT_SECRET
      : 'dvxb-wall-fallback-salt';
  const digestInput = `${dayString}|${observedIp}|${requestAgent}`;
  const digestHex = await wallHmacHex(rateSecret, digestInput);
  const counterKey = `wall:rl:${dayString}:${digestHex.slice(0, 32)}`;
  const storedCount = await env.WALL_KV.get(counterKey);
  const currentCount = Number(storedCount ?? 0);
  if (Number.isFinite(currentCount) && currentCount >= WALL_RATE_LIMIT_MAX) {
    return true;
  }
  const nextCount = Number.isFinite(currentCount) ? currentCount + 1 : 1;
  await env.WALL_KV.put(counterKey, String(nextCount), { expirationTtl: WALL_RATE_LIMIT_TTL_SECONDS });
  return false;
}

// Fixed-window minute limiter for the KV-backed routes (/ai and wall POST):
// one KV bucket per salted IP hash + route + minute. Reads are awaited (the
// verdict has to be synchronous with the response); the increment rides
// ctx.waitUntil so the hot path never waits on the KV write. Fixed windows
// allow a small burst at the boundary — this is an abuse damper, not a
// billing meter.
const MINUTE_RATE_LIMITS = { ai: 20, wall: 5 };
const MINUTE_RATE_LIMIT_TTL_SECONDS = 120;

function rateLimitSecret(env) {
  return typeof env?.RATE_LIMIT_SECRET === 'string' && env.RATE_LIMIT_SECRET.length > 0
    ? env.RATE_LIMIT_SECRET
    : 'dvxb-wall-fallback-salt';
}

async function minuteRateLimit(routeKey, request, env, ctx) {
  if (env === null || env === undefined || env.WALL_KV === undefined) {
    return 'unavailable';
  }
  const observedIp = request.headers.get('cf-connecting-ip') || '';
  const minuteString = new Date().toISOString().slice(0, 16);
  const digestHex = await wallHmacHex(rateLimitSecret(env), `${minuteString}|${observedIp}`);
  const counterKey = `rl:${routeKey}:${minuteString}:${digestHex.slice(0, 32)}`;
  const storedCount = await env.WALL_KV.get(counterKey);
  const currentCount = Number(storedCount ?? 0);
  if (Number.isFinite(currentCount) && currentCount >= MINUTE_RATE_LIMITS[routeKey]) {
    return 'limited';
  }
  const incrementTask = env.WALL_KV.put(counterKey, String(Number.isFinite(currentCount) ? currentCount + 1 : 1), {
    expirationTtl: MINUTE_RATE_LIMIT_TTL_SECONDS,
  }).catch((incrementError) => {
    console.warn('rate limit: increment failed', incrementError);
  });
  if (ctx !== null && ctx !== undefined && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(incrementTask);
  } else {
    incrementTask.catch(() => {});
  }
  return 'ok';
}

function minuteRateLimitRetryAfter() {
  return String(60 - new Date().getUTCSeconds());
}

// Best-effort per-isolate minute limiter for the high-volume routes (?url= and
// /search). No cross-isolate coordination and deliberately no KV writes: the
// free plan's ~1k writes/day cannot fund a counter per proxied request, and a
// guest page load fans out dozens of ?url= requests. Buckets reset when the
// isolate recycles — this damps one abusive client, it is not a billing meter.
const PROXY_MEMORY_RATE_LIMIT_MAX = 120;
const SEARCH_MEMORY_RATE_LIMIT_MAX = 20;
const MEMORY_RATE_PRUNE_AT = 1000;
const MEMORY_RATE_WINDOWS = new Map();

async function memoryRateLimit(routeKey, request, env, maxPerMinute) {
  const observedIp = request.headers.get('cf-connecting-ip') || '';
  const minuteString = new Date().toISOString().slice(0, 16);
  const digestHex = await wallHmacHex(rateLimitSecret(env), `${minuteString}|${observedIp}`);
  const windowKey = `mem:${routeKey}:${minuteString}:${digestHex.slice(0, 32)}`;
  // Opportunistic prune keeps the map bounded without a scheduled job.
  if (MEMORY_RATE_WINDOWS.size > MEMORY_RATE_PRUNE_AT) {
    for (const existingKey of MEMORY_RATE_WINDOWS.keys()) {
      if (existingKey.includes(minuteString) === false) {
        MEMORY_RATE_WINDOWS.delete(existingKey);
      }
    }
  }
  const currentCount = MEMORY_RATE_WINDOWS.get(windowKey) ?? 0;
  if (currentCount >= maxPerMinute) {
    return false;
  }
  MEMORY_RATE_WINDOWS.set(windowKey, currentCount + 1);
  return true;
}

// Literal host checks only — nothing is resolved here, so a public hostname
// that resolves to a private address is out of scope by design. The URL parse
// also rejects credentials, non-default ports, and non-http(s) schemes.
function isPrivateProxyHost(hostname) {
  if (hostname === 'localhost' || hostname === '0.0.0.0' || hostname === '::1' || hostname === '[::1]') {
    return true;
  }
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return true;
  }
  if (hostname.startsWith('127.') || hostname.startsWith('10.') || hostname.startsWith('192.168.') || hostname.startsWith('169.254.')) {
    return true;
  }
  const private172 = hostname.match(/^172\.(\d{1,2})\./);
  if (private172 !== null) {
    const secondOctet = Number(private172[1]);
    if (secondOctet >= 16 && secondOctet <= 31) {
      return true;
    }
  }
  return false;
}

function parseProxyTarget(rawTarget) {
  let targetUrl;
  try {
    targetUrl = new URL(rawTarget);
  } catch (parseError) {
    return null;
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return null;
  }
  if (targetUrl.username !== '' || targetUrl.password !== '') {
    return null;
  }
  // new URL() normalizes default ports to '', so any remaining port is
  // non-standard for the scheme.
  if (targetUrl.port !== '') {
    return null;
  }
  if (isPrivateProxyHost(targetUrl.hostname.toLowerCase())) {
    return null;
  }
  return targetUrl;
}

function wallRandomHandle() {
  const pickBytes = new Uint8Array(3);
  crypto.getRandomValues(pickBytes);
  const adjectivePick = WALL_HANDLE_ADJECTIVES[pickBytes[0] % WALL_HANDLE_ADJECTIVES.length];
  const nounPick = WALL_HANDLE_NOUNS[pickBytes[1] % WALL_HANDLE_NOUNS.length];
  const digitSuffix = String((pickBytes[2] % 90) + 10);
  return `${adjectivePick}-${nounPick}-${digitSuffix}`;
}

function wallTimingEqual(firstHex, secondHex) {
  if (firstHex.length !== secondHex.length) {
    return false;
  }
  let difference = 0;
  for (let compareIndex = 0; compareIndex < firstHex.length; compareIndex += 1) {
    difference |= firstHex.charCodeAt(compareIndex) ^ secondHex.charCodeAt(compareIndex);
  }
  return difference === 0;
}

// Synchronous armor-envelope verdict so POST can report a telemetry status.
// Returns null when the blob is accepted for async store, else a short
// skipped:<reason> suffix ('missing' for absent/non-armored, 'oversize' past
// the 128KiB cap). The put itself still runs via ctx.waitUntil, so 'stored'
// means queued — the visitor response is never gated on the blob write.
function wallTelemetryVerdict(armoredBlob) {
  if (typeof armoredBlob !== 'string' || armoredBlob.startsWith('-----BEGIN PGP MESSAGE-----') === false) {
    return 'missing';
  }
  if (armoredBlob.length > 131072) {
    return 'oversize';
  }
  return null;
}

// Opaque blob store: validates the armor envelope only (never the plaintext),
// then persists via ctx.waitUntil so the visitor response is never gated.
function queueWallTelemetryStore(postId, createdAt, armoredBlob, env, ctx) {
  const persistTask = (async () => {
    try {
      const skipReason = wallTelemetryVerdict(armoredBlob);
      if (skipReason !== null) {
        if (skipReason === 'oversize') {
          console.warn('wall telemetry: blob oversize, dropped');
        }
        return;
      }
      const postIdText = String(postId);
      if (env !== null && env !== undefined && env.TELEMETRY !== undefined) {
        await env.TELEMETRY.put(`telemetry/${postIdText}.asc`, armoredBlob, {
          httpMetadata: { contentType: 'application/pgp-encrypted', cacheControl: 'private, no-store' },
          customMetadata: { postId: postIdText, createdAt, fpHash: WALL_OWNER_KEY_FINGERPRINT },
        });
        return;
      }
      if (env !== null && env !== undefined && env.WALL_KV !== undefined) {
        await env.WALL_KV.put(`telemetry:${postIdText}.asc`, armoredBlob, {
          metadata: { postId: postIdText, createdAt, fpHash: WALL_OWNER_KEY_FINGERPRINT },
        });
      }
    } catch (storeError) {
      console.warn('wall telemetry: blob store failed', storeError);
    }
  })();
  if (ctx !== null && ctx !== undefined && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(persistTask);
    return;
  }
  persistTask.catch((waitError) => {
    console.warn('wall telemetry: blob store failed', waitError);
  });
}

function slugWallSegment(rawSegment) {
  const lowered = String(rawSegment ?? '').trim().toLowerCase();
  const keptChars = [];
  for (const glyph of lowered) {
    const codePoint = glyph.codePointAt(0);
    const isLowerLetter = codePoint >= 0x61 && codePoint <= 0x7A;
    const isDigitChar = codePoint >= 0x30 && codePoint <= 0x39;
    if (isLowerLetter || isDigitChar) {
      keptChars.push(glyph);
    } else if (glyph === ' ' || glyph === '_' || glyph === '-' || glyph === '.') {
      keptChars.push('-');
    }
  }
  return keptChars.join('').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

function sanitizeWallName(rawName) {
  const slugText = slugWallSegment(rawName);
  if (!slugText) {
    return 'Anonymous Visitor';
  }
  return slugText.slice(0, 40);
}

// Masked-IP segment for the public moniker: IPv4 keeps the first two
// octets (203.0.xx.xx), IPv6 keeps the first hextet (2001:xx). Returns null
// when the observed IP is missing or unparsable, so the moniker falls back
// to the bare visitor@... shape. A full IP never enters the moniker.
function maskWallIp(observedIp) {
  const candidateText = String(observedIp ?? '').trim().toLowerCase().slice(0, 64);
  if (candidateText.length === 0) {
    return null;
  }
  const octetParts = candidateText.split('.');
  if (octetParts.length === 4 && candidateText.includes(':') === false) {
    const octetNumbers = [];
    for (const octetText of octetParts) {
      if (/^\d{1,3}$/.test(octetText) === false) {
        return null;
      }
      const octetNumber = Number(octetText);
      if (Number.isInteger(octetNumber) === false || octetNumber < 0 || octetNumber > 255) {
        return null;
      }
      octetNumbers.push(String(octetNumber));
    }
    return `${octetNumbers[0]}.${octetNumbers[1]}.xx.xx`;
  }
  if (candidateText.includes(':')) {
    if (/^[0-9a-f:.]+$/.test(candidateText) === false) {
      return null;
    }
    const hextetParts = candidateText.split(':');
    const firstHextet = String(hextetParts[0] ?? '').replace(/[^0-9a-f]/g, '').slice(0, 4);
    if (firstHextet.length === 0) {
      return null;
    }
    return `${firstHextet}:xx`;
  }
  return null;
}

// Groq's streaming parser drops native tool calls for some models (Qwen3.8
// emits raw XML, gpt-oss trips tool_use_failed), but the same request returns
// proper OpenAI tool_calls off-stream. Tools therefore go out non-streaming
// and are re-emitted here as ordinary chat.completion.chunk SSE events.
function completionToSse(payload) {
  const choice = payload?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const base = {
    id: payload?.id || 'chatcmpl-worker',
    object: 'chat.completion.chunk',
    created: payload?.created || Math.floor(Date.now() / 1000),
    model: payload?.model || 'qwen/qwen3.8-27b',
  };
  const chunks = [{
    ...base,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  }];
  if (typeof message.content === 'string' && message.content.length > 0) {
    chunks.push({ ...base, choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }] });
  }
  toolCalls.forEach((call, index) => {
    chunks.push({
      ...base,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index,
            id: call.id || `call-${index}`,
            type: 'function',
            function: {
              name: call.function?.name || '',
              arguments: typeof call.function?.arguments === 'string'
                ? call.function.arguments
                : JSON.stringify(call.function?.arguments ?? {}),
            },
          }],
        },
        finish_reason: null,
      }],
    });
  });
  const finish = {
    ...base,
    choices: [{
      index: 0,
      delta: {},
      finish_reason: choice.finish_reason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    }],
  };
  if (payload?.usage) finish.usage = payload.usage;
  chunks.push(finish);
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
}

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  const originAllowed = isAllowedOrigin(origin);
  const corsHeaders = corsHeadersFor(request);

  // Any browser request that names a disallowed origin is refused outright;
  // the browser routes below additionally require an allowlisted Origin even
  // when the header is absent (curl-style callers must not reach /ai or the
  // open ?url= relay).
  if (origin !== null && originAllowed === false) {
    return forbiddenOriginResponse();
  }

  const requiresOrigin =
    BROWSER_ROUTE_PATHS.has(url.pathname) ||
    url.pathname.startsWith('/api/guestbook/') ||
    (url.pathname === '/' && request.method === 'POST') ||
    url.searchParams.has('url');
  if (requiresOrigin && originAllowed === false) {
    return forbiddenOriginResponse();
  }

  // Handle CORS preflight; only an allowlisted Origin gets an echo.
  if (request.method === 'OPTIONS') {
    if (originAllowed === false) {
      return forbiddenOriginResponse();
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // ── 1. Groq AI Gateway Handler (/ai or POST to worker) ──
  // WAVE 9a: the bare-POST fallback is scoped to the root path so POST /wall
  // reaches the guestbook handler below (it was previously swallowed here).
  // `/ai/v1/chat/completions` is the same gateway in OpenAI-compatible form,
  // used by the lazy libfx page (`/fx/`). It shares the /ai KV limiter,
  // origin allowlist, and Groq key.
  const isAiChatCompletions = url.pathname === '/ai/v1/chat/completions';
  if (url.pathname === '/ai' || isAiChatCompletions || (url.pathname === '/' && request.method === 'POST' && !url.searchParams.get('url'))) {
    // Fail closed when KV is unavailable: /ai spends the owner's Groq quota.
    let aiLimitVerdict = 'unavailable';
    try {
      aiLimitVerdict = await minuteRateLimit('ai', request, env, ctx);
    } catch (limitError) {
      console.warn('ai: rate-limit check failed closed', limitError);
      aiLimitVerdict = 'unavailable';
    }
    if (aiLimitVerdict === 'unavailable') {
      return new Response(JSON.stringify({ error: 'Rate limit store unavailable — try again shortly' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (aiLimitVerdict === 'limited') {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded — try again shortly' }), {
        status: 429,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': minuteRateLimitRetryAfter() },
      });
    }
    try {
      const body = await request.json();
      const apiKey = (env?.GROQ_API_KEY) || (typeof GROQ_API_KEY !== 'undefined' ? GROQ_API_KEY : '');
      if (!apiKey) {
        return new Response(JSON.stringify({ error: 'GROQ_API_KEY secret missing in Cloudflare worker configuration' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      // Streaming is the site default; `stream:false` stays available for
      // OpenAI-compatible clients that need a single JSON response (and for
      // providers that only parse tool calls off-stream).
      const wantStream = body.stream !== false;
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const upstreamStream = wantStream && !hasTools;
      const groqResp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: body.model || 'qwen/qwen3.8-27b',
          messages: body.messages,
          stream: upstreamStream,
          max_tokens: body.max_tokens || 1024,
          temperature: body.temperature || 0.2,
          ...(hasTools ? { tools: body.tools } : {}),
          ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice } : {}),
        }),
      });

      if (!groqResp.ok) {
        return new Response(groqResp.body, {
          status: groqResp.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
        });
      }
      if (wantStream && hasTools) {
        const payload = await groqResp.json();
        return new Response(completionToSse(payload), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
      }

      return new Response(groqResp.body, {
        status: groqResp.status,
        headers: {
          ...corsHeaders,
          'Content-Type': wantStream ? 'text/event-stream' : 'application/json',
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
  }

  // ── 2. Web Search API Endpoint (/search?q=query) ──
  if (url.pathname === '/search') {
    // 20/min in memory (best-effort, zero KV writes): this fans out to an
    // external search API, so damp per-IP bursts without a KV write/search.
    let searchAllowed = true;
    try {
      searchAllowed = await memoryRateLimit('search', request, env, SEARCH_MEMORY_RATE_LIMIT_MAX);
    } catch (limitError) {
      console.warn('search: in-memory rate-limit check failed open', limitError);
    }
    if (searchAllowed === false) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded — try again shortly' }), {
        status: 429,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': minuteRateLimitRetryAfter() },
      });
    }
    const query = url.searchParams.get('q');
    if (!query) {
      return new Response(JSON.stringify({ error: 'Missing ?q= search query' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    try {
      const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const ddgRes = await fetch(ddgUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });
      const html = await ddgRes.text();

      const results = [];
      const resultRegex = /<a class="result__url" href="([^"]+)[\s\S]*?<a class="result__a"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
      let match;
      while ((match = resultRegex.exec(html)) !== null && results.length < 5) {
        const rawUrl = match[1].trim();
        const title = match[2].replace(/<[^>]+>/g, '').trim();
        const snippet = match[3].replace(/<[^>]+>/g, '').trim();
        
        let cleanUrl = rawUrl;
        if (rawUrl.includes('uddg=')) {
          try {
            const uParam = new URLSearchParams(rawUrl.split('?')[1]).get('uddg');
            if (uParam) cleanUrl = decodeURIComponent(uParam);
          } catch (uddgError) {
            console.warn('search: uddg unwrap failed', uddgError);
          }
        }

        if (title && snippet) {
          results.push({ title, snippet, url: cleanUrl });
        }
      }

      return new Response(JSON.stringify({ query, count: results.length, results }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: `Search failed: ${err.message}` }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }

  // ── 3. Weather API Endpoint (/weather?city=city) ──
  if (url.pathname === '/weather') {
    // Origin-gated above and left unthrottled on purpose: one small wttr.in
    // request per command, and the gate already removes drive-by use.
    const city = url.searchParams.get('city') || 'auto';
    try {
      const weatherRes = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`);
      const data = await weatherRes.json();
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: `Weather fetch failed: ${err.message}` }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }

  // In-memory fallback array for global guestbook entries
  let WALL_POSTS = typeof globalThis._WALL_POSTS !== 'undefined' ? globalThis._WALL_POSTS : [];
  globalThis._WALL_POSTS = WALL_POSTS;
  if (typeof globalThis._WALL_DELTOKENS === 'undefined') {
    globalThis._WALL_DELTOKENS = {};
  }

  // ── 5. Global Guestbook Endpoint (/wall) ──
  if (url.pathname === '/wall') {
    if (request.method === 'GET') {
      // Reads stay unthrottled (and therefore fail open): this endpoint is
      // public, read-only, and cheap — a KV outage must not blank the wall.
      let posts = WALL_POSTS;
      if (env?.WALL_KV) {
        try {
          const stored = await env.WALL_KV.get('posts', { type: 'json' });
          if (stored) posts = stored;
        } catch (readError) {
          console.warn('wall: kv read failed', readError);
        }
      }
      return new Response(JSON.stringify({ posts }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    if (request.method === 'POST') {
      // 5/min per visitor hash on top of the legacy 10/hour wall counter.
      // Fail open here (unlike /ai) so a KV blip never blocks guestbook posts.
      let wallMinuteVerdict = 'unavailable';
      try {
        wallMinuteVerdict = await minuteRateLimit('wall', request, env, ctx);
      } catch (limitError) {
        console.warn('wall: minute rate-limit check failed open', limitError);
      }
      if (wallMinuteVerdict === 'limited') {
        return new Response(JSON.stringify({ error: 'The guestbook is catching its breath — please try again in a little while.' }), {
          status: 429,
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': minuteRateLimitRetryAfter() },
        });
      }
      try {
        const body = await request.json();
        // WAVE 9b guestbook: no AI replies, no approval queue
        // (post-moderation stance), keep-forever (no TTL on the KV put
        // below), no archival job, no email field anywhere. The public copy
        // is anonymous-by-design: any body.moniker or body.name sent by a
        // client is ignored on purpose (the moniker is assembled server-side
        // as visitor-<maskedip>@<city-slug> with a random-handle fallback),
        // and any top-level body.ip is likewise ignored — the client puts
        // its fetched IP only inside the encrypted telemetry blob, which
        // this worker never parses or decrypts.
        const observedIp = request.headers.get('cf-connecting-ip') || '';
        const requestAgent = request.headers.get('user-agent') || '';
        let limitedVisitor = false;
        try {
          limitedVisitor = await wallRateLimitExceeded(observedIp, requestAgent, env);
        } catch (limitError) {
          console.warn('wall: rate-limit check failed open', limitError);
          limitedVisitor = false;
        }
        if (limitedVisitor) {
          return new Response(JSON.stringify({ error: 'The guestbook is catching its breath — please try again in a little while.' }), { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const rawMessage = typeof body.message === 'string' ? body.message : '';
        const cleanMessage = wallStripAnsi(wallStripHtml(rawMessage)).trim().slice(0, 280);
        const spamError = wallSpamVerdict(cleanMessage);
        if (spamError) {
          return new Response(JSON.stringify({ error: spamError }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const cloudCity = request.cf && typeof request.cf.city === 'string' ? request.cf.city : '';
        const citySlug = slugWallSegment(cloudCity);
        const maskedIp = maskWallIp(observedIp);
        const visitorPrefix = maskedIp === null ? 'visitor' : `visitor-${maskedIp}`;
        const monikerName = citySlug
          ? `${visitorPrefix}@${citySlug}`.slice(0, 64)
          : `${visitorPrefix}@${wallRandomHandle()}`;

        // Post shape: { id, name, message, timestamp }. Stored legacy posts
        // keep their aiReply field until overwritten; clients no longer read
        // it. One-time migration (do NOT execute here): delete the key once
        // via `wrangler kv:key delete --binding WALL_KV posts` to drop it.
        const postId = Date.now();
        const createdAt = new Date().toISOString().split('T')[0];
        const newPost = {
          id: postId,
          name: monikerName,
          message: cleanMessage,
          timestamp: createdAt
        };

        // Read-before-write: WALL_POSTS is per-isolate memory (empty on a
        // fresh isolate), so load the KV copy first — otherwise this POST
        // overwrites everyone else's posts with only the new one.
        let currentPosts = WALL_POSTS;
        if (env?.WALL_KV) {
          try {
            const storedPosts = await env.WALL_KV.get('posts', { type: 'json' });
            if (Array.isArray(storedPosts)) currentPosts = storedPosts;
          } catch (readError) { console.warn('wall: kv read failed', readError); }
        }
        currentPosts.unshift(newPost);
        if (currentPosts.length > WALL_POSTS_MAX) currentPosts.length = WALL_POSTS_MAX;
        WALL_POSTS = currentPosts;
        globalThis._WALL_POSTS = currentPosts;

        if (env?.WALL_KV) {
          try { await env.WALL_KV.put('posts', JSON.stringify(currentPosts)); } catch (persistError) { console.warn('wall: kv put failed', persistError); }
        }

        // Delete token: random 128-bit, returned once; the server stores
        // ONLY a salted SHA-256 hash beside the public record, so deletes
        // verify without ever decrypting the telemetry blob. Token loss
        // falls back to manual review by the site owner.
        const deleteToken = wallRandomHex(16);
        const tokenSalt = wallRandomHex(16);
        const tokenHash = await wallSha256Hex(`${tokenSalt}:${deleteToken}`);
        const tokenKey = `wall:deltoken:${String(postId)}`;
        const tokenRecord = JSON.stringify({ salt: tokenSalt, hash: tokenHash });
        if (env?.WALL_KV) {
          try { await env.WALL_KV.put(tokenKey, tokenRecord); } catch (tokenError) { console.warn('wall: delete-token put failed', tokenError); }
        } else {
          globalThis._WALL_DELTOKENS[tokenKey] = tokenRecord;
        }

        // Private telemetry blob: opaque to this worker (never parsed or
        // decrypted). Stored via ctx.waitUntil so the visitor response below
        // is never gated on the blob write. The verdict is computed
        // synchronously so the response carries an additive, verifiable
        // telemetry status ('stored' = queued, 'skipped:<reason>' otherwise).
        const armoredBlob = typeof body.gpg === 'string' ? body.gpg : '';
        const telemetrySkip = wallTelemetryVerdict(armoredBlob);
        queueWallTelemetryStore(postId, createdAt, armoredBlob, env, ctx);

        return new Response(JSON.stringify({ success: true, post: newPost, deleteToken, telemetry: telemetrySkip === null ? 'stored' : `skipped:${telemetrySkip}` }), {
          status: 201,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: `Wall post failed: ${err.message}` }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
  }

  // ── 5b. Guestbook API alias (/api/guestbook) ──
  // GET lists the same sanitized public copy as /wall (used by the owner
  // decrypt CLI). DELETE /api/guestbook/:id removes a post when the
  // one-time delete token verifies against the stored salted hash.
  if (url.pathname === '/api/guestbook' && request.method === 'GET') {
    let apiPosts = WALL_POSTS;
    if (env?.WALL_KV) {
      try {
        const storedPosts = await env.WALL_KV.get('posts', { type: 'json' });
        if (storedPosts) apiPosts = storedPosts;
      } catch (apiReadError) {
        console.warn('wall: api kv read failed', apiReadError);
      }
    }
    return new Response(JSON.stringify({ posts: apiPosts }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const guestbookDeleteMatch = url.pathname.match(/^\/api\/guestbook\/([A-Za-z0-9_-]+)$/);
  if (guestbookDeleteMatch && request.method === 'DELETE') {
    try {
      const targetId = guestbookDeleteMatch[1];
      let suppliedToken = url.searchParams.get('token') || '';
      try {
        const deleteBody = await request.json();
        if (deleteBody && typeof deleteBody.token === 'string') {
          suppliedToken = deleteBody.token;
        }
      } catch (bodyError) {
        console.warn('wall: delete body unreadable, trying query token', bodyError);
      }
      if (!suppliedToken) {
        return new Response(JSON.stringify({ error: 'Delete token required — contact the site owner for manual review if it was lost.' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const tokenKey = `wall:deltoken:${targetId}`;
      let storedRecord = null;
      if (env?.WALL_KV) {
        try {
          storedRecord = await env.WALL_KV.get(tokenKey, { type: 'json' });
        } catch (tokenReadError) {
          console.warn('wall: delete-token read failed', tokenReadError);
        }
      } else if (globalThis._WALL_DELTOKENS[tokenKey]) {
        try {
          storedRecord = JSON.parse(globalThis._WALL_DELTOKENS[tokenKey]);
        } catch (parseError) {
          console.warn('wall: in-memory token parse failed', parseError);
        }
      }
      if (storedRecord === null || storedRecord === undefined || typeof storedRecord.salt !== 'string' || typeof storedRecord.hash !== 'string') {
        return new Response(JSON.stringify({ error: 'Unknown or expired delete token — contact the site owner for manual review.' }), { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const candidateHash = await wallSha256Hex(`${storedRecord.salt}:${suppliedToken}`);
      if (wallTimingEqual(candidateHash, storedRecord.hash) === false) {
        return new Response(JSON.stringify({ error: 'Unknown or expired delete token — contact the site owner for manual review.' }), { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      let currentPosts = WALL_POSTS;
      if (env?.WALL_KV) {
        try {
          const storedPosts = await env.WALL_KV.get('posts', { type: 'json' });
          if (storedPosts) currentPosts = storedPosts;
        } catch (listError) {
          console.warn('wall: delete list read failed', listError);
        }
      }
      const keptPosts = currentPosts.filter((keptPost) => String(keptPost.id) !== targetId);
      WALL_POSTS = keptPosts;
      globalThis._WALL_POSTS = keptPosts;
      const cleanupTask = (async () => {
        try {
          if (env?.WALL_KV) {
            await env.WALL_KV.put('posts', JSON.stringify(keptPosts));
            await env.WALL_KV.delete(tokenKey);
            await env.WALL_KV.delete(`telemetry:${targetId}.asc`);
          } else {
            delete globalThis._WALL_DELTOKENS[tokenKey];
          }
          if (env !== null && env !== undefined && env.TELEMETRY !== undefined) {
            await env.TELEMETRY.delete(`telemetry/${targetId}.asc`);
          }
        } catch (cleanupError) {
          console.warn('wall: delete cleanup failed', cleanupError);
        }
      })();
      if (ctx !== null && ctx !== undefined && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(cleanupTask);
      } else {
        await cleanupTask;
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: `Wall delete failed: ${err.message}` }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
  }

  // ── 4. Public IP / ping endpoint (/ip) ──
  // Serves js/commands.js runMyipCommand, which expects JSON
  // {ip, city, country, continent, asOrganization, asn, ray}.
  // Derived server-side from the Cloudflare edge (cf-connecting-ip +
  // request.cf) — never trusts client input. CORS headers included so
  // browser fetches never surface as opaque CORS failures.
  if (url.pathname === '/ip') {
    const observedIp = request.headers.get('cf-connecting-ip') || '';
    const edgeInfo = request.cf || {};
    const ipPayload = {
      ip: observedIp,
      city: typeof edgeInfo.city === 'string' ? edgeInfo.city : '',
      country: typeof edgeInfo.country === 'string' ? edgeInfo.country : '',
      continent: typeof edgeInfo.continent === 'string' ? edgeInfo.continent : '',
      asOrganization: typeof edgeInfo.asOrganization === 'string' ? edgeInfo.asOrganization : '',
      asn: edgeInfo.asn !== undefined && edgeInfo.asn !== null ? String(edgeInfo.asn) : '',
      ray: request.headers.get('cf-ray') || '',
    };
    return new Response(JSON.stringify(ipPayload), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  // ── 2. Existing v86 CORS Proxy Handler (?url=...) ──
  const target = url.searchParams.get('url');
  if (!target) {
    return new Response('Missing ?url= parameter or /ai endpoint', {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'text/plain' },
    });
  }

  // 120/min per visitor hash, in memory (best-effort, zero KV writes): guest
  // browsing fans out dozens of subrequests per page, so 20/min would break
  // v86, and a KV write per proxied request would exhaust the free daily quota.
  let proxyAllowed = true;
  try {
    proxyAllowed = await memoryRateLimit('proxy', request, env, PROXY_MEMORY_RATE_LIMIT_MAX);
  } catch (limitError) {
    console.warn('proxy: in-memory rate-limit check failed open', limitError);
  }
  if (proxyAllowed === false) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded — try again shortly' }), {
      status: 429,
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': minuteRateLimitRetryAfter() },
    });
  }

  const proxyTarget = parseProxyTarget(target);
  if (proxyTarget === null) {
    return new Response(JSON.stringify({ error: 'Blocked proxy target' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const headers = new Headers(request.headers);
  headers.delete('cf-connecting-ip');
  headers.delete('x-forwarded-for');
  headers.delete('x-real-ip');
  headers.delete('cf-ray');
  headers.delete('cf-visitor');

  const proxyRequest = new Request(proxyTarget.href, {
    method: request.method,
    headers,
    body: ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? null : request.body,
    redirect: 'follow',
  });

  let response;
  try {
    response = await fetch(proxyRequest);
  } catch (err) {
    return new Response(`Fetch failed: ${err.message}`, { status: 502 });
  }

  const responseHeaders = new Headers(response.headers);
  Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
  responseHeaders.delete('content-encoding');
  responseHeaders.delete('content-length');
  responseHeaders.delete('transfer-encoding');

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  }
};

export { slugWallSegment, sanitizeWallName, maskWallIp };
