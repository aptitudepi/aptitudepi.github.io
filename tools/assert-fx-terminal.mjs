#!/usr/bin/env node
// tools/assert-fx-terminal.mjs — headless check for the full-screen `fx` TUI.
// Boots the real site page against a fake OpenAI-compatible provider, launches
// the fx terminal, sends one prompt, and exits with `/quit`.

import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_PORT = 9130;
const FAKE_PORT = 9131;
const CDP_PORT = 9110;
const PROFILE = '/tmp/opencode/assert-fx-terminal-profile';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const MODEL = 'openai/gpt-oss-120b';
const LIVE = process.env.FX_LIVE === '1';
const MARKER = LIVE ? '(↑' : 'HELLO-FROM-LIBFX';
const PROMPT = LIVE ? 'Reply with OK' : 'hello';
const BASE = `http://127.0.0.1:${FAKE_PORT}/v1`;
const PAGE = LIVE
  ? `http://127.0.0.1:${SITE_PORT}/`
  : `http://127.0.0.1:${SITE_PORT}/?fx-base=${encodeURIComponent(BASE)}`;

let failures = 0;
const check = (ok, label) => {
  process.stdout.write(`${ok ? 'ok' : 'FAIL'}: ${label}\n`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Static source checks ──────────────────────────────────────────────────
const tuiSource = readFileSync(join(ROOT, 'assets/fx-tui.js'), 'utf8');
const vmSource = readFileSync(join(ROOT, 'js/vm64.js'), 'utf8');
check(tuiSource.includes('createFxTerminal'), 'full-screen fx terminal is wired');
check(tuiSource.includes('/v4/ai/language-model'), 'AI Gateway requests are intercepted');
check(tuiSource.includes('providerChatUrl()'), 'TUI model calls go to the site Worker');
check(tuiSource.includes("type: 'tool-call'"), 'native tool_calls become gateway tool-call parts');
check(tuiSource.includes('workspace,'), 'the TUI receives the Linux workspace adapter');
check(tuiSource.includes('streamLocalChatCompletion'), 'the TUI can use the on-device model');
check(vmSource.includes('assets/v86_64'), 'fx boots the 64-bit v86_64 image');
check(vmSource.includes('export async function attachVM') && vmSource.includes('export async function ensureVmWorkspace'), 'vm attach and fx share the same VM module');
check(readFileSync(join(ROOT, 'js/commands.js'), 'utf8').includes("subcommand === 'ls' || subcommand === 'cat'"), 'fx ls/cat inspect the guest workspace');
check(!readFileSync(join(ROOT, 'index.html'), 'utf8').includes('assets/libfx'), 'main page does not load libfx');
check(existsSync(join(ROOT, 'assets/libfx/fx-term.wasm')), 'fx-term.wasm is vendored');
check(statSync(join(ROOT, 'assets/libfx/fx-term.wasm')).size === 4610210, 'fx-term.wasm is the 4,610,210-byte build');
check(!existsSync(join(ROOT, 'assets/libfx/fx-core.wasm')), 'the one-shot fx-core wasm is retired');

// ── Servers ───────────────────────────────────────────────────────────────
const siteRequests = [];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};
const site = createServer((request, response) => {
  let pathname = '';
  try {
    pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  } catch {
    response.writeHead(400);
    response.end('bad path');
    return;
  }
  siteRequests.push(pathname);
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = normalize(join(ROOT, pathname));
  if (!file.startsWith(ROOT + sep)) {
    response.writeHead(403);
    response.end('forbidden');
    return;
  }
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
  } catch {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(response);
});

const fakeRequests = [];
const fake = createServer((request, response) => {
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers'] || 'authorization, content-type');
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.method === 'POST' && request.url.split('?')[0] === '/v1/chat/completions') {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      fakeRequests.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const base = { id: 'chatcmpl-libfx', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL };
      const send = (object) => response.write(`data: ${JSON.stringify(object)}\n\n`);
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      if (!body.includes('"tool_call_id"')) {
        send({
          ...base,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call-1',
                type: 'function',
                function: { name: 'shell', arguments: JSON.stringify({ action: 'run', command: 'echo fake-tool' }) },
              }],
            },
            finish_reason: null,
          }],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        for (const piece of ['HELLO-', 'FROM-', 'LIBFX']) {
          send({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
        }
        send({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 },
        });
      }
      response.write('data: [DONE]\n\n');
      response.end();
    });
    return;
  }
  response.writeHead(404);
  response.end('not found');
});

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});

let browser = null;
let ws = null;
try {
  await listen(site, SITE_PORT);
  await listen(fake, FAKE_PORT);
  rmSync(PROFILE, { recursive: true, force: true });
  browser = spawn(CHROMIUM, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-proxy-server', '--force-prefers-reduced-motion',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank',
  ], { stdio: 'ignore' });

  let target = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((entry) => entry.type === 'page');
      if (target) break;
    } catch { /* retry until CDP is up */ }
    await sleep(200);
  }
  if (!target) throw new Error('no CDP page target');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP websocket failed')), { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const exceptions = [];
  const consoleErrors = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      consoleErrors.push(`${message.params.entry.text} ${message.params.entry.url ?? ''}`.trim());
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      consoleErrors.push(`[console.${message.params.type}] ${message.params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(' ')}`);
    }
    if (typeof message.id === 'number') {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 30000);
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate failed');
    return result.result?.value;
  };
  const termText = () => evaluate(`(async () => {
    const mod = await import(new URL('/js/terminal.js', location.origin).href);
    const term = mod.getTerm();
    if (!term) return '';
    const buffer = term.buffer.active;
    const lines = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join(String.fromCharCode(10));
  })()`).catch(() => '');
  const KEYMAP = { ' ': ['Space', 32], '/': ['Slash', 191] };
  const key = async (ch) => {
    const [code, vk] = KEYMAP[ch] ?? [`Key${ch.toUpperCase()}`, ch.toUpperCase().charCodeAt(0)];
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  };
  const enter = async () => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  };
  const typeLine = async (line) => {
    for (const ch of line) await key(ch);
    await enter();
  };
  const waitFor = async (marker, seconds) => {
    for (let tick = 0; tick < seconds * 2; tick += 1) {
      const text = await termText();
      if (text.includes(marker)) return true;
      await sleep(500);
    }
    return false;
  };

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await send('Page.navigate', { url: PAGE });

  let ready = false;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    ready = Boolean(await evaluate('Boolean(document.querySelector(\'.xterm-helper-textarea\'))').catch(() => false));
    if (ready && (await termText()).includes('❯')) break;
    await sleep(500);
  }
  check(ready, 'terminal booted to a shell prompt');
  await evaluate('document.querySelector(\'.xterm-helper-textarea\').focus()');
  await sleep(500);

  await typeLine('fx');
  let earlyText = '';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await sleep(500);
    earlyText = await termText();
    if (earlyText.includes('gpt-oss-120b') || earlyText.includes('fx:')) break;
  }
  const tui = earlyText.includes('gpt-oss-120b') ? true : await waitFor('gpt-oss-120b', 60);
  check(tui, 'full-screen fx TUI became interactive');
  await typeLine(PROMPT);
  const streamed = await waitFor(MARKER, 90);
  const afterHello = await termText();
  check(streamed, LIVE ? 'TUI completed a live Worker turn' : 'TUI streamed HELLO-FROM-LIBFX after the tool result');
  if (!LIVE) {
    check(
      fakeRequests.some((body) => body.includes('"messages"') && body.includes('hello')),
      'the TUI request was translated to OpenAI messages',
    );
    check(
      fakeRequests.some((body) => body.includes('"tools"')),
      'the TUI sent its native tool schema to the model',
    );
    check(
      fakeRequests.some((body) => body.includes('"tool_call_id"')),
      'the next turn carried the native tool result',
    );
    check(
      afterHello.includes('Ran 1 command') || afterHello.includes('fake-tool'),
      'the shell tool executed in the Linux workspace',
    );
  }
  await typeLine('/quit');
  const closed = await waitFor('fx: TUI closed', 30);
  check(closed, '/quit returned to the shell');
  check(siteRequests.includes('/assets/libfx/fx-term.wasm'), 'fx-term.wasm was fetched by the TUI');
  if (LIVE) process.stderr.write(`live turn text: ${JSON.stringify(afterHello.slice(-1200))}\n`);
  check(exceptions.length === 0, 'no page exceptions');
  if (exceptions.length > 0) process.stderr.write(`exceptions: ${JSON.stringify(exceptions)}\n`);
  if (!(tui && streamed && closed)) {
    process.stderr.write(`early text: ${JSON.stringify(earlyText.slice(-1800))}\n`);
    process.stderr.write(`after hello: ${JSON.stringify(afterHello.slice(-1800))}\n`);
    process.stderr.write(`page tail: ${JSON.stringify((await termText()).slice(-1800))}\n`);
    process.stderr.write(`console: ${JSON.stringify(consoleErrors.slice(0, 12))}\n`);
  }
} catch (error) {
  failures += 1;
  process.stderr.write(`FAIL: ${error?.stack ?? error}\n`);
} finally {
  try { ws?.close(); } catch { /* socket already closed */ }
  try { browser?.kill(); } catch { /* browser already exited */ }
  site.close();
  fake.close();
}

if (failures > 0) {
  process.stderr.write(`assert-fx-terminal: ${failures} failure(s)\n`);
  process.exit(1);
}
process.stdout.write('assert-fx-terminal: all checks passed\n');
