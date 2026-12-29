# terminal-doom in the v86_64 guest

Source: [cryptocode/terminal-doom](https://github.com/cryptocode/terminal-doom),
pinned at commit `35ab605e37e92616417bc901b2762599fc979a72` (`zig-v0.16`).

Licensing: the project as a whole is GPL-2.0 (see `LICENSE-gpl`); files marked
`SPDX-License-Identifier: GPL-2.0 OR MIT` may be used under either license
(see `LICENSE-mit`). `main.zig` here is the deployed source for the GPL
binary in the guest rootfs.

## Guest patch

`main.zig` replaces upstream's 640x400 uncompressed Kitty frame with a
320x200 indexed-palette PNG built from Doom's `I_VideoBuffer` (palette sampled
from `DG_ScreenBuffer`), compressed with Zig 0.16's `std.compress.flate` and
sent as Kitty `f=100,s=320,v=200` PNG frames placed at the guest terminal's
cols/rows. It deletes image id-2 after each placement and clears images on
exit so the vendored xterm image addon does not accumulate stale frames.

Frames go over a virtio-console port (`/dev/hvc1`) that the host forwards
straight to xterm; control and input stay on ttyS0, and the binary falls back
to the tty writer if `/dev/hvc1` cannot be opened. The serial link tops out
around 1.1 MB/s and every byte crosses JS, while virtio-console moves about
2.5 MB/s. An indexed 320x200 PNG is ~38 KB (~50 KB base64) versus ~64 KB for
the old RGB zlib frame, giving ~30–35 fps in browser (from ~12 fps). The guest
renders through xterm 6.1.0-beta.340 + `vtExtensions.kittyKeyboard` and the
vendored `@xterm/addon-image` (`vendor/xterm/`).

Mouse input forces cell coordinates (`sgr_pixels = false`, DECSET 1006) because
xterm otherwise reports pixel coordinates that the zero-pixel-size ttyS0
cannot translate; the handler computes deltas in cells, applies horizontal
`accelerateMouse(rel_x * 6, 16)` scaling, and resets on toggle with `m`.

## Build

Replace upstream's `src/main.zig` with `assets/doom/main.zig`, then:

```sh
zig build -Doptimize=ReleaseFast -Dsound=false -Dtarget=x86_64-linux-musl -Dcpu=baseline
strip zig-out/bin/terminal-doom
```

The shareware WAD is `doom1.wad` from the upstream repository. Both the
stripped static musl binary and the WAD are stored only as zstd blobs in
`assets/v86_64/images/alpine-rootfs-flat/` (`7370839ada.bin.zst` and
`1d7d43be50.bin.zst`), not as standalone files here.

## Guest runtime paths

- `/usr/local/libexec/terminal-doom` — stripped static musl binary
- `/usr/local/share/doom/doom1.wad` — shareware WAD
- `/usr/local/bin/terminal-doom` — wrapper that execs
  `/usr/local/libexec/terminal-doom` with `-iwad /usr/local/share/doom/doom1.wad`
  prepended unless the caller already passes `-iwad`. `DOOMWADDIR` is unused
  by this build (`config.h` has `#undef ORIGCODE`; `FILES_DIR` is `.`), so the
  wrapper works from any current directory.
- `/usr/local/bin/doom` — symlink to `/usr/local/bin/terminal-doom`

Run `doom` or `terminal-doom` from the guest shell; the pseudo-shell `doom`
command boots/attaches the same guest and launches `/usr/local/bin/doom`.
