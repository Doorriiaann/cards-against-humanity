#!/usr/bin/env bash
# Cards Against Humanity party server: Proxmox VE LXC installer.
# Run as root on the Proxmox host. Creates one small unprivileged Debian container.
#
# Settings (all optional, given as environment variables):
#   CTID=120            container ID               (default: next free)
#   CT_HOSTNAME=cards   container name
#   BRIDGE=vmbr0        network bridge             VLAN=20  VLAN tag
#   IP=dhcp             or e.g. 192.168.1.50/24    GATEWAY=192.168.1.1
#   STORAGE=local-lvm   where the disk goes        (default: first that fits)
#   PANGOLIN_ENDPOINT=https://pangolin.example.com  SITE_ID=...  SITE_SECRET=...
#                       connect the container to your Pangolin server as a site
#   UPDATE=120          update the game in an existing container instead of making a new one
set -Eeuo pipefail

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

payload() {
  base64 -d <<'PAYLOAD'
@PAYLOAD@
PAYLOAD
}

[ "$(id -u)" = 0 ] || die "Run this as root on the Proxmox host."
command -v pct >/dev/null || die "This is not a Proxmox VE host (pct not found)."

PANGOLIN="${PANGOLIN_ENDPOINT:+x}${SITE_ID:+x}${SITE_SECRET:+x}"
[ -z "$PANGOLIN" ] || [ "$PANGOLIN" = xxx ] || die "Pangolin needs all three: PANGOLIN_ENDPOINT, SITE_ID and SITE_SECRET."

WORK=$(mktemp -d)
CREATED=""
finish() {
  code=$?
  rm -rf "$WORK"
  if [ "$code" -ne 0 ] && [ -n "$CREATED" ]; then
    echo "Install failed. Container $CREATED was left in place so you can look at it." >&2
    echo "Remove it with: pct stop $CREATED; pct destroy $CREATED" >&2
  fi
}
trap finish EXIT

# stdin is closed off everywhere below: this script may itself be arriving on stdin.
in_ct() { pct exec "$CTID" -- "$@" </dev/null; }

install_game() {
  payload >"$WORK/cards.tar.gz"
  pct push "$CTID" "$WORK/cards.tar.gz" /root/cards.tar.gz </dev/null
  in_ct sh -c 'mkdir -p /opt/cards && tar -xzf /root/cards.tar.gz -C /opt/cards --no-same-owner && rm /root/cards.tar.gz &&
    ln -sf /opt/cards/import.js /usr/local/bin/cards-import &&
    cp /opt/cards/deploy/cards.service /etc/systemd/system/cards.service && systemctl daemon-reload &&
    systemctl enable -q cards && systemctl restart cards'
  for _ in $(seq 15); do
    if in_ct sh -c 'curl -fsS -o /dev/null http://localhost/' 2>/dev/null; then return; fi
    sleep 1
  done
  in_ct journalctl -u cards -n 20 --no-pager || true
  die "The game server did not start."
}

install_pangolin() {
  [ -n "${SITE_ID:-}" ] || return 0
  say "Connecting to Pangolin"
  (umask 077; printf 'PANGOLIN_ENDPOINT=%s\nSITE_ID=%s\nSITE_SECRET=%s\n' "$PANGOLIN_ENDPOINT" "$SITE_ID" "$SITE_SECRET" >"$WORK/site.env")
  in_ct mkdir -p /etc/pangolin
  pct push "$CTID" "$WORK/site.env" /etc/pangolin/pangolin-site.env --perms 0600 </dev/null
  in_ct sh -c 'curl -fsSL https://static.pangolin.net/get-cli.sh -o /root/get-cli.sh && bash /root/get-cli.sh && rm /root/get-cli.sh &&
    cp /opt/cards/deploy/pangolin-site.service /etc/systemd/system/ && systemctl daemon-reload &&
    systemctl enable -q pangolin-site && systemctl restart pangolin-site'
  sleep 5
  in_ct systemctl is-active -q pangolin-site ||
    echo "The Pangolin connector is not running yet. See: pct exec $CTID -- journalctl -u pangolin-site"
}

show_addresses() {
  echo
  say "Ready. On your own network, open:"
  in_ct ip -4 -o addr show scope global | awk '{split($4,a,"/"); print "    http://" a[1]}'
  echo
  echo "To add another edition from its print-and-play PDF:"
  echo "    pct exec $CTID -- cards-import 'https://...pdf' 'Pack name'"
  if [ -n "${SITE_ID:-}" ]; then
    echo
    echo "For everyone else, add a public resource in Pangolin on this site,"
    echo "with the target http, localhost, port 80."
  fi
  echo
}

if [ -n "${UPDATE:-}" ]; then
  CTID=$UPDATE
  in_ct test -f /opt/cards/server.js || die "Container $CTID is not running, or does not have the game in it."
  say "Updating the game in container $CTID"
  install_game
  install_pangolin
  show_addresses
  exit 0
fi

CT_HOSTNAME=${CT_HOSTNAME:-cards}
BRIDGE=${BRIDGE:-vmbr0}
IP=${IP:-dhcp}
CTID=${CTID:-$(pvesh get /cluster/nextid)}
if pct status "$CTID" >/dev/null 2>&1; then die "Container $CTID already exists. To update it: UPDATE=$CTID"; fi
[ -d "/sys/class/net/$BRIDGE" ] || die "Network bridge $BRIDGE not found. Set BRIDGE=..."

first_storage() { pvesm status --content "$1" --enabled 1 | awk 'NR>1 && $3=="active" && !n++ {print $1}'; }
STORAGE=${STORAGE:-$(first_storage rootdir)}
[ -n "$STORAGE" ] || die "No storage accepts containers. Set STORAGE=..."
TEMPLATES=$(first_storage vztmpl)
[ -n "$TEMPLATES" ] || die "No storage accepts container templates. Enable that content type on 'local'."

# Older Proxmox releases cannot run Debian 13 containers.
PVE_MAJOR=$(pveversion | sed -n 's|^pve-manager/\([0-9]*\).*|\1|p')
DEBIAN=12
[ "${PVE_MAJOR:-0}" -lt 9 ] || DEBIAN=13

say "Finding the Debian $DEBIAN template"
pveam update >/dev/null || echo "Could not refresh the template list; using the current one."
TEMPLATE=$(pveam available --section system | awk '{print $2}' | grep "^debian-$DEBIAN-standard_.*amd64" | sort -V | tail -n1) || true
[ -n "$TEMPLATE" ] || die "No Debian $DEBIAN template available."
if ! pveam list "$TEMPLATES" | grep -F "$TEMPLATE" >/dev/null; then pveam download "$TEMPLATES" "$TEMPLATE" </dev/null; fi

NET="name=eth0,bridge=$BRIDGE,ip=$IP"
[ -z "${GATEWAY:-}" ] || NET="$NET,gw=$GATEWAY"
[ -z "${VLAN:-}" ] || NET="$NET,tag=$VLAN"

say "Creating container $CTID ($CT_HOSTNAME) on $STORAGE"
pct create "$CTID" "$TEMPLATES:vztmpl/$TEMPLATE" \
  --hostname "$CT_HOSTNAME" --unprivileged 1 --features nesting=1 --onboot 1 \
  --cores 1 --memory 512 --swap 256 --rootfs "$STORAGE:4" --net0 "$NET" </dev/null
CREATED=$CTID

pct start "$CTID" </dev/null
say "Waiting for the network"
for i in $(seq 60); do
  if in_ct getent hosts deb.debian.org >/dev/null 2>&1; then break; fi
  [ "$i" -lt 60 ] || die "The container has no internet access. Check BRIDGE, VLAN, IP and GATEWAY."
  sleep 1
done

say "Installing Node.js"
in_ct sh -c 'export DEBIAN_FRONTEND=noninteractive LC_ALL=C; apt-get -qq update && apt-get -qq install -y --no-install-recommends nodejs curl ca-certificates >/dev/null'

say "Installing the game"
install_game

install_pangolin
show_addresses
