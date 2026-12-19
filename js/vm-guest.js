// js/vm-guest.js — the AI's read-only view of the one VM's /workspace.
// Pure validation/dispatch; the VM host is injected by js/vm64.js.

export const AI_GUEST_ALLOWED_OPS = new Set(['status', 'ls', 'cat']);
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
function hasControlCharacter(text) {
  for (const character of String(text)) {
    const code = character.codePointAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const MAX_PATH_LENGTH = 200;
const MAX_PATH_DEPTH = 8;

export class VmGuestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VmGuestError';
    this.code = code;
  }
}

function validatePath(raw, { allowRoot = false } = {}) {
  if (typeof raw !== 'string') return { ok: false, error: 'path must be a string' };
  if (raw === '' || raw === '.') {
    return allowRoot ? { ok: true, path: '' } : { ok: false, error: 'path required' };
  }
  if (raw.length > MAX_PATH_LENGTH) return { ok: false, error: `path too long (max ${MAX_PATH_LENGTH})` };
  if (raw.startsWith('/')) return { ok: false, error: 'absolute paths are not allowed' };
  if (raw.includes('\\')) return { ok: false, error: 'backslashes are not allowed' };
  if (hasControlCharacter(raw)) return { ok: false, error: 'control characters are not allowed' };
  const rawSegments = raw.split('/');
  if (rawSegments.length > MAX_PATH_DEPTH) return { ok: false, error: `path is too deep (max ${MAX_PATH_DEPTH} segments)` };
  const segments = [];
  for (const segment of rawSegments) {
    if (segment === '') return { ok: false, error: 'empty path segment' };
    if (segment === '.') continue;
    if (segment === '..') return { ok: false, error: 'parent traversal is not allowed' };
    if (!SEGMENT_PATTERN.test(segment)) return { ok: false, error: 'invalid path character' };
    segments.push(segment);
  }
  if (segments.length === 0) return { ok: false, error: 'path required' };
  return { ok: true, path: segments.join('/') };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export async function runReadOnlyGuestTool({ op, path = '', signal = null, host = null } = {}) {
  if (!AI_GUEST_ALLOWED_OPS.has(op)) {
    throw new VmGuestError('unsupported-op', 'AI guest tools only allow status, ls, and cat');
  }
  let target = '';
  if (op === 'status') {
    if (path) throw new VmGuestError('invalid-argument', 'status does not take a path');
  } else if (op === 'ls') {
    const result = validatePath(path || '', { allowRoot: true });
    if (!result.ok) throw new VmGuestError('invalid-path', result.error);
    target = result.path;
  } else {
    const result = validatePath(path, { allowRoot: false });
    if (!result.ok) throw new VmGuestError('invalid-path', result.error);
    target = result.path;
  }

  const runtime = host?.getRuntime?.();
  if (!runtime) return { ok: false, code: 'vm-unavailable', output: '' };
  if (runtime.state === 'stopped') return { ok: false, code: 'vm-stopped', output: '' };
  if (runtime.state === 'booting') return { ok: false, code: 'vm-booting', output: '' };
  if (runtime.state !== 'running') return { ok: false, code: 'vm-unavailable', output: '' };
  if (op === 'status') return { ok: true, output: 'ready' };

  const workspace = host?.getWorkspace?.();
  if (!workspace) return { ok: false, code: 'vm-stopped', output: '' };
  const absolute = target ? `/workspace/${target}` : '/workspace';
  const command = op === 'ls' ? `ls -la ${shellQuote(absolute)}` : `cat ${shellQuote(absolute)}`;
  try {
    const result = await workspace.exec({
      command,
      cwd: '/workspace',
      timeoutMs: 15000,
      outputLimitBytes: 16384,
      signal,
    });
    if (result.exitCode !== 0) return { ok: false, code: 'guest-error', output: result.stdout };
    return { ok: true, output: result.stdout };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return { ok: false, code: 'guest-error', output: error?.message ?? String(error) };
  }
}
