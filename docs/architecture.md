# Systems architecture

This is a terminal-first portfolio. The primary experience is a pseudo-shell
in the browser, not an IDE. The v86 Linux guest is an optional, opt-in
environment with a deliberately narrow bridge.

This document describes the boundaries between the shell, AI, guest, host
filesystem, and network. It links to the code instead of duplicating it.
Claims marked **reported** were observed during development but are not
checked-in tests.

## Entry points and components

`index.html` loads `js/main.js` as an ES module. `main.js` starts the xterm.js
terminal (`js/terminal.js`) and the shell (`js/shell.js`). Commands live in one
registry in `js/commands.js`; the registry also feeds help, the command
palette, completion, and the AI tool allowlist.

```
                    ┌──────────────────────── browser page ───────────────────────┐
                    │                                                             │
 CDN UI libs ──────►│  xterm.js terminal ──► pseudo-shell ──► command registry     │
 (xterm, three)     │        │                    │                 │              │
                    │        │                    │                 └── help/palette│
                    │        │                    │                                │
                    │        │              ┌─────┴──────┐                         │
                    │        │              │  AI + RAG  │──► local ONNX model     │
                    │        │              └─────┬──────┘                         │
                    │        │                    └────────► Worker /ai (cloud)    │
                    │        │                                                     │
                    │        └── VM (js/vm64.js) ──► v86_64 ──► Alpine x86_64     │
                    │                              │  ▲          │                  │
                    │                              │  └── 9p ────┘                  │
                    │                              │  host rootfs tree              │
                    │                              │                                │
                    └──────────────────────────────┼────────────────────────────────┘
                                                   │
                                     Cloudflare Worker ──► external APIs
                                     (origin allowlist, URL allowlist)
```

- `js/shell.js` — foreground dispatch, in-memory VFS, `export` capture.
- `js/commands.js` — command implementations and the single registry.
- `js/ai.js`, `js/rag.js`, `js/memory.js` — AI inference, retrieval, memory.
- `js/vm64.js` — the one v86_64 VM: lifecycle, serial console, workspace exec.
- `js/vm-guest.js` — read-only status/ls/cat view for the AI guest tools.
- `assets/fx-tui.js` — lazy full-screen fx terminal plus the cloud/local transport adapter.
- `assets/libfx/` — vendored libfx 0.0.19 ESM graph + `fx-term.wasm`.
- `assets/doom/` — patched terminal-doom source, GPL/MIT licenses, and guest build notes.
- `assets/v86_64/` — v86_64 engine + Alpine x86_64 9p rootfs.
- `assets/v86/cors-proxy-worker.js` — the Worker routes.

## Two answer paths

**Portfolio answer.** A prompt goes to `js/ai.js`. RAG retrieves context from
the committed `assets/context-embeddings.json` using the local bge-small
embedder, then the answer comes from either the cloud model through the Worker
(`https://0.supernovadkb.workers.dev/ai`) or a local Transformers.js ONNX model.
The streamed text is rendered in the terminal. A model may emit a tool tag;
`js/ai.js` maps it to a registry command and calls the same terminal execution
path the user typing would use.

## One Linux VM (`vm` + `fx`)

`js/vm64.js` owns the single v86_64 Alpine 3.21 x86_64 guest. It has three
lifecycle states — `stopped`, `booting`, `running` — and an attached/detached
console flag.

- `vm` / `vm boot` boots the guest (attach or detached).
- `vm` attaches the serial console; `Ctrl+]` / Detach Linux detaches it.
- `vm stop` stops and discards the guest; a detached VM stops after five idle
  minutes.
- `fx` boots the same guest if needed, detaches the console, and runs the
  vendored libfx 0.0.19 full-screen terminal (`fx-term.wasm`) in the host
  xterm. Its shell tool executes in the same guest's `/workspace`.
- `fx ls` / `fx cat <path>` inspect that shared workspace; `vm` attaching
  afterward shows the same files.
- `doom` boots/attaches the same guest and runs `/usr/local/bin/doom`
  (terminal-doom) sized to the xterm; the guest shell also has `doom` and
  `terminal-doom`. It renders 320x200 indexed-PNG Kitty frames (`f=100`)
  through the vendored `@xterm/addon-image` under xterm 6.1.0-beta.340
  (`vtExtensions.kittyKeyboard`) over virtio-console port 1
  (`virtio_console`), falling back to ttyS0; mouse input stays in cell
  coordinates (`sgr_pixels = false`) with cell-scaled horizontal motion.
- `js/vm-guest.js` implements the AI's read-only `status`/`ls`/`cat` view of
  the same running VM. It never boots or writes.

The guest image is `assets/v86_64/images/alpine-fs.json` plus the flat 9p
rootfs (~21 MB, 1,174 files after removing Node, the unused fx binary, modules,
caches, and Python test data, and adding terminal-doom + the shareware WAD)
and a 9.8 MB custom bzImage with 9p/virtio built in. There is no initramfs and
the minimal busybox inittab (`init=/sbin/init`) starts `agetty` directly,
skipping OpenRC; boot is ~8 s.
There is no 32-bit v86 path, no image profiles, no `vmbridge`, and no
export/restore.

## AI boundary

- Default cloud model: `qwen/qwen3.8-27b` through Worker `/ai` (`js/ai.js`).
- `fx` uses the same Worker/Groq key: `openai/gpt-oss-20b`/`120b` for native
  tool turns (selected with `ai-model 6`/`7`; gpt-oss-120b fallback for qwen
  chat) and the `ai` command's chat model otherwise.
- Local models are Transformers.js ONNX builds; `fx` routes to the same
  on-device pipeline; local tool calls use the constrained JSON adapter.
- Display tool tags are restricted to registry entries with `allow: true`
  (`TOOL_ALLOWLIST_NAMES`). `vm` and `fx` are explicitly `allow: false`.
- AI guest tools are a separate cloud-only protocol: exact-line JSON tags,
  only `status`, `ls`, and `cat` (maximum two), validated paths, explicit
  consent before results go to Groq, and one final answer. No run/write path.
## Persistence

| Data | Where | Survives reload? |
|---|---|---|
| AI mode, local model choice, RAG threshold | `localStorage` | Yes |
| Memory facts and recent history | `localStorage` (max 20 / 10) | Yes |
| Local ONNX weights | Browser cache via Transformers.js | Yes, subject to cache eviction |
| Shell VFS + command history | In-memory `Map` / array | No |
| `export` output | VFS plus a downloaded `.txt` | Download yes; VFS no |
| Guest `/workspace` | 9p host tree, memory-backed; shared by `vm` and `fx` | No; lost on stop, idle stop, or reload |
| AI guest tool results | Not stored; only the final assistant answer enters history | N/A |

There is no v86 save-state file and no site-level save of the guest.

## Network and trust boundaries

- The page and Worker are HTTPS. Main-page JS dependencies load from
  jsDelivr; v86 assets are same-origin.
- The unified v86_64 guest has a virtio NIC at 192.168.86.100/24 through the
  v86 fetch backend. HTTP (`curl`, `apk`) goes through the Worker `?url=` relay (APK pinned to main to avoid the parallel-fetch stall);
  raw TCP/TLS (SSH, git/pip HTTPS) is unavailable. Model, search, and wall
  requests still run in the host. The Worker allowlists browser origins,
  rate-limits the KV-backed routes, and rejects private, loopback, and metadata
  addresses.
- The 9p rootfs is a host-visible tree shared with the guest, and the Worker is
  a shared relay. The VM is an emulator, not a hardened security boundary: do
  not treat untrusted guest code as contained by it.
- AI cloud calls and guest HTTP both traverse the same Worker origin, but they
  use different routes and neither grants the other privileges. Guest results
  are sent to the hosted model only after the user's explicit confirmation;
  local models never receive guest tools.

## Build and delivery

The main page is static ES modules with no bundler. UI libraries come from a
CDN import map/scripts; VM files are served from the same origin. Deployment
is GitHub Pages via `.github/workflows/static.yml`, which builds the blog,
Pagefind index, resume/CV/man/PDF pages and runs the registry, budget, RSS,
card, and worker gates.

The VM/fx checks are local Node/browser checks (`npm run assert:fx`,
`assert:doom`, `assert:ai-guest`); they are not wired into `static.yml`.

The guest image is a minified Alpine 3.21 x86_64 rootfs. The build is not
hermetic; the flat rootfs is derived from the local v64 image and is checked
into `assets/v86_64/images/`.

## Verification and known gaps

Checked-in checks:

- `npm run assert:fx` — full-screen fx TUI, native fake tool call, shared
  v86_64 workspace exec, wasm fetch, `/quit`; `FX_LIVE=1` repeats it against
  the deployed Worker.
- `npm run assert:doom` — static source/rootfs blob checks plus headless
  Chromium boot of the real page, where pseudo-shell `doom` launches
  `/usr/local/bin/doom` in the shared guest and renders indexed-PNG Kitty
  frames over virtio-console port 1.
- `npm run assert:ai-guest` — tag schema, intent gate, consent text, result
  bounds, cancellation, VM-unavailable behavior, and dispatcher wiring.
- `npm run assert:registry` — command registry and help consistency.

Reported, not checked-in:

- **Live v86_64 run.** The minified Alpine x86_64 image booted, ran `uname -m`
  (`x86_64`), Python 3.12.16, apk-tools 2.14.6, and git 2.47.3; the fx TUI
  created `/workspace/hello.txt` through a native gpt-oss tool call and
  `fx cat` returned its contents. `vm` attaches the same guest and its console
  shows the same `/workspace`.
- **Headless diagnosis.** In headless Chromium with `--disable-gpu` software
  WebGL, the full site page in normal motion generates many long tasks; with
  `prefers-reduced-motion: reduce` the v86_64 guest boots reliably. Hardware
  GPU behavior is unresolved. These results are from throwaway harnesses, not
  checked-in tests.
