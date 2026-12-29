# [dvxb.io](https://dvxb.io) — Devkumar Banerjee

Personal portfolio featuring a browser-based x86 virtual machine, retro terminal UI, and an interactive shell. `help` lists the core commands. `man`, `whatis`, and `apropos` cover the full registry in `js/commands.js`.

## Features

- **Interactive terminal** — Built with [xterm.js](https://xtermjs.org/). Guided and Shell modes, an Explore palette (`⌘K`), ANSI truecolor, tab completion, command correction, pipes (`fortune | cowsay`), and a virtual filesystem. On startup the prompt becomes `db@<city>` from a coarse IP lookup (`ident.me`, then ipapi). The on-device model still loads only when you run `ai`.
- **x86_64 VM in browser** — One [v86_64](https://github.com/portlandhodl/v86_64) WebAssembly VM (Alpine 3.21 x86_64) backs `vm`, `fx`, and `doom`. `vm` attaches the serial console; `fx` runs the coding TUI against the same `/workspace`; `doom` boots/attaches and plays DOOM (terminal-doom) via Kitty graphics — the guest shell also has `doom`/`terminal-doom`. `Ctrl+]` or the **Detach Linux** button returns to the shell without stopping the guest; a detached VM auto-stops after 5 minutes idle. Guest state is in memory only.
- **Neofetch-style dashboard** — Displays ASCII art (pixel portrait), system info, resume highlights (education, research, work, skills, certs), and a 16-color block palette on boot and via `neofetch` / `cv`.
- **Portfolio AI assistant** — Type `ai <prompt>` to query the assistant via a Cloudflare Worker proxy to a Groq-hosted cloud model (default), with optional local ONNX models switchable through `ai-model`. Cloud prompts about the guest can use read-only `status`/`ls`/`cat` after explicit consent; local models stay answer-only. Network access is required in both modes. `ai-models` lists available models.
- **Thought orbs** — Dotted 3D marks on a plain 2D canvas, ported from [thinking-orbs](https://github.com/Jakubantalik/thinking-orbs) (MIT). A scan-sweeping globe shows while an `ai` model downloads, then an undulating ribbon tumbles while it generates; the mark in front of `dvxb.io` in the nav bar is a lattice sphere that scrambles and clicks back to solved. Both pause offscreen and fall back to a static frame under `prefers-reduced-motion`.
- **Hacker News reader** — `hn` fetches and displays the top 30 HN stories with scores and comment counts in a formatted ANSI table.
- **Weather forecast** — `weather` fetches your location (browser geolocation or IP fallback) and displays current conditions from Open-Meteo. `-f` for Fahrenheit.
- **Markdown viewer** — `md <url>` opens any markdown URL in a fullscreen rendered viewer (marked + DOMPurify, dark theme, GFM).
- **CRT / noise overlays** — `crt` toggles scanline overlay, `noise` toggles SVG turbulence grain texture for a retro CRT feel.
- **Buildroot Linux VM** — Boots a real Linux kernel inside the terminal. Networking via HTTP fetch backend (no raw TCP). 9p virtio filesystem mounts `/mnt` from a static rootfs. The guest's `exit` restarts its shell (inittab respawn); use `Ctrl+]`/Detach Linux to detach, or `vm stop` to stop.
- **3D particle background** — Three.js GPU-accelerated particle system with connection lines, mouse interaction, and shader-based rendering.
- **Scroll animations** — Anime.js powers section reveals on scroll, social link hover effects, skill bar fill animations, and magnetic text.
- **Aura orbs** — Floating blurred radial gradients that drift behind content sections via CSS animations.
- **Projects section** — 4 spotlight cards (TheAggieMap, PCPG Analyzer, Doctor-Robot/TIDALHack, Neural-Networks-From-Scratch) with 3D tilt hover, shimmer sweep, and "View More on GitHub" links.
- **Generated resume pages** — `/resume`, `/cv`, and `/man/` (a man-page styled resume plus the `dvxb.io(7)` site manual) are built in CI from the private [Full-CV](https://github.com/aptitudepi/Full-CV) TeX source via a custom LaTeX→HTML parser. `assets/resume.pdf` and `assets/cv.pdf` are compiled with Tectonic — nothing resume-related is committed.
- **Contact section** — GitHub, LinkedIn, Keybase, resume/CV (HTML + PDF), and GPG public key download.
- **Responsive design** — CSS token-based design system with mobile breakpoints.
- **Blog** — Markdown posts built to static HTML, with RSS and Pagefind. The index is notes and personal milestones.
- **Contact card** — `/c` is a noindex vCard page, kept out of the main nav.
- **Agent map** — `/llms.txt`, `/humans.txt`, and `/security.txt`. Unknown paths serve `panic(8)` (`404.html`).

## Architecture

For the systems view — shell dispatch, AI/RAG, the v86_64 guest, persistence, network trust, and build boundaries — see [docs/architecture.md](docs/architecture.md).

### Project Structure

```
├── index.html              Main page
├── css/
│   ├── tokens.css          Design tokens (colors, spacing, typography)
│   ├── base.css            Reset, global styles
│   ├── components.css      Section styles (hero, projects, contact, etc.)
│   ├── layout.css          Grid, sidebar, footer
│   ├── terminal.css        Terminal container, xterm overrides
│   ├── doc.css             Generated resume/man page styles
│   └── responsive.css      Media queries
├── js/
│   ├── main.js             Entry point — initializes all modules
│   ├── terminal.js         xterm.js setup, mode switching (local/v86)
│   ├── shell.js            Virtual filesystem, command handler, neofetch, ASCII art
│   ├── vm64.js             the one v86_64 VM: lifecycle, serial console, workspace exec
│   ├── vm-guest.js         read-only status/ls/cat view for the AI guest tools
│   ├── three-particles.js  Three.js particle system
│   ├── animations.js       Anime.js scroll reveals, hover effects, skill bars
│   ├── orb.js              Dotted thought-orb marks (nav bar + AI status)
│   └── nav.js              Section navigation, scroll spy, mobile menu
├── tools/
│   ├── tex2html.mjs        Custom LaTeX → HTML parser (throws on unknown macros)
│   ├── roff2html.mjs       Man page (roff) → HTML renderer
│   ├── build.mjs           Generates resume.html, cv.html, man/ from Full-CV
│   └── build-pdf.mjs       Compiles assets/*.pdf with Tectonic
├── templates/
│   ├── shell.html          Themed page template (particles + glass nav)
│   └── man.html            Terminal-style template for man pages
├── assets/
│   ├── resume.pdf          Generated by build-pdf.mjs (not committed)
│   ├── cv.pdf              Generated by build-pdf.mjs (not committed)
│   ├── gpg.asc             GPG public key
│   ├── fx-tui.js           Lazy full-screen fx TUI gateway adapter
│   ├── libfx/              Vendored libfx 0.0.19 modules + fx-term.wasm
│   ├── doom/               terminal-doom patched source, licenses, build notes
│   ├── v86_64/             v86_64 engine + minified Alpine x86_64 rootfs + custom bzImage
│   └── v86/
│       └── cors-proxy-worker.js  Cloudflare Worker (CORS, /ai, wall)
└── dvxb.io.7               Man page source for /man/dvxb.io.7
```

### Generated Pages (`tools/`, `templates/`)

`resume.html`, `cv.html`, `man/index.html`, and `man/dvxb.io.7.html` are generated
from the private `aptitudepi/Full-CV` repo and committed nowhere — they exist only
inside the Pages artifact.

- `tools/tex2html.mjs` parses the Full-CV macros (`\resumeItem`, `\resumeSubheading`,
  `\section`, inline math, `itemize`, …). It throws a `TexParseError` on anything it
  can't render, which lets CI detect content the parser has grown out of sync with.
- `tools/roff2html.mjs` renders `dvxb.io.7` into a terminal-styled man page.
- `tools/build.mjs` wraps each body in `templates/shell.html` (particles + glass nav)
  or `templates/man.html` (terminal theme). `FULL_CV_DIR` points at the checkout.
- `tools/build-pdf.mjs` strips the pdfTeX-only lines (`\pdfgentounicode`,
  `\input{glyphtounicode}`) and compiles `assets/resume.pdf`/`assets/cv.pdf` with
  Tectonic.

### Terminal Shell (`js/shell.js`)

- **Virtual filesystem** — A `Map` of paths to content strings (e.g., `/home/db/about.txt`). Supports `cat` and `ls`.
- **Commands** — `js/commands.js` is the registry. `help` prints the listed core set and stays byte-stable for the terminal goldens. Unlisted commands (`man`, `apropos`, `whatis`, `host`, `wall`, `imgcat`, and the rest) still run, tab-complete, and appear in the palette.
- **Neofetch** — Renders ASCII art alongside system and resume info lines. The art is a 52-row pixel portrait with per-pixel ANSI true color.
- **Boot sequence** — On page load, prints simulated kernel messages, then runs neofetch and shows the prompt.
- **Auto-correction** — Mistyped commands are caught with Levenshtein distance ≤ 2 and suggest the closest match.
- **Tab completion** — Tab cycles through command names, VFS paths, and `./`-prefixed files. Bell on no match.
- **Command history** — Up/down arrows cycle through previous commands. `history` prints the full list.

### Linux VM (`vm` and `fx`)

- There is **one** VM: v86_64 running Alpine 3.21 x86_64 (`js/vm64.js`). `vm` attaches its serial console; `fx` runs the host coding TUI against the same guest's `/workspace`; `doom` boots/attaches and launches `/usr/local/bin/doom` (terminal-doom, also `doom`/`terminal-doom` in the guest shell). They share one instance and one rootfs.
- `vm` attaches/boots, `vm boot` boots detached, `Ctrl+]`/Detach Linux detaches, `vm stop` stops, `vm status` reports state. Boot takes ~8 s: the custom bzImage has 9p/virtio built in, there is no initramfs, and the minimal busybox inittab (`init=/sbin/init`) starts `agetty` directly, skipping OpenRC. The rootfs is ~21 MB (1,174 files, including terminal-doom and the shareware WAD) plus a 9.8 MB kernel and is served lazily.
- `fx` boots the same VM if needed, detaches any attached console, runs the libfx TUI, and leaves the VM running after `/quit`. `fx ls` / `fx cat <path>` inspect the shared `/workspace`; `vm` attaching afterward shows the same files.
- `doom` loads the vendored Kitty image addon under xterm 6.1.0-beta.340 (`vtExtensions.kittyKeyboard`) and sends indexed 320x200 PNG frames (`f=100`) from the guest over a virtio-console port (`virtio_console`, with ttyS0 fallback); mouse input stays in cell coordinates (`sgr_pixels = false`) so aiming is cell-scaled; `npm run assert:doom` verifies the real rootfs end to end. Source/licenses and build notes: [`assets/doom/README.md`](assets/doom/README.md).
- Guest state is memory-only: stop, 5-minute idle auto-stop, or reload loses it. A detached VM stops after five idle minutes. The guest uses a minimal busybox init/`agetty` login on ttyS0 (job control on) and a virtio NIC (HTTP via the Worker; `apk`/`curl` work, TLS/SSH do not).
- The AI guest tools use the same running VM: at most two read-only `status`/`ls`/`cat` requests, explicit consent before results go to Groq, and no run/write/export path.
- The old 32-bit v86 engine, image profiles, `vmbridge`, and workspace export/restore are removed. `assets/v86/` now only holds the Cloudflare Worker source.

### fx coding harness (`fx`)

- `fx` launches the vendored libfx 0.0.19 full-screen TUI (`fx-term.wasm`) in the host xterm; `fx <prompt>` opens the TUI and submits the prompt. `fx status`/`fx stop`/`fx ls`/`fx cat` manage and inspect the shared VM.
- The TUI speaks the AI Gateway v4 protocol, so `assets/fx-tui.js` intercepts the model request, converts it to OpenAI messages/tools, and routes it to the `ai` command's current backend: the site Worker's `/ai/v1/chat/completions` (`openai/gpt-oss-20b`/`120b` native tool models selected with `ai-model 6`/`7`; qwen remains the chat default) or the on-device Transformers.js model (a constrained JSON tool adapter, best with Qwen2.5-0.5B). The Worker holds the Groq key, applies the origin allowlist, and shares the 20/min `/ai` limiter. No key is stored in the page.
- The shell tool executes in the shared guest: `exec({command, cwd})` writes to the serial console between unique markers; native OpenAI `tool_calls` drive it, not text tags. The agent's `/workspace` files are visible in `vm`.
- `npm run assert:fx` drives the TUI in headless Chromium against a fake SSE provider with a native tool call and the shared v86_64 workspace; `FX_LIVE=1 npm run assert:fx` runs the same turn against the deployed Worker. See [`docs/libfx.md`](docs/libfx.md).

### Networking

- The unified v86_64 guest has a virtio NIC (192.168.86.100/24) through the v86 fetch backend; HTTP `curl`/`apk` goes through the Worker (APK is pinned to the main repo; parallel main+community fetches stall the v86 backend), while raw TCP/TLS (SSH, git/pip HTTPS) is not available. Model, search, and wall requests run in the host.
- A Cloudflare Worker (`cors-proxy-worker.js`) deployed at `0.supernovadkb.workers.dev` acts as a CORS proxy, restricted to an origin allowlist (`dvxb.io`, `www.dvxb.io`, `aptitudepi.github.io`, and `localhost:*`/`127.0.0.1:*` for local dev); every browser route requires an allowlisted `Origin`, `/ai` and its OpenAI-compatible `/ai/v1/chat/completions` alias are KV rate-limited (20/min), `/wall` POSTs are limited to 5/min, `/search` and the `?url=` relay get best-effort in-memory dampers (20/min and 120/min), and `?url=` rejects credentials, non-standard ports, non-HTTP(S) schemes, and literal private/loopback/metadata hosts.
- Only HTTP/HTTPS is supported — raw TCP (telnet, SSH) is not available due to browser `fetch()` limitations.

### 3D Particles (`js/three-particles.js`)

- Renders 600 particles with velocity, age, and seed attributes per vertex in a custom BufferGeometry.
- Two shader programs: update (position/velocity integration) and render (smooth circles with fading).
- Mouse hover creates a repulsion/attraction force. Connection lines drawn between nearby particles.
- Uses a GPU `transformFeedback` pattern for all computation on the GPU — no CPU physics loop.

### Animations (`js/animations.js`)

- `reveal` elements fade up in a staggered cascade via `IntersectionObserver`.
- Skill bars animate from 0 to target width with Anime.js `scale` transforms.
- Social links spring-scale on hover.
- **Magnetic text** — Section headings subtly shift toward cursor with lerped spring physics via `requestAnimationFrame`.
- **Aura orbs** — Per-section `::before`/`::after` radial gradients with `filter: blur(60px)` and slow CSS drift animation.
- **Galaxy button circle-morph** — Contact buttons morph from circle to full-width on click with Anime.js.
- **MagicCard 3D tilt** — Project cards rotate toward cursor with spring physics, sibling dimming, and shimmer sweep.

### CSS Architecture

Token-based design: `tokens.css` defines color palette (slate-gray, blue, violet, green), spacing scale (4px base), font stack, and breakpoints. Component styles import these tokens via CSS custom properties.

## Running Locally

```sh
python3 -m http.server 8000
# Open http://localhost:8000
```

No build step required for the main page — the site uses ES module `<script type="module">` natively.

To regenerate the resume/CV pages locally (needs a Full-CV checkout beside this repo):

```sh
bun tools/build.mjs
```

This writes `resume.html`, `cv.html`, and `man/` (all gitignored). The PDF build
additionally needs `tectonic` on the PATH:

## VM Filesystem

The 9p rootfs is compiled from `assets/v86/9p-rootfs/src/`. After modifying source files:

```sh
cd assets/v86/9p-rootfs
./rebuild.sh
```

This regenerates `out/fs.json` and `out/*.bin` (content-addressed blobs).

## Deployment

Deployed via GitHub Pages from the `main` branch with a custom domain (`dvxb.io`)
and CNAME record. The Pages artifact is built entirely in CI — `static.yml` checks
out `aptitudepi/Full-CV` (needs the `FULL_CV_PAT` secret, a fine-grained PAT with
`Contents: Read` on that repo only), runs the generators, and uploads the result.
A daily schedule rebuilds so the resume/CV track Full-CV changes without a site push.

After each successful deploy, CI generates `sitemap.xml` from
`tools/site-urls.mjs`, publishes an [IndexNow](https://www.indexnow.org/) key
file from the `INDEXNOW_KEY` secret, and POSTs that same URL list to
`api.indexnow.org` (Bing, Yandex, and other partners — not Google). Committed
`robots.txt` points crawlers at the generated sitemap for every engine,
including Google.

---

Built with [v86](https://github.com/copy/v86), [xterm.js](https://xtermjs.org/), [Three.js](https://threejs.org/), [Anime.js](https://animejs.com/), and [Cloudflare Workers](https://workers.cloudflare.com/).

The terminal `sparkline` command draws the commit-activity chart with
[lightweight-charts](https://github.com/tradingview/lightweight-charts),
loaded lazily from jsDelivr only when the command runs (never at page load).
Powered by [TradingView](https://www.tradingview.com/) Lightweight Charts™.
