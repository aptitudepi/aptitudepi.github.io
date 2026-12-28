# fx coding harness in the terminal (`fx`)

Status: **host pseudo-shell TUI + shared 64-bit Linux VM.** `fx` launches the
vendored libfx 0.0.19 terminal (`fx-term.wasm`) in the existing xterm and
attaches its shell tool to the one v86_64 Alpine x86_64 guest (`js/vm64.js`).
`vm` attaches that same guest's serial console. The model runs in the host
(cloud Worker or on-device WebGPU/WASM); the shell tool runs in the guest.
The main page does not import libfx, `js/vm64.js`, or the v86_64 assets.
There is no separate `/fx/` page and no one-shot `fx-core.wasm` path.

## Usage

- `fx` — boot/attach the workspace and open the full-screen TUI. `/quit`
  exits; `Ctrl+]` aborts from the host; `Ctrl+C` interrupts the running turn.
- `fx <prompt>` — open the TUI and submit the prompt.
- `fx status` — show whether the workspace is running and which engine.
- `fx stop` — stop the guest and free its memory.
- `fx ls [path]` — list the fx guest's `/workspace` (or a path in it).
- `fx cat <path>` — print a file from the shared guest.
- `?fx-base=http://127.0.0.1:...` — loopback-only development override used
  by the checked-in test.
- Guest shell: `doom` (or `terminal-doom`) plays the bundled terminal-doom;
  the pseudo-shell `doom` command boots/attaches this VM and runs
  `/usr/local/bin/doom`. See [`assets/doom/README.md`](../assets/doom/README.md).

## Files

| Path | Size |
|---|---:|
| `assets/fx-tui.js` | lazy host TUI + gateway/transport adapter |
| `js/vm64.js` | the one v86_64 VM: lifecycle, serial console, workspace exec |
| `assets/libfx/*.js` (16 modules) | ~256 KB raw |
| `assets/libfx/fx-term.wasm` | 4,610,210 B |
| `assets/v86_64/build/v86.wasm` | 3,158,226 B |
| `assets/v86_64/build/libv86.js` | 381,780 B |
| `assets/v86_64/images/` | minified Alpine 3.21 x86_64 9p rootfs (~21 MB, 1,174 files) + a 9.8 MB custom bzImage |

`assets/v86/` now only holds the Cloudflare Worker source; the 32-bit v86
engine/images are removed. `js/vm64.js` is the only VM loader.

## Model backends

`assets/fx-tui.js` intercepts the libfx AI Gateway v4 request and routes it
to the same backend as the `ai` command:

- **Cloud (default):** `POST https://0.supernovadkb.workers.dev/ai/v1/chat/completions`
  through the same Worker/Groq key as `ai`. Coding turns use
  `openai/gpt-oss-120b` because it emits correct native `tool_calls`; the
  `ai` command's chat stays on `qwen/qwen3.8-27b`. The Worker holds
  `GROQ_API_KEY`, enforces
  the origin allowlist, and shares the 20/min `/ai` limiter. Native OpenAI
  `tool_calls` are preserved: when `tools` are present the Worker calls Groq
  non-streaming (Groq's streaming parser drops/mangles Qwen3.8 and gpt-oss
  tool calls) and re-emits the result as `chat.completion.chunk` SSE.
- **On-device:** `ai-model 1..5` selects a Transformers.js ONNX model
  (WebGPU, WASM fallback). `js/ai.js` exposes `streamLocalChatCompletion`;
  the TUI translates its deltas to the same OpenAI SSE, so the TUI works
  offline. Local models use a constrained JSON tool adapter: the model is
  asked to emit `{"tool":"shell","arguments":{"action":"run","command":"..."}}`,
  which the host parses into a native tool call. Qwen2.5-0.5B (`ai-model 3`)
  was verified returning a native `shell` call; it is best-effort, and smaller
  models may answer in text. Local tool turns are capped at 128 tokens with
  greedy decoding. On a CPU-only browser (no real GPU) a tool turn can take
  minutes; a WebGPU-capable GPU is much faster. SmolLM2 models are pinned to
  WASM because the ONNX runtime's WebGPU kernel rejects their attention op.

`fx` reads the current `ai` mode at launch and per request, so switching
`ai-model` while the TUI is open changes the next turn's backend.

`vm` and `fx` share this guest. Files created by `fx` are visible with
`fx ls` / `fx cat` and by attaching `vm`; there is no second rootfs.

## Workspace contract

`js/vm64.js` boots v86_64 with the minified Alpine 3.21 x86_64 image (512 MiB,
`bzimage_initrd_from_filesystem`, 9p root, `console=ttyS0`) and waits for
the guest shell. It returns the exact fx adapter:

```js
{
  info: { version: 1, root: '/workspace', cwd: '/workspace', home: '/root',
          gitAvailable: false, ephemeral: true },
  permission: 'allow-sandboxed',
  exec({ command, cwd, signal, timeoutMs, outputLimitBytes }) // => { exitCode, stdout, stderr }
  readFile({ path, signal })                                   // => Uint8Array | null
}
```

`exec` serializes commands and wraps each one in unique `FXW<n>` /
`FXW<n>E:<code>` markers on the serial console; `readFile` uses v86_64's
9p `read_file`. stderr is merged into stdout by the console and there are no
signals, so the adapter sends `Ctrl-C` on abort/timeout. The guest image has
no `/workspace`, so the adapter creates it after boot.

Cloud tool-call proof: the real TUI sends `tools:[shell]`, the Worker returns
a native `tool_calls` SSE, the TUI calls `exec({command:'uname -m'})`, the
guest returns `x86_64`, and the next model request carries
`role:'tool', tool_call_id` with the result.

## Verification

- `npm run assert:fx` — fake OpenAI SSE with a native shell tool call,
  headless Chromium, the shared v86_64 workspace: TUI becomes interactive, the shell
  tool executes, the next turn carries the tool result, `/quit` returns,
  `fx-term.wasm` is fetched, no page exceptions.
- `FX_LIVE=1 npm run assert:fx` — the same TUI against the deployed Worker.
- Live v86_64 test: boot the page, run `fx`, prompt
  "Use the shell tool to run uname -m"; the TUI shows `Ran uname -m ✓` and
  `x86_64`. Local mode: select `ai-model 1`, run `fx`, prompt; the on-device
  model answers with no Worker request.

## Limits

- v86_64 boots to a shell in ~8 s: the custom bzImage has 9p/virtio built in,
  there is no initramfs, and the minimal busybox inittab (`init=/sbin/init`)
  starts `agetty` directly, skipping OpenRC. The rootfs is ~21 MB and is served
  lazily. A warm page reuses the running VM; `fx stop`/`vm stop` frees it.
- The serial adapter is line-oriented text; binary output and true separate
  stderr are not available. Fine for fx's shell tool, not a general exec.
- On-device tool calls use the JSON adapter; model quality determines whether the model follows it. The Stream/Worker path remains native for gpt-oss. On CPU-only browsers the local turn is slow (minutes); real GPUs are much faster.
- The guest uses a minimal busybox init/`agetty` login on ttyS0 (job control
  on). `fx-sysinit` brings up a virtio NIC at 192.168.86.100/24 via the v86
  fetch backend; APK uses the main repository only: v86's fetch backend stalls when `apk update` opens parallel connections to main and community. Add the community line to `/etc/apk/repositories` only if you need it.
  HTTP (`curl`, `apk`) works through the Worker, but raw TCP/TLS
  (SSH, git/pip HTTPS) does not.
- JSPI is required for the TUI; Chromium is tested, Firefox/Safari are not.
- The Worker (tools → non-streaming + SSE) is deployed; a source change needs
  `wrangler deploy`; the site needs Pages deployment.
