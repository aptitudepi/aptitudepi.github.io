// js/vm64.js — the one Linux VM: v86_64 Alpine x86_64.
// `vm` attaches its serial console; `fx` runs the host coding TUI against the
// same guest's /workspace. There is no second (32-bit) VM.

import { setMode, setV86InputHandler, getTerm, returnToShellFromVm, ensureTerminalImages } from './terminal.js';
import { isAbortError } from './foreground.js';
import { runReadOnlyGuestTool as runGuestTool } from './vm-guest.js';

const ENGINE_URL = 'assets/v86_64/build/libv86.js';
const IMAGE = Object.freeze({
  bios: 'assets/v86_64/bios/seabios.bin',
  vgaBios: 'assets/v86_64/bios/vgabios.bin',
  basefs: 'assets/v86_64/images/alpine-fs.json?v=doom-2',
  baseurl: 'assets/v86_64/images/alpine-rootfs-flat',
  bzImage: 'assets/v86_64/images/bzImage',
});
const BOOT_TIMEOUT_MS = 180000;
const SERIAL_LIMIT = 4 * 1024 * 1024;
export const VM_IDLE_STOP_MS = 5 * 60 * 1000;
const WORKSPACE_INFO = Object.freeze({
  version: 1,
  root: '/workspace',
  cwd: '/workspace',
  home: '/root',
  gitAvailable: false,
  ephemeral: true,
});

let Engine = null;
let enginePromise = null;
let current = null;
let state = 'stopped';
let attached = false;
let consoleTerm = null;
let generation = 0;
let bootPromise = null;
let bootController = null;
let idleTimer = null;
let idleDeadline = 0;
let idleHolds = 0;
let vmNotice = '';
let consoleFlushTimer = null;

function abortError() {
  return new DOMException('VM cancelled', 'AbortError');
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const node = document.createElement('script');
    node.src = url;
    node.onload = () => resolve();
    node.onerror = () => {
      node.remove();
      reject(new Error(`failed to load ${url}`));
    };
    document.head.appendChild(node);
  });
}

function loadEngine() {
  if (Engine) return Engine;
  if (!enginePromise) {
    enginePromise = (async () => {
      await loadScript(ENGINE_URL);
      Engine = window.V86;
      if (typeof Engine !== 'function') throw new Error('v86_64 engine did not expose V86');
      return Engine;
    })().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

function clearIdle() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  idleDeadline = 0;
}

function startIdle() {
  clearIdle();
  if (state !== 'running' || attached || idleHolds > 0) return;
  idleDeadline = Date.now() + VM_IDLE_STOP_MS;
  idleTimer = setTimeout(() => { stopVM(null, 'idle'); }, VM_IDLE_STOP_MS);
}

export function holdVmIdle() {
  idleHolds += 1;
  clearIdle();
}

export function releaseVmIdle() {
  if (idleHolds === 0) return;
  idleHolds -= 1;
  if (idleHolds === 0 && state === 'running' && !attached) startIdle();
}

function takeNotice(term) {
  if (!vmNotice || !term) return;
  term.writeln(`\x1b[38;2;200;180;100m${vmNotice}\x1b[0m`);
  vmNotice = '';
}

function flushConsole() {
  if (consoleFlushTimer !== null) {
    clearTimeout(consoleFlushTimer);
    consoleFlushTimer = null;
  }
  const vm = current;
  if (!vm?.output) return;
  const text = vm.output;
  vm.output = '';
  if (attached && consoleTerm) consoleTerm.write(text);
}

function appendSerial(vm, text) {
  vm.serial += text;
  if (vm.serial.length > SERIAL_LIMIT) vm.serial = vm.serial.slice(-SERIAL_LIMIT / 2);
  if (!attached || !consoleTerm) return;
  vm.output = (vm.output ?? '') + text;
  if (vm.output.length >= 65536) flushConsole();
  else if (consoleFlushTimer === null) consoleFlushTimer = setTimeout(flushConsole, 16);
}

function waitForBoot(vm, signal) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let loginSent = false;
    const poll = () => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      if (/(^|\n)(?:localhost:[^\n]*# ?|~ #|# )/.test(vm.serial)) {
        resolve();
        return;
      }
      if (!loginSent && /localhost login:/.test(vm.serial)) {
        loginSent = true;
        vm.send('root\n');
      }
      if (Date.now() > deadline) {
        reject(new Error('guest boot timed out'));
        return;
      }
      setTimeout(poll, 250);
    };
    poll();
  });
}

function execInState(vm, args) {
  const command = String(args?.command ?? '');
  const cwd = typeof args?.cwd === 'string' && args.cwd.startsWith('/') ? args.cwd : WORKSPACE_INFO.cwd;
  const timeoutMs = Math.max(1, Number(args?.timeoutMs) || 30000);
  const outputLimitBytes = Number(args?.outputLimitBytes) || 65536;
  const signal = args?.signal;
  if (signal?.aborted) return Promise.reject(abortError());
  const marker = `FXW${++vm.execSeq}`;
  const start = vm.serial.length;
  vm.send(`cd ${cwd} 2>/dev/null || cd /; printf '\\n${marker}\\n'; ( ${command} ); printf '\\n${marker}E:%d\\n' $?\n`);
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (signal?.aborted) {
        vm.send('\x03');
        reject(abortError());
        return;
      }
      const text = vm.serial.slice(start).replace(/\r\n/g, '\n').replace(/\r/g, '');
      const end = new RegExp(`\\n${marker}E:(-?\\d+)\\n`).exec(text);
      if (end) {
        const begin = text.slice(0, end.index).lastIndexOf(`\n${marker}\n`);
        if (begin >= 0) {
          let stdout = text.slice(begin + marker.length + 2, end.index);
          if (stdout.endsWith('\n')) stdout = stdout.slice(0, -1);
          if (outputLimitBytes > 0 && stdout.length > outputLimitBytes) stdout = stdout.slice(0, outputLimitBytes);
          resolve({ exitCode: Number(end[1]), stdout, stderr: '' });
          return;
        }
      }
      if (Date.now() > deadline) {
        vm.send('\x03');
        reject(new Error(`workspace command timed out after ${timeoutMs} ms`));
        return;
      }
      setTimeout(poll, 40);
    };
    poll();
  });
}

function createWorkspace(vm) {
  let chain = Promise.resolve();
  vm.execSeq = 0;
  return {
    info: { ...WORKSPACE_INFO },
    permission: 'allow-sandboxed',
    exec(args) {
      const run = () => execInState(vm, args);
      const next = chain.then(run, run);
      chain = next.then(() => undefined, () => undefined);
      return next;
    },
    async readFile({ path, signal } = {}) {
      if (signal?.aborted) throw abortError();
      try {
        const data = await vm.readFile(path);
        return data == null ? null : (data instanceof Uint8Array ? data : new Uint8Array(data));
      } catch {
        return null;
      }
    },
  };
}

function boot(callerSignal) {
  if (state === 'running') return current;
  if (state === 'booting' && bootPromise) return bootPromise;
  const gen = ++generation;
  state = 'booting';
  vmNotice = '';
  const controller = new AbortController();
  bootController = controller;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  bootPromise = (async () => {
    const EngineCtor = await loadEngine();
    controller.signal.throwIfAborted();
    const instance = new EngineCtor({
      wasm_path: 'assets/v86_64/build/v86.wasm',
      memory_size: 512 * 1024 * 1024,
      vga_memory_size: 8 * 1024 * 1024,
      bios: { url: IMAGE.bios },
      vga_bios: { url: IMAGE.vgaBios },
      filesystem: { basefs: IMAGE.basefs, baseurl: IMAGE.baseurl },
      autostart: true,
      bzimage: { url: IMAGE.bzImage },
      net_device: { type: 'virtio', relay_url: 'fetch', cors_proxy: 'https://0.supernovadkb.workers.dev/?url=' },
      cmdline: 'rw root=host9p rootfstype=9p rootflags=trans=virtio,cache=loose tsc=reliable console=ttyS0 init=/sbin/init',
      disable_keyboard: true,
      disable_speaker: true,
      virtio_console: true,
    });
    const vm = {
      instance,
      serial: '',
      send: (text) => instance.serial0_send(text),
      readFile: (path) => instance.read_file(path),
      workspace: null,
      engine: 'v86_64',
      execSeq: 0,
    };
    current = vm;
    instance.add_listener('serial0-output-byte', (byte) => {
      if (vm !== current) return;
      appendSerial(vm, String.fromCharCode(byte));
    });
    const frameDecoder = new TextDecoder();
    instance.add_listener('virtio-console1-output-bytes', (bytes) => {
      if (vm !== current || !attached || !consoleTerm) return;
      consoleTerm.write(frameDecoder.decode(bytes));
    });
    try {
      await waitForBoot(vm, controller.signal);
      if (gen !== generation) throw abortError();
      vm.workspace = createWorkspace(vm);
      await vm.workspace.exec({ command: '/bin/mkdir -p /workspace', cwd: '/', timeoutMs: 10000, outputLimitBytes: 4096, signal: controller.signal });
      if (gen !== generation) throw abortError();
      state = 'running';
      if (!attached) startIdle();
      return vm;
    } catch (error) {
      try { await instance.stop(); } catch { /* noop */ }
      if (vm === current) {
        current = null;
        if (gen === generation) state = 'stopped';
      }
      throw error;
    }
  })().finally(() => {
    if (bootController === controller) bootController = null;
    bootPromise = null;
  });
  return bootPromise;
}

function sendInput(data) {
  if (!current || (state !== 'running' && state !== 'booting')) return;
  current.send(data);
}

export async function attachVM(term, runSignal, options = {}) {
  const activeTerm = term ?? getTerm();
  try {
    await ensureTerminalImages();
  } catch (error) {
    console.warn(`guest image support unavailable: ${error?.message ?? error}`);
  }
  const launchCommand = typeof options?.command === 'string' ? options.command.trim() : '';
  if (state === 'running' && attached) {
    activeTerm?.writeln('\x1b[38;2;200;180;100mVM is already attached.\x1b[0m');
    return false;
  }
  if (state === 'running') {
    consoleTerm = activeTerm;
    attached = true;
    clearIdle();
    setV86InputHandler(sendInput);
    setMode('v86', 'running-attached');
    activeTerm?.write('\r\n');
    takeNotice(activeTerm);
    getTerm()?.focus?.();
    current.send(launchCommand ? `\n${launchCommand}\n` : '\n');
    return false;
  }
  // Boot without streaming the full kernel log to xterm (it is long enough
  // to starve the emulator); show a timer, then attach at the guest prompt.
  consoleTerm = activeTerm;
  attached = false;
  clearIdle();
  setV86InputHandler(null);
  setMode('v86', 'booting');
  if (state === 'stopped') {
    activeTerm?.writeln('\x1b[38;2;100;140;200mRun Linux in your browser — booting the shared v86_64 workspace (~10s)...\x1b[0m');
    activeTerm?.writeln('\x1b[38;2;80;80;90m(Ctrl+] or Detach Linux returns to the shell; Ctrl+C cancels the boot)\x1b[0m');
  }
  const started = Date.now();
  const ticker = activeTerm ? setInterval(() => {
    activeTerm.write(`\r\x1b[2K\x1b[38;2;80;80;90m  booting ${Math.round((Date.now() - started) / 1000)}s...\x1b[0m`);
  }, 5000) : null;
  try {
    await boot(runSignal);
  } catch (error) {
    if (ticker) clearInterval(ticker);
    activeTerm?.write('\r\x1b[2K');
    attached = false;
    consoleTerm = null;
    setV86InputHandler(null);
    setMode('local');
    if (runSignal?.aborted || isAbortError(error)) {
      activeTerm?.writeln('\x1b[38;2;100;200;100mVM boot cancelled.\x1b[0m');
      return true;
    }
    activeTerm?.writeln(`\x1b[38;2;220;80;80mError: ${error.message}\x1b[0m`);
    activeTerm?.writeln('\x1b[38;2;140;140;155mNext: retry `vm`, or reload the page and try again\x1b[0m');
    return true;
  }
  if (ticker) clearInterval(ticker);
  activeTerm?.write('\r\x1b[2K');
  attached = true;
  consoleTerm = activeTerm;
  clearIdle();
  setV86InputHandler(sendInput);
  setMode('v86', 'running-attached');
  activeTerm?.write('\r\n');
  takeNotice(activeTerm);
  getTerm()?.focus?.();
  current.send(launchCommand ? `\n${launchCommand}\n` : '\n');
  return false;
}
export function detachVM() {
  const term = getTerm();
  flushConsole();
  if (state === 'stopped') {
    term?.writeln('\x1b[38;2;140;140;155mVM is not running.\x1b[0m');
    return true;
  }
  attached = false;
  consoleTerm = null;
  setV86InputHandler(null);
  startIdle();
  if (term) {
    term.write('\r\n');
    term.writeln('\x1b[38;2;100;200;100mVM detached — running in background; `vm` reattaches.\x1b[0m');
    term.writeln('\x1b[38;2;80;80;90m(Output discarded; auto-stop 5m idle; memory-only.)\x1b[0m');
    returnToShellFromVm('running-detached');
  }
  return true;
}

export function bootDetachedVM(term) {
  if (state === 'booting') {
    term?.writeln('\x1b[38;2;200;180;100mVM is already booting.\x1b[0m');
    return true;
  }
  if (state === 'running') {
    term?.writeln('\x1b[38;2;200;180;100mVM is already running.\x1b[0m');
    return true;
  }
  term?.writeln('\x1b[38;2;100;140;200mBooting Linux detached — `vm` attaches when ready; `vm stop` cancels.\x1b[0m');
  boot(null).catch((error) => {
    if (!isAbortError(error)) term?.writeln(`\x1b[38;2;220;80;80mVM boot failed: ${error.message}\x1b[0m`);
  });
  return true;
}

export async function stopVM(term = null, source = 'api') {
  const activeTerm = term ?? getTerm();
  const wasAttached = attached;
  const wasBooting = state === 'booting';
  if (state === 'stopped') {
    if (source === 'shell' && activeTerm) activeTerm.writeln('\x1b[38;2;140;140;155mVM is not running.\x1b[0m');
    return true;
  }
  state = 'stopped';
  attached = false;
  consoleTerm = null;
  if (consoleFlushTimer !== null) { clearTimeout(consoleFlushTimer); consoleFlushTimer = null; }
  if (current) current.output = '';
  generation += 1;
  clearIdle();
  if (bootController) {
    bootController.abort();
    bootController = null;
  }
  const vm = current;
  current = null;
  setV86InputHandler(null);
  setMode('local');
  if (vm?.instance) {
    try { await vm.instance.stop(); } catch { /* noop */ }
  }
  if (source === 'idle') {
    vmNotice = 'VM stopped after 5 minutes detached — guest state was in memory only and is gone.';
    return true;
  }
  const stopLine = wasBooting ? 'VM boot cancelled.' : 'VM stopped. Guest state was in memory only and is gone.';
  if (wasAttached && activeTerm) {
    activeTerm.write('\r\n');
    activeTerm.writeln(`\x1b[38;2;100;200;100m${stopLine}\x1b[0m`);
    returnToShellFromVm('stopped');
  } else if (source === 'shell' && activeTerm) {
    activeTerm.writeln(`\x1b[38;2;100;200;100m${stopLine}\x1b[0m`);
  } else {
    vmNotice = stopLine;
  }
  return true;
}

export function vmStatus(term = null) {
  const status = {
    state,
    attached,
    engine: 'v86_64',
    idleRemainingMs: idleTimer !== null ? Math.max(0, idleDeadline - Date.now()) : 0,
    notice: vmNotice,
  };
  if (!term) return status;
  if (state === 'stopped') {
    term.writeln('\x1b[38;2;100;200;100mVM: stopped (memory-only state is gone). `vm` boots and attaches.\x1b[0m');
  } else if (state === 'booting') {
    term.writeln('\x1b[38;2;200;180;100mVM: booting (64-bit workspace).\x1b[0m');
  } else if (attached) {
    term.writeln('\x1b[38;2;100;200;100mVM: running (attached, v86_64). State is memory-only: `vm stop` or reload loses it.\x1b[0m');
  } else {
    const idleMinutes = Math.max(0, Math.ceil(status.idleRemainingMs / 60000));
    term.writeln(`\x1b[38;2;100;200;100mVM: running (detached, v86_64) — auto-stops in ${idleMinutes}m idle; \`vm\` attaches, \`vm stop\` stops; memory-only.\x1b[0m`);
  }
  takeNotice(term);
  return status;
}

export function getVmSerialTail() {
  return current?.serial?.slice(-4000) ?? '';
}

export function getVmRuntime() {
  return { state, attached, engine: 'v86_64' };
}

export function getVmWorkspace() {
  return state === 'running' ? (current?.workspace ?? null) : null;
}

export async function ensureVmWorkspace(term, signal) {
  if (state === 'running') return current.workspace;
  if (state === 'booting' && bootPromise) {
    await bootPromise;
    return current?.workspace ?? null;
  }
  await boot(signal);
  return current?.workspace ?? null;
}

export function runReadOnlyGuestTool(request = {}) {
  return runGuestTool({
    ...request,
    host: {
      getRuntime: () => getVmRuntime(),
      getWorkspace: () => getVmWorkspace(),
    },
  });
}

window.attachVM = attachVM;
window.bootVM = attachVM;
window.bootDetachedVM = bootDetachedVM;
window.detachVM = detachVM;
window.stopVM = stopVM;
window.vmStatus = vmStatus;
