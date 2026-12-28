# v86_64 (64-bit v86 fork)

Engine: portlandhodl/v86_64 release assets built from commit c394574 (BSD-2-Clause, see LICENSE).

Guest rootfs: minified Alpine 3.21 x86_64 9p rootfs (Python 3.12, bash, git, apk,
curl, terminal-doom + shareware DOOM WAD + wrapper; ~21 MB / 1,174 files). Node,
the unused fx binary, kernel modules, caches, and Python test data are removed.
terminal-doom source, licenses, and build notes: `assets/doom/README.md`.

Kernel: `images/bzImage` is Linux 6.12.120 (GPL-2.0), built from the upstream
source with the Alpine `virt` config and 9p/virtio/serial/virtio-net/PACKET
built in. There is no initramfs. The cmdline uses `init=/sbin/init`; the
minimal `fx-inittab` starts `fx-sysinit` (mounts proc/sys, creates /workspace,
sets hostname, brings up `eth0` at 192.168.86.100/24 via the v86 fetch
backend) and an `agetty` login shell on ttyS0 with job control. Boot to a shell
is ~8 s.

APK uses the main repository only: v86's fetch backend stalls when `apk update` opens parallel connections to main and community. Add the community line to `/etc/apk/repositories` only if you need it.

The guest NIC is HTTP-only via the Worker `?url=` relay (DHCP/static, DNS,
`curl http`, `apk update`); raw TCP/TLS (SSH, git/pip HTTPS) is not available.

The 32-bit v86 engine/images are removed; `assets/v86/` keeps only the Worker.

## Rebuild

Rootfs: `rootfs.Dockerfile` (Alpine 3.21, Python/git/apk/curl; no kernel,
Node, modules, caches, or docs) with `fx-inittab` and `fx-sysinit`. Export the
container and run the v86 `fs2json.py --zstd` + `copy-to-sha256.py --zstd`
tools.

Kernel: upstream Linux 6.12.120 with `kernel-config-6.12.120`, built via
`make olddefconfig && make -j8 bzImage` in an Alpine build container.
