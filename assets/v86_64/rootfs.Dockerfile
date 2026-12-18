FROM alpine:3.21.0

RUN apk add --no-cache openrc alpine-base agetty alpine-conf python3 git curl bash
RUN printf '%s\n' 'http://dl-cdn.alpinelinux.org/alpine/v3.21/main' > /etc/apk/repositories

COPY fx-inittab /etc/inittab
COPY fx-sysinit /sbin/fx-sysinit
RUN chmod +x /sbin/fx-sysinit
RUN echo 'root:' | chpasswd
RUN setup-hostname localhost

RUN rm -rf /usr/share/man /usr/share/doc /usr/share/locale /lib/modules /boot /usr/share/kernel /var/cache/apk
RUN find /usr/lib/python3.12 -type d -name __pycache__ -prune -exec rm -rf {} +
