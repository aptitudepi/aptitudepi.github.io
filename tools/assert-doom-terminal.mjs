#!/usr/bin/env node
// tools/assert-doom-terminal.mjs — static + headless checks for terminal-doom.
// Verifies the patched source, guest rootfs blobs, xterm beta wiring, and the
// unlisted registry entry, then boots the real site/rootfs and plays DOOM via
// the pseudo-shell `doom` command through the vendored Kitty image addon.

import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COMMANDS, COMMAND_COMPLETION_NAMES, resolveCommand } from '../js/commands.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_PORT = 9182;
const CDP_PORT = 9183;
const PROFILE = '/tmp/opencode/assert-doom-terminal-profile';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const ROOTFS_DIR = join(ROOT, 'assets/v86_64/images/alpine-rootfs-flat');

let failures = 0;
const check = (ok, label) => {
  process.stdout.write(`${ok ? 'ok' : 'FAIL'}: ${label}\n`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Static source checks ──────────────────────────────────────────────────
const doomSource = readFileSync(join(ROOT, 'assets/doom/main.zig'), 'utf8');
const vmSource = readFileSync(join(ROOT, 'js/vm64.js'), 'utf8');
check(doomSource.includes('writeFrame'), 'patched main.zig carries writeFrame');
check(doomSource.includes('f=100'), 'Kitty frames use native PNG (f=100)');
check(doomSource.includes('I_VideoBuffer'), 'frames are built from Doom I_VideoBuffer');
check(doomSource.includes('DG_ScreenBuffer'), 'palette is sampled from DG_ScreenBuffer');
check(doomSource.includes('/dev/hvc1'), 'frames use the /dev/hvc1 virtio-console port');
check(doomSource.includes('sgr_pixels = false'), 'mouse input stays in cell coordinates (sgr_pixels=false)');
check(vmSource.includes('virtio_console: true'), 'component enables virtio_console');
check(vmSource.includes('virtio-console1-output-bytes'), 'component listens to virtio-console port 1');
const indexHtml = readFileSync(join(ROOT, 'index.html'), 'utf8');
check(indexHtml.includes('@xterm/xterm@6.1.0-beta.340'), 'index.html pins xterm 6.1.0-beta.340');
check(!indexHtml.includes('@xterm/xterm@6.0.0'), 'index.html no longer loads xterm 6.0.0');
const terminalSource = readFileSync(join(ROOT, 'js/terminal.js'), 'utf8');
check(terminalSource.includes('kittyKeyboard: true'), 'terminal enables kitty keyboard extensions');
check(terminalSource.includes('ensureTerminalImages'), 'terminal exposes the shared image addon loader');

const doomEntry = resolveCommand('doom');
check(typeof doomEntry?.run === 'function' && doomEntry?.listed === false, 'doom is a runnable unlisted command');
check(COMMAND_COMPLETION_NAMES.includes('doom') && !COMMANDS.includes('doom'), 'doom tab-completes without changing the listed help set');

// ── Guest rootfs checks ───────────────────────────────────────────────────
const alpineFs = JSON.parse(readFileSync(join(ROOT, 'assets/v86_64/images/alpine-fs.json'), 'utf8'));
function findEntry(entryPath) {
  const segments = entryPath.split('/').filter(Boolean);
  let entries = alpineFs.fsroot;
  let found = null;
  for (const segment of segments) {
    const entry = entries.find((candidate) => candidate[0] === segment);
    if (!entry) return null;
    found = entry;
    entries = Array.isArray(entry[6]) ? entry[6] : [];
  }
  return found;
}

const wrapperEntry = findEntry('/usr/local/bin/terminal-doom');
const doomLinkEntry = findEntry('/usr/local/bin/doom');
const binaryEntry = findEntry('/usr/local/libexec/terminal-doom');
const wadEntry = findEntry('/usr/local/share/doom/doom1.wad');
const rootWadLink = findEntry('/doom1.wad');
check(Boolean(wrapperEntry && doomLinkEntry && binaryEntry && wadEntry), 'guest rootfs has doom wrapper, symlink, binary, and WAD');
check(rootWadLink === null, 'root /doom1.wad symlink is absent');
check(wrapperEntry?.[1] === 200 && wrapperEntry?.[3] === 33261 && wrapperEntry?.[6] === 'd2ba35fbdd.bin.zst', 'guest doom wrapper entry');
check(doomLinkEntry?.[3] === 41471 && doomLinkEntry?.[6] === '/usr/local/bin/terminal-doom', 'guest doom symlink targets the wrapper');
check(binaryEntry?.[1] === 1365824 && binaryEntry?.[3] === 33261 && binaryEntry?.[6] === '7370839ada.bin.zst', 'guest terminal-doom binary entry');
check(wadEntry?.[1] === 4196020 && wadEntry?.[3] === 33188 && wadEntry?.[6] === '1d7d43be50.bin.zst', 'guest doom1.wad entry');

function verifyBlob(entry, label) {
  const blobName = entry?.[6];
  const declaredSize = entry?.[1];
  const blobPath = join(ROOTFS_DIR, String(blobName ?? ''));
  const blobExists = typeof blobName === 'string' && existsSync(blobPath);
  check(blobExists, `${label} blob exists (${blobName})`);
  if (!blobExists) return null;
  let raw;
  try {
    raw = zstdDecompressSync(readFileSync(blobPath));
  } catch (error) {
    check(false, `${label} zstd decompresses (${error?.message ?? error})`);
    return null;
  }
  const sha256 = createHash('sha256').update(raw).digest('hex');
  check(sha256.startsWith(blobName.slice(0, 10)), `${label} sha256 matches blob prefix (${sha256.slice(0, 10)})`);
  check(raw.length === declaredSize, `${label} declared size matches (${raw.length})`);
  return raw;
}

const wrapperRaw = verifyBlob(wrapperEntry, 'doom wrapper');
const binaryRaw = verifyBlob(binaryEntry, 'terminal-doom binary');
const wadRaw = verifyBlob(wadEntry, 'doom1.wad');
const wrapperText = wrapperRaw?.toString('utf8') ?? '';
check(wrapperText.includes('-iwad /usr/local/share/doom/doom1.wad') && wrapperText.includes('exec /usr/local/libexec/terminal-doom'), 'wrapper injects -iwad and execs terminal-doom');
const isElf64X86 = Boolean(binaryRaw && binaryRaw.length >= 20
  && binaryRaw[0] === 0x7f && binaryRaw[1] === 0x45 && binaryRaw[2] === 0x4c && binaryRaw[3] === 0x46
  && binaryRaw[4] === 2 && binaryRaw.readUInt16LE(18) === 62);
check(isElf64X86, 'terminal-doom is a 64-bit x86-64 ELF');
check(Boolean(wadRaw && wadRaw.subarray(0, 4).toString('latin1') === 'IWAD'), 'doom1.wad starts with the IWAD header');

let leafSizeSum = 0;
const sumLeafSizes = (entries) => {
  for (const entry of entries) {
    if (Array.isArray(entry[6])) sumLeafSizes(entry[6]);
    else leafSizeSum += entry[1];
  }
};
sumLeafSizes(alpineFs.fsroot);
check(leafSizeSum === alpineFs.size, `alpine-fs.json size matches leaf sum (${leafSizeSum})`);

// ── Headless end-to-end ───────────────────────────────────────────────────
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

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});

let browser = null;
let ws = null;
try {
  await listen(site, SITE_PORT);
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
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args?.map((arg) => arg.value ?? arg.description ?? arg.type).join(' '));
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

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await send('Page.navigate', { url: `http://127.0.0.1:${SITE_PORT}/` });

  let ready = false;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    ready = Boolean(await evaluate("Boolean(document.querySelector('.xterm-helper-textarea'))").catch(() => false));
    if (ready && (await termText()).includes('❯')) break;
    await sleep(500);
  }
  check(ready, 'terminal booted to a shell prompt');

  const submitted = await evaluate(`(async () => {
    const t = await import(new URL('/js/terminal.js', location.origin).href);
    const addon = await t.ensureTerminalImages();
    window.__doomImages = 0;
    addon.onImageAdded(() => { window.__doomImages += 1; });
    return t.injectAndSubmitLine('doom');
  })()`);
  check(Boolean(submitted), 'pseudo-shell doom command accepted');

  let doomState = { images: 0, mode: 'local', alt: null };
  const doomStart = Date.now();
  for (let attempt = 0; attempt < 180; attempt += 1) {
    doomState = await evaluate(`(async () => {
      const t = await import(new URL('/js/terminal.js', location.origin).href);
      const term = t.getTerm();
      return { images: window.__doomImages ?? 0, mode: t.getMode(), alt: term?.buffer?.active?.type ?? null };
    })()`).catch(() => doomState);
    if (doomState.images >= 3 && doomState.mode === 'v86') break;
    await sleep(500);
  }
  const elapsedSeconds = ((Date.now() - doomStart) / 1000).toFixed(1);
  check(
    doomState.mode === 'v86' && doomState.images >= 3,
    `doom rendered indexed-PNG Kitty frames from the guest rootfs (${doomState.images} images in ${elapsedSeconds}s)`,
  );
  const serialHasFrames = await evaluate(`(async () => {
    const mod = await import(new URL('/js/vm64.js', location.origin).href);
    return (mod.getVmSerialTail ? mod.getVmSerialTail() : '').includes(String.fromCharCode(27) + '_Gf=100');
  })()`).catch(() => false);
  check(!serialHasFrames, 'Kitty PNG frames bypassed serial (virtio-console port 1)');
  check(doomState.alt === 'alternate', 'terminal is on the alternate screen');
  check(siteRequests.includes('/assets/v86_64/images/alpine-fs.json'), 'real guest rootfs was fetched');
  check(siteRequests.includes('/vendor/xterm/xterm-image-addon.js'), 'vendored image addon was fetched');
  check(exceptions.length === 0, 'no page exceptions');
  if (exceptions.length > 0) process.stderr.write(`exceptions: ${JSON.stringify(exceptions)}\n`);
  if (!(doomState.mode === 'v86' && doomState.images >= 3)) {
    const serialTail = await evaluate(`(async () => {
      const mod = await import(new URL('/js/vm64.js', location.origin).href);
      return mod.getVmSerialTail ? mod.getVmSerialTail().slice(-1200) : '';
    })()`).catch(() => '');
    process.stderr.write(`doom state: ${JSON.stringify(doomState)}\n`);
    process.stderr.write(`serial tail: ${JSON.stringify(serialTail)}\n`);
    process.stderr.write(`page tail: ${JSON.stringify((await termText()).slice(-1200))}\n`);
    process.stderr.write(`console: ${JSON.stringify(consoleErrors.slice(0, 12))}\n`);
  }
} catch (error) {
  failures += 1;
  process.stderr.write(`FAIL: ${error?.stack ?? error}\n`);
} finally {
  try { ws?.close(); } catch { /* socket already closed */ }
  try { browser?.kill(); } catch { /* browser already exited */ }
  site.close();
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* profile cleanup best-effort */ }
}

if (failures > 0) {
  process.stderr.write(`assert-doom-terminal: ${failures} failure(s)\n`);
  process.exit(1);
}
process.stdout.write('assert-doom-terminal: all checks passed\n');
