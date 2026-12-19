// `libfx` in browsers. Importing it does no work: the terminal factory names
// its WebAssembly module only when called, so the host page can load the
// emulator and the VM before the fx terminal.
export { createFxTerminal } from "./browser-terminal.js";
export { supportsJspi } from "./engine.js";
export { encodeXtermKeyEvent, xtermAdapter } from "./xterm.js";
