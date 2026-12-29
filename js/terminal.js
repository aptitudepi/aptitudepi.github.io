import { executeCommand, bootSequence, writePrompt, repaintPromptLine, setHostRefreshRequester, vfs, CMD_HISTORY, stripAnsi } from './shell.js';
import { COMMAND_COMPLETION_NAMES, stopLiveUptime } from './commands.js';
import { isForegroundBusy, requestForegroundCancel } from './foreground.js';

let term = null;
let fitAddon = null;
let mode = 'local';
let inputBuffer = '';
let bootDone = false;
let v86InputHandler = null;
let fxAbortHandler = null;
let terminalImagesPromise = null;
let terminalImagesAddon = null;

// WAVE 7 inline suggestions, ghost-only: fish-style ghost text is a pure DOM
// overlay so the deterministic xterm golden snapshots stay byte-exact.
// Sources are the command registry, VFS paths and history. Tab (or the
// Right-arrow / Ctrl+F keys) accepts the ghost, Esc dismisses it (and exits
// history search), typing refreshes it. There is deliberately no dropdown
// listbox: Ctrl+R cycles history matches through the same ghost instead of
// rendering a list.
let suggestionMode = 'complete';
let historyMatchIndex = -1;
let ghostNode = null;
let ghostRemainder = '';
let ghostKind = 'token';
let ghostFullLine = '';
let lastCompleteBase = '';
let cachedCellSize = null;

function collectTabCandidates(partial, isPath) {
  const candidates = [];
  const parts = partial.split(/\s+/);
  const completeBase = !isPath && parts.length > 1 ? parts[parts.length - 1] : partial;
  if (isPath) {
    for (const key of vfs.keys()) {
      const base = partial.startsWith('/') ? key : key.replace(/^\/home\/db\//, './');
      if (base.startsWith(partial)) candidates.push(base);
    }
    return { candidates, completeBase };
  }
  const lastWord = parts[parts.length - 1];
  if (parts.length > 1) {
    for (const key of vfs.keys()) {
      const base = key.replace(/^\/home\/db\//, '');
      if (base.startsWith(lastWord)) candidates.push(base);
    }
    if (!candidates.length) {
      for (const candidate of COMMAND_COMPLETION_NAMES) {
        if (candidate.startsWith(lastWord)) candidates.push(candidate);
      }
    }
  } else {
    for (const candidate of COMMAND_COMPLETION_NAMES) {
      if (candidate.startsWith(partial)) candidates.push(candidate);
    }
    if (!candidates.length) {
      for (const key of vfs.keys()) {
        const base = key.replace(/^\/home\/db\//, '');
        const display = base.endsWith('.txt') || base.endsWith('.md') || base.endsWith('.pdf') ? base : `${base}/`;
        if (display.startsWith(partial)) candidates.push(display);
      }
    }
  }
  return { candidates, completeBase };
}

function applySingleCompletion(activeTerm, completion, completeBase) {
  const rest = completion.slice(completeBase.length);
  const addTrailing = !completion.endsWith('/') && !completion.endsWith('.txt') && !completion.endsWith('.md');
  const suffix = addTrailing ? ' ' : '';
  for (const completionChar of `${rest}${suffix}`) { inputBuffer = `${inputBuffer}${completionChar}`; activeTerm.write(completionChar); }
}

// Recent-first full-line history entries that extend the current buffer.
function collectHistoryCandidates(partialLine) {
  const historyMatches = [];
  const seenHistoryLines = new Set();
  for (let historyCursor = CMD_HISTORY.length - 1; historyCursor >= 0; historyCursor--) {
    const historyEntry = stripAnsi(String(CMD_HISTORY[historyCursor] ?? ''));
    if (historyEntry.length === 0 || seenHistoryLines.has(historyEntry)) continue;
    seenHistoryLines.add(historyEntry);
    const matchesQuery = partialLine === null || (historyEntry.toLowerCase().startsWith(partialLine) && historyEntry !== inputBuffer);
    if (matchesQuery) {
      historyMatches.push({ label: historyEntry, kind: 'history' });
    }
    if (historyMatches.length >= 8) break;
  }
  return historyMatches;
}

// Merged candidate list: history full lines first, then the registry/VFS
// token completions from the Tab engine. In history-search mode only the
// history source is shown.
function collectAllCandidates() {
  const partialLine = inputBuffer.trim().toLowerCase();
  if (!partialLine) {
    if (suggestionMode === 'history') return collectHistoryCandidates(null);
    return [];
  }
  const mergedCandidates = [...collectHistoryCandidates(partialLine)];
  if (suggestionMode === 'history') return mergedCandidates;
  const pathFlag = partialLine.startsWith('./') || partialLine.startsWith('/') || partialLine.startsWith('~');
  const tabResult = collectTabCandidates(partialLine, pathFlag);
  lastCompleteBase = tabResult.completeBase;
  const seenLabels = new Set(mergedCandidates.map((candidate) => candidate.label));
  for (const tokenCandidate of tabResult.candidates) {
    if (!seenLabels.has(tokenCandidate)) {
      seenLabels.add(tokenCandidate);
      mergedCandidates.push({ label: tokenCandidate, kind: 'token' });
    }
  }
  return mergedCandidates.slice(0, 12);
}

function hideSuggestions() {
  suggestionMode = 'complete';
  historyMatchIndex = -1;
  ghostRemainder = '';
  ghostFullLine = '';
  renderGhostText();
}

function closeSuggestions() {
  const hadGhost = ghostRemainder.length > 0 || suggestionMode === 'history';
  hideSuggestions();
  return hadGhost;
}

function measureCellSize() {
  if (cachedCellSize) return cachedCellSize;
  const probeNode = document.createElement('div');
  probeNode.textContent = 'M';
  probeNode.style.cssText = 'position:absolute;visibility:hidden;font:13px "JetBrains Mono", monospace;line-height:1.5;';
  document.body.appendChild(probeNode);
  cachedCellSize = { width: probeNode.offsetWidth || 8, height: probeNode.offsetHeight || 20 };
  probeNode.remove();
  return cachedCellSize;
}

function ensureGhostNode() {
  if (ghostNode) return ghostNode;
  const hostNode = document.getElementById('terminal-container');
  if (!hostNode) return null;
  ghostNode = document.createElement('span');
  ghostNode.id = 'terminal-ghost';
  ghostNode.setAttribute('aria-hidden', 'true');
  hostNode.appendChild(ghostNode);
  return ghostNode;
}

function renderGhostText() {
  const ghostElement = ensureGhostNode();
  if (!ghostElement) return;
  if (!ghostRemainder || mode !== 'local' || bootDone === false) {
    ghostElement.textContent = '';
    ghostElement.style.display = 'none';
    return;
  }
  const cellSize = measureCellSize();
  const activeBuffer = term.buffer.active;
  ghostElement.textContent = ghostRemainder;
  ghostElement.style.display = 'block';
  ghostElement.style.left = `${8 + activeBuffer.cursorX * cellSize.width}px`;
  ghostElement.style.top = `${8 + activeBuffer.cursorY * cellSize.height}px`;
}

function showCandidateAsGhost(topCandidate) {
  if (topCandidate.kind === 'history') {
    ghostKind = 'history';
    ghostFullLine = topCandidate.label;
    ghostRemainder = topCandidate.label.slice(inputBuffer.length);
  } else {
    ghostKind = 'token';
    ghostFullLine = '';
    ghostRemainder = topCandidate.label.slice(lastCompleteBase.length);
  }
}

function refreshSuggestions() {
  if (!term || bootDone === false || mode !== 'local' || isForegroundBusy()) {
    hideSuggestions();
    return;
  }
  historyMatchIndex = -1;
  const candidates = collectAllCandidates();
  if (candidates.length > 0) {
    showCandidateAsGhost(candidates[0]);
  } else {
    ghostRemainder = '';
    ghostFullLine = '';
  }
  renderGhostText();
}

function acceptGhostText() {
  if (!ghostRemainder || mode !== 'local' || bootDone === false || isForegroundBusy()) return false;
  if (ghostKind === 'history' && ghostFullLine) {
    inputBuffer = ghostFullLine;
    redrawInputLine();
  } else {
    for (const ghostChar of ghostRemainder) {
      inputBuffer = `${inputBuffer}${ghostChar}`;
      term.write(ghostChar);
    }
  }
  ghostRemainder = '';
  ghostFullLine = '';
  renderGhostText();
  refreshSuggestions();
  return true;
}

function acceptCandidate(candidate) {
  if (candidate.kind === 'history') {
    inputBuffer = candidate.label;
    redrawInputLine();
    return;
  }
  applySingleCompletion(term, candidate.label, lastCompleteBase);
}

function redrawInputLine() {
  term.write('\r\x1b[K');
  repaintPromptLine(term);
  term.write(inputBuffer);
}

// Option B gated redraw (instant host swap): repaint the live prompt line
// the moment the async city identity resolves, preserving in-progress
// input. Synchronous with fail-closed gates — returns true when the line
// was repainted, false when deferred (a later prompt reads the new host
// anyway). Never focuses, scrolls or refits; the ghost is re-anchored so
// the overlay tracks the fresh prompt end. Blocked-network runs never call
// this, so fallback goldens stay byte-identical.
function isCommandPaletteOpen() {
  try {
    if (typeof document === 'undefined') return false;
    const paletteDialog = document.getElementById('command-palette');
    return Boolean(paletteDialog?.open);
  } catch (dialogError) {
    console.warn(`palette dialog check skipped: ${dialogError.message}`);
    return true;
  }
}

function requestTerminalHostRefresh() {
  if (term === null || bootDone === false || mode !== 'local' || isForegroundBusy()) return false;
  if (suggestionMode === 'history') return false;
  if (isCommandPaletteOpen()) return false;
  const savedInput = inputBuffer;
  try {
    term.write('\r\x1b[K');
    repaintPromptLine(term);
    term.write(savedInput);
    refreshSuggestions();
  } catch (refreshError) {
    console.warn(`host prompt refresh skipped: ${refreshError.message}`);
    return false;
  }
  return true;
}

setHostRefreshRequester(requestTerminalHostRefresh);

function submitBufferLine() {
  term.write('\r\n');
  const commandLine = inputBuffer;
  if (commandLine.trim()) {
    CMD_HISTORY.push(commandLine);
    CMD_HISTORY.idx = -1;
  }
  inputBuffer = '';
  hideSuggestions();
  if (bootDone) executeCommand(commandLine, term);
}

// Ctrl+K palette injection: type a full command line onto the live prompt
// and submit it, so the transcript shows the prompt line (❯ weather) before
// the output — exactly as if typed. Same guards as typed input (boot done,
// shell-local mode), history records the line, and the foreground runner
// still owns busy refusal, so a palette submit while busy echoes first and
// then prints the blocked line, matching typing-while-busy exactly.
function injectAndSubmitLine(commandLine) {
  if (!term || bootDone === false || mode !== 'local') return false;
  const cleanLine = String(commandLine ?? '');
  if (cleanLine.trim().length === 0) return false;
  hideSuggestions();
  term.write('\r\x1b[K');
  repaintPromptLine(term);
  inputBuffer = cleanLine;
  term.write(cleanLine);
  submitBufferLine();
  return true;
}

// Strip leading shell prompts ($, ❯, user@host) from pasted text so a
// docs-site copy-paste runs instead of failing with "command not found".
function cleanPastedLine(rawLine) {
  const trimmedLine = String(rawLine).replace(/^\s+/, '').replace(/\s+$/, '');
  const promptPatterns = [
    /^db@\S+.*❯\s*/u,
    /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:[^#$]*[#$]\s*/,
    /^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+\s+[#$]\s*/,
    /^\$[ \t]+/,
    /^[❯>#][ \t]+/u,
  ];
  for (const promptPattern of promptPatterns) {
    if (promptPattern.test(trimmedLine)) return trimmedLine.replace(promptPattern, '');
  }
  return trimmedLine;
}

function looksLikePaste(chunk) {
  return chunk.includes('\n') || chunk.length > 12;
}

function handlePaste(pastedText) {
  const endsWithNewline = /(\r\n|\r|\n)$/.test(pastedText);
  const rawLines = String(pastedText).split(/\r\n|\r|\n/);
  const cleanedLines = rawLines.map(cleanPastedLine).filter((cleanedLine) => cleanedLine.length > 0);
  cleanedLines.forEach((cleanedLine, lineIndex) => {
    const isLastLine = lineIndex === cleanedLines.length - 1;
    if (isLastLine && !endsWithNewline) {
      inputBuffer = `${inputBuffer}${cleanedLine}`;
      term.write(cleanedLine);
      return;
    }
    inputBuffer = `${inputBuffer}${cleanedLine}`;
    term.write(cleanedLine);
    submitBufferLine();
  });
}

function openHistorySearch() {
  if (!bootDone || isForegroundBusy() || mode !== 'local') return;
  suggestionMode = 'history';
  historyMatchIndex = -1;
  refreshSuggestions();
}

function handleTabCompletion(activeTerm) {
  if (!bootDone || isForegroundBusy() || mode !== 'local') return;
  // IDE-style: Tab accepts the visible ghost first; with no ghost it
  // completes the single best match (or the shared token prefix) and the
  // ghost confirms what changed. There is no list to pick from.
  if (ghostRemainder) {
    acceptGhostText();
    return;
  }
  if (!inputBuffer.trim()) return;
  const candidates = collectAllCandidates();
  if (candidates.length === 0) {
    activeTerm.write('\x07');
    return;
  }
  if (candidates.length === 1) {
    acceptCandidate(candidates[0]);
    refreshSuggestions();
    return;
  }
  const tokenLabels = candidates.filter((candidate) => candidate.kind === 'token').map((candidate) => candidate.label);
  if (tokenLabels.length > 1) {
    let sharedLength = tokenLabels[0].length;
    for (const tokenLabel of tokenLabels.slice(1)) {
      let cursor = 0;
      while (cursor < sharedLength && cursor < tokenLabel.length && tokenLabel[cursor] === tokenLabels[0][cursor]) cursor++;
      sharedLength = cursor;
    }
    if (sharedLength > lastCompleteBase.length) {
      const sharedPrefix = tokenLabels[0].slice(0, sharedLength);
      const missingPrefix = sharedPrefix.slice(lastCompleteBase.length);
      for (const prefixChar of missingPrefix) {
        inputBuffer = `${inputBuffer}${prefixChar}`;
        activeTerm.write(prefixChar);
      }
    }
  }
  refreshSuggestions();
}

// Ctrl+R history search cycles matches through the ghost: Up/Down step
// through history candidates, Tab (or →) accepts into the buffer, Esc
// exits back to plain completion. No listbox is ever rendered.
function cycleHistoryMatch(step) {
  const candidates = collectAllCandidates();
  if (candidates.length === 0) return;
  historyMatchIndex = historyMatchIndex < 0
    ? 0
    : (historyMatchIndex + step + candidates.length) % candidates.length;
  showCandidateAsGhost(candidates[historyMatchIndex]);
  renderGhostText();
}

// Ctrl+] detaches the guest to the background. Guest keys (including exit
// and Ctrl+Z) are never intercepted: they reach Linux unchanged, where
// `exit` only restarts the inittab shell.
function handleV86Input(data) {
  if (mode !== 'v86') return false;
  if (data === '\x1d') {
    if (typeof window.detachVM === 'function') window.detachVM();
    return true;
  }
  if (v86InputHandler) v86InputHandler(data);
  return true;
}

function renderRecalledBufferLine() {
  term.write('\r\x1b[K');
  repaintPromptLine(term);
  term.write(inputBuffer);
  refreshSuggestions();
}

function recallOlderHistoryEntry() {
  if (CMD_HISTORY.idx < CMD_HISTORY.length - 1) {
    CMD_HISTORY.idx++;
    inputBuffer = CMD_HISTORY[CMD_HISTORY.length - 1 - CMD_HISTORY.idx];
    renderRecalledBufferLine();
  }
}

function recallNewerHistoryEntry() {
  if (CMD_HISTORY.idx >= 0) {
    CMD_HISTORY.idx--;
    if (CMD_HISTORY.idx >= 0) {
      inputBuffer = CMD_HISTORY[CMD_HISTORY.length - 1 - CMD_HISTORY.idx];
    } else {
      inputBuffer = '';
    }
    renderRecalledBufferLine();
  }
}

function handleEditingKey(data) {
  if (data === '\x12') { openHistorySearch(); return true; }
  if (data === '\x06') return acceptGhostText();
  if (data === '\x1b') {
    return closeSuggestions();
  }
  if (data === '\x1b[C') {
    acceptGhostText();
    return true;
  }
  if (data === '\x1b[D') return true;
  if (data === '\t') { handleTabCompletion(term); return true; }
  return false;
}

function handleHistoryRecallKey(data) {
  if (data !== '\x1b[A' && data !== '\x1b[B') return false;
  if (!bootDone || isForegroundBusy()) return true;
  if (suggestionMode === 'history') {
    cycleHistoryMatch(data === '\x1b[A' ? -1 : 1);
    return true;
  }
  if (data === '\x1b[A') recallOlderHistoryEntry();
  else recallNewerHistoryEntry();
  return true;
}

function handlePasteKey(data) {
  if (looksLikePaste(data) === false) return false;
  if (!bootDone || isForegroundBusy()) return true;
  handlePaste(data);
  refreshSuggestions();
  return true;
}

function typePrintableChars(data) {
  for (const char of data) {
    if (char === '\r') {
      submitBufferLine();
    } else if (char === '\x7f') {
      if (inputBuffer.length > 0) {
        inputBuffer = inputBuffer.slice(0, -1);
        term.write('\b \b');
      }
    } else if (char === '\x03') {
      if (isForegroundBusy()) {
        inputBuffer = '';
        hideSuggestions();
        requestForegroundCancel();
      } else {
        inputBuffer = '';
        hideSuggestions();
        term.write('^C\r\n');
        writePrompt(term);
      }
    } else if (char >= ' ') {
      inputBuffer = `${inputBuffer}${char}`;
      term.write(char);
    }
  }
}

function handleInput(data) {
  // First keystroke freezes the live-uptime ticker (stale rows).
  stopLiveUptime();
  if (mode === 'fx') {
    if (data === '\x1d' && fxAbortHandler) fxAbortHandler();
    return;
  }
  if (handleV86Input(data)) return;
  if (handleEditingKey(data)) return;
  if (handleHistoryRecallKey(data)) return;
  if (handlePasteKey(data)) return;
  typePrintableChars(data);
  refreshSuggestions();
}

function createTerminal(container) {
  placeModePillByCrumb();
  setMode(mode);
  term = new window.Terminal({
    cursorBlink: true,
    cursorStyle: 'block',
    screenReaderMode: true,
    // OSC-8 hyperlink clicks (projects/cv/gh output wraps repository URLs
    // in OSC-8 sequences): open in a new tab,noopener. Plain-text fallbacks
    // keep working where OSC-8 is unsupported.
    linkHandler: {
      activate(event, uri) {
        try {
          if (typeof uri === 'string' && /^https?:\/\//.test(uri)) {
            window.open(uri, '_blank', 'noopener');
          }
        } catch (linkError) {
          console.warn(`link open skipped: ${linkError.message}`);
        }
      },
    },
    // registerDecoration (js/orb.js anchors the AI thought orb to a buffer
    // line with it) is behind xterm's proposed-API flag
    allowProposedApi: true,
    // kitty keyboard flags (terminal-doom key-release).
    vtExtensions: { kittyKeyboard: true },
    fontSize: 13,
    fontFamily: "'JetBrains Mono', 'SF Mono', 'Menlo', monospace",
    theme: {
      background: 'rgba(0,0,0,0)',
      foreground: '#d4d4d8',
      cursor: '#d4d4d8',
      selectionBackground: 'rgba(120, 120, 220, 0.3)',
      black: '#000000', red: '#dc5050', green: '#50c878', yellow: '#c8b050',
      blue: '#5078c8', magenta: '#c850a0', cyan: '#50b8c8', white: '#d4d4d8',
      brightBlack: '#505050', brightRed: '#f07070', brightGreen: '#70e090',
      brightYellow: '#e0d070', brightBlue: '#7090f0', brightMagenta: '#e070d0',
      brightCyan: '#70d0e0', brightWhite: '#f0f0f8',
    },
  });

  term.open(container);

  // force xterm internal elements transparent for acrylic effect
  const xtermEl = container.querySelector('.xterm');
  if (xtermEl) {
    const vp = xtermEl.querySelector('.xterm-viewport');
    const sc = xtermEl.querySelector('.xterm-screen');
    if (vp) { vp.style.background = 'transparent'; vp.style.backgroundColor = 'transparent'; }
    if (sc) { sc.style.background = 'transparent'; sc.style.backgroundColor = 'transparent'; }
    xtermEl.querySelectorAll('canvas').forEach(c => {
      c.style.background = 'transparent';
      c.style.backgroundColor = 'transparent';
    });
  }

  const FA = window.FitAddon?.FitAddon || window.FitAddon;
  if (typeof FA === 'function') {
    fitAddon = new FA();
    term.loadAddon(fitAddon);
    try { fitAddon.fit(); } catch (_) {}
  }

  // Match xterm rows to the thermal sibling height (minus toolbar /
  // guided chrome + xterm padding) so both columns stay equal with no
  // outer scroll; the xterm viewport keeps internal scroll.
  function syncRowsToThermal() {
    if (!term || !fitAddon) return;
    try { fitAddon.fit(); } catch (_) {
      // best-effort: fit can fail before the terminal is laid out
    }
    // Stacked layout piles columns vertically — no sync.
    if (window.innerWidth <= 900) return;
    const thermal = document.querySelector('.thermal-column');
    if (!thermal) return;
    const toolbar = document.getElementById('terminal-toolbar');
    const guided = document.getElementById('guided-panel');
    const chrome = (toolbar?.offsetHeight || 0) + ((guided && !guided.hidden) ? guided.offsetHeight : 0);
    const target = thermal.getBoundingClientRect().height - chrome - 16; // .xterm 8px top+bottom padding
    if (target <= 0) return;
    const cellH = (container.clientHeight / Math.max(1, term.rows)) || measureCellSize().height || 20;
    const rows = Math.max(5, Math.floor(target / cellH));
    if (rows !== term.rows) {
      try { term.resize(term.cols, rows); } catch (_) {
        // best-effort: resize can fail while the terminal is mid-layout
      }
    }
  }

  // Refit once webfonts arrive: measuring with the fallback font
  // under-reports cell width and permanently narrows the terminal.
  if (document.fonts?.ready) {
    document.fonts.ready.then(() => { syncRowsToThermal(); });
  }

  const ro = new ResizeObserver(() => {
    cachedCellSize = null;
    // Refit stales row addressing: freeze the ticker.
    stopLiveUptime();
    syncRowsToThermal();
  });
  ro.observe(container);
  const terminalColumn = container.closest('.terminal-column');
  if (terminalColumn && terminalColumn !== container) ro.observe(terminalColumn);

  // Toolbar / guided-panel size changes (toggle, wrap, panel fill) alter
  // the chrome subtracted above — re-sync on their mutations.
  try {
    const chromeNodes = [document.getElementById('terminal-toolbar'), document.getElementById('guided-panel')].filter(Boolean);
    if (chromeNodes.length) {
      const mo = new MutationObserver(() => syncRowsToThermal());
      for (const node of chromeNodes) mo.observe(node, { childList: true, subtree: true, characterData: true, attributes: true });
    }
  } catch (_) {
    // best-effort: toolbar or guided panel may be absent
  }
  syncRowsToThermal();

  // Ghost text is cursor-anchored: hide it while the buffer scrolls under
  // it so a stale overlay never floats over old output.
  container.addEventListener('scroll', () => {
    if (ghostNode) ghostNode.style.display = 'none';
  }, true);

  // Touch-scroll fallback for the terminal buffer: xterm 6.0.0 broke native
  // touch scrolling upstream, and its canvas absorbs touches before any
  // viewport handler sees them — so translate single-finger drags here.
  // Multi-touch bails (native pinch preserved); sub-8px taps pass through
  // untouched so focus/click still work. Remove if upgrading past the fix.
  {
    let touchY = null;
    const rowH = () => (container.clientHeight || 1) / Math.max(1, term.rows);
    container.addEventListener('touchstart', e => {
      touchY = e.touches.length === 1 ? e.touches[0].clientY : null;
    }, { passive: true });
    container.addEventListener('touchmove', e => {
      if (touchY === null || e.touches.length !== 1) { touchY = null; return; }
      const deltaY = touchY - e.touches[0].clientY;
      if (Math.abs(deltaY) >= rowH()) {
        term.scrollLines(-Math.round(deltaY / rowH()));
        touchY = e.touches[0].clientY;
      }
    }, { passive: true });
    container.addEventListener('touchend', () => { touchY = null; });
    container.addEventListener('touchcancel', () => { touchY = null; });
  }

  term.onData(handleInput);

  return term;
}

// The mode pill reads shell|linux by the dvxb.io/terminal crumb (not by
// the resume/man/cv links). Markup order is another surface's ownership,
// so the pill is reparented here at runtime instead of moved in HTML.
function placeModePillByCrumb() {
  if (typeof document === 'undefined') return;
  try {
    const crumbNode = document.querySelector('.doc-crumb');
    const modePill = document.getElementById('mode-pill');
    if (!crumbNode || !modePill) return;
    if (modePill.previousElementSibling === crumbNode) return;
    crumbNode.insertAdjacentElement('afterend', modePill);
  } catch (placeError) {
    console.warn(`mode pill placement skipped: ${placeError.message}`);
  }
}

function startBoot() {
  bootSequence(term, () => { bootDone = true; });
}

function setV86InputHandler(handler) {
  v86InputHandler = handler;
}

function setFxAbortHandler(handler) {
  fxAbortHandler = handler;
}

// Shared detach/stop exit path: drop guest input, return the shell prompt.
function returnToShellFromVm(vmStatusLabel = null) {
  hideSuggestions();
  inputBuffer = '';
  setV86InputHandler(null);
  setMode('local', vmStatusLabel);
  if (term) writePrompt(term);
}

const VM_STATUS_TITLES = {
  'running-attached': 'attached',
  'running-detached': 'detached (auto-stop 5m idle)',
  booting: 'booting',
  stopped: 'stopped (state lost)',
};

function setMode(nextMode, vmStatusLabel = null) {
  mode = nextMode;
  if (typeof document === 'undefined') return;
  const modePill = document.getElementById('mode-pill');
  if (modePill) {
    const pillLabel = nextMode === 'v86' ? 'linux' : nextMode === 'fx' ? 'fx' : 'shell';
    modePill.textContent = pillLabel;
    modePill.dataset.mode = pillLabel;
    // The pill always reads shell|linux (never hidden): it sits by the
    // dvxb.io/terminal crumb as the shell indicator, flipping to linux
    // inside the VM. Its colorcycle sync lives in css/motion.css. The
    // lifecycle detail lives in title/data-vm only (no extra UI).
    if (vmStatusLabel && VM_STATUS_TITLES[vmStatusLabel]) {
      modePill.dataset.vm = vmStatusLabel;
      modePill.title = `Terminal mode: ${pillLabel} — ${VM_STATUS_TITLES[vmStatusLabel]}`;
    } else {
      delete modePill.dataset.vm;
      modePill.title = 'Terminal mode: shell or linux';
    }
    modePill.hidden = false;
  }
  const exitButton = document.getElementById('exit-vm-button');
  if (exitButton) exitButton.hidden = nextMode !== 'v86';
}
function getMode() { return mode; }
function getTerm() { return term; }
function isBootDone() { return bootDone; }

function loadTerminalImageScript(src) {
  return new Promise((resolveLoad, rejectLoad) => {
    const scriptTag = document.createElement('script');
    scriptTag.src = src;
    scriptTag.onload = resolveLoad;
    scriptTag.onerror = () => {
      scriptTag.remove();
      rejectLoad(new Error(`load failed: ${src}`));
    };
    document.head.appendChild(scriptTag);
  });
}

async function ensureTerminalImages() {
  if (terminalImagesAddon) return terminalImagesAddon;
  if (!terminalImagesPromise) {
    terminalImagesPromise = (async () => {
      await loadTerminalImageScript('vendor/xterm/sixel-full.js');
      await loadTerminalImageScript('vendor/xterm/xterm-image-addon.js');
      const ImageAddonCtor = window.ImageAddon?.ImageAddon || window.ImageAddon;
      const activeTerm = getTerm();
      if (typeof ImageAddonCtor !== 'function' || !activeTerm || !window.sixel) {
        throw new Error('inline images not supported in this terminal');
      }
      const addon = new ImageAddonCtor();
      activeTerm.loadAddon(addon);
      terminalImagesAddon = addon;
      return addon;
    })().catch((error) => {
      terminalImagesPromise = null;
      throw error;
    });
  }
  return terminalImagesPromise;
}

export { createTerminal, startBoot, setMode, getMode, setV86InputHandler, setFxAbortHandler, getTerm, isBootDone, injectAndSubmitLine, requestTerminalHostRefresh, returnToShellFromVm, ensureTerminalImages };
