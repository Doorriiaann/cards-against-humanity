#!/usr/bin/env bash
# Cards Against Humanity party server: Proxmox VE LXC installer.
# Run as root on the Proxmox host. Asks about your setup, shows all the answers for a last look, then creates
# one small unprivileged Debian container. Without a terminal, or with YES=1, it asks nothing and uses the
# settings below.
#
# Settings (all optional, given as environment variables; they also pre-fill the questions):
#   CTID=120            container ID               (default: next free)
#   CT_HOSTNAME=cards   container name
#   PASSWORD=...        root password              (default: none; get in with pct enter)
#   SSH=no              root login over SSH: no, password or key       SSH_KEY="ssh-ed25519 AAAA..."
#   STORAGE=local-lvm   where the disk goes        (default: first that fits)
#   TEMPLATE_STORAGE=local   where the Debian template is kept         (default: first that fits)
#   DISK=4  CORES=1  MEMORY=512                    disk in GB, memory in MB
#   BRIDGE=vmbr0        network bridge             VLAN=20  VLAN tag
#   IP=dhcp             or e.g. 192.168.1.50/24    GATEWAY=192.168.1.1
#   IP6=none            or auto, dhcp
#   DNS=192.168.1.1     DNS server                 DOMAIN=home.lan  search domain  (default: same as the host)
#   MAC=BC:24:11:...    network card address       (default: random)
#   MTU=1500            packet size                (default: same as the bridge)
#   FIREWALL=0          1 = use the Proxmox firewall on this network card
#   PORT=80             port the game listens on
#   ONBOOT=1            start with the host        (0 = no)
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

# ---------- settings ----------

SCREEN=""
if [ -z "${YES:-}" ] && command -v whiptail >/dev/null && { : </dev/tty >/dev/tty; } 2>/dev/null; then SCREEN=1; fi

PANGOLIN_ENDPOINT=${PANGOLIN_ENDPOINT:-} SITE_ID=${SITE_ID:-} SITE_SECRET=${SITE_SECRET:-}
PASSWORD=${PASSWORD:-} SSH=${SSH:-no} SSH_KEY=${SSH_KEY:-} VLAN=${VLAN:-} GATEWAY=${GATEWAY:-} DNS=${DNS:-} MAC=${MAC:-}
CT_HOSTNAME=${CT_HOSTNAME:-cards} DISK=${DISK:-4} CORES=${CORES:-1} MEMORY=${MEMORY:-512} ONBOOT=${ONBOOT:-1}
IP=${IP:-dhcp} IP6=${IP6:-none} DOMAIN=${DOMAIN:-} MTU=${MTU:-} FIREWALL=${FIREWALL:-0} PORT=${PORT:-80}

storages() { pvesm status --content "$1" --enabled 1 | awk 'NR>1 && $3=="active" {print $1, $2, int($6/1048576)}'; }
has_storage() { storages "$1" | awk -v s="$2" '$1==s {f=1} END {exit !f}'; }
first_storage() { storages "$1" | awk '!n++ {print $1}'; }

# Every bridge on this host, leaving out the ones Proxmox makes by itself for firewalls and VLANs.
bridges() {
  { for b in /sys/class/net/*/bridge; do [ -d "$b" ] && basename "$(dirname "$b")"; done
    command -v ovs-vsctl >/dev/null && ovs-vsctl list-br 2>/dev/null; } |
    grep -vE '^(fwbr|vmbr[0-9]+v[0-9])' | sort -uV || true
}

# Looks at the whole cluster, virtual machines included.
id_in_use() { pvesh get /cluster/resources --type vm --output-format json | grep -E "\"vmid\":\"?$1\"?[,}]" >/dev/null; }

O='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
is_ip() { [[ $1 =~ ^$O(\.$O){3}$ ]]; }
between() { [[ $1 =~ ^[1-9][0-9]{0,8}$ ]] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]; }

# wrong NAME VALUE: prints what is wrong with a setting, or nothing if it is fine.
wrong() {
  local d
  case $1 in
    CTID)
      if ! between "$2" 100 999999999; then echo "The container ID must be a number from 100 up."
      elif id_in_use "$2"; then echo "ID $2 is already used by another container or virtual machine."; fi ;;
    CT_HOSTNAME) [[ $2 =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] || echo "The name can only have letters, digits and dashes." ;;
    PASSWORD) [ -z "$2" ] || [ "${#2}" -ge 5 ] || echo "The password needs at least 5 characters." ;;
    SSH)
      case $2 in
        no) ;;
        password) [ -n "$PASSWORD" ] || echo "SSH login with a password needs a root password." ;;
        key) [ -n "$SSH_KEY" ] || echo "SSH login with a key needs your public key." ;;
        *) echo "SSH must be no, password or key." ;;
      esac ;;
    SSH_KEY) [ -z "$2" ] || [[ $2 =~ ^(ssh-|ecdsa-|sk-)[a-z0-9@.-]+\ [A-Za-z0-9+/=]{40,}(\ .*)?$ ]] ||
      echo "That is not a public key. It is one line that starts with something like ssh-ed25519." ;;
    STORAGE) has_storage rootdir "$2" || echo "Storage '$2' is not available for containers." ;;
    TEMPLATE_STORAGE) has_storage vztmpl "$2" || echo "Storage '$2' is not available for container templates." ;;
    DISK) between "$2" 2 1000 || echo "The disk must be 2 to 1000 GB." ;;
    CORES) between "$2" 1 128 || echo "Use 1 to 128 CPU cores." ;;
    MEMORY) between "$2" 256 1000000 || echo "Memory must be at least 256 MB." ;;
    BRIDGE) [ -d "/sys/class/net/$2" ] && [ -n "$2" ] || echo "Network bridge '$2' not found." ;;
    VLAN) [ -z "$2" ] || between "$2" 1 4094 || echo "The VLAN tag must be 1 to 4094, or empty for none." ;;
    IP) [ "$2" = dhcp ] || { is_ip "${2%/*}" && [[ $2 == */* ]] && between "${2##*/}" 1 32; } ||
      echo "Write the address with its network size, like 192.168.1.50/24." ;;
    GATEWAY)
      if [ -z "$2" ]; then [ "$IP" = dhcp ] || echo "A fixed IP address also needs a gateway (your router's address)."
      elif [ "$IP" = dhcp ]; then echo "A gateway only goes with a fixed IP address, not DHCP."
      else is_ip "$2" || echo "The gateway must be an address like 192.168.1.1."; fi ;;
    DNS) for d in ${2//,/ }; do is_ip "$d" || { echo "The DNS server must be an address like 192.168.1.1."; break; }; done ;;
    MAC) [ -z "$2" ] || [[ $2 =~ ^[0-9a-fA-F][02468aceACE](:[0-9a-fA-F]{2}){5}$ ]] || echo "That is not a usable MAC address, like BC:24:11:12:34:56." ;;
    IP6) case $2 in none | auto | dhcp) ;; *) echo "IP6 must be none, auto or dhcp." ;; esac ;;
    DOMAIN) [[ $2 =~ ^[a-zA-Z0-9.-]*$ ]] || echo "The search domain must look like home.lan." ;;
    MTU) [ -z "$2" ] || between "$2" 576 65535 || echo "The MTU must be 576 to 65535, or empty for the bridge's own." ;;
    PORT) between "$2" 1 65535 || echo "The port must be 1 to 65535." ;;
    ONBOOT | FIREWALL) [[ $2 =~ ^[01]$ ]] || echo "$1 must be 1 or 0." ;;
    PANGOLIN_ENDPOINT) [ -z "$2" ] || [[ $2 =~ ^https?://[^[:space:]/]+/?$ ]] || echo "The Pangolin address must look like https://pangolin.example.com" ;;
    SITE_ID | SITE_SECRET)
      if [ -n "$PANGOLIN_ENDPOINT" ]; then [[ $2 =~ ^[^[:space:]]+$ ]] || echo "Pangolin needs all three: address, site ID and site secret."
      elif [ -n "$2" ]; then echo "Pangolin needs all three: address, site ID and site secret."; fi ;;
  esac
}

# first_wrong NAME...: the first problem among these settings, if any.
first_wrong() {
  local name msg
  for name; do
    msg=$(wrong "$name" "${!name}")
    if [ -n "$msg" ]; then echo "$msg"; return; fi
  done
}

# ---------- questions ----------

NO="Cancel" # label of the button that leaves a question; "Back" during the first walk through

# Shows a whiptail box on the terminal and prints the answer. Fails if the person cancels.
box() { whiptail --backtitle "Cards Against Humanity server" --cancel-button "$NO" "$@" 2>&1 >/dev/tty </dev/tty; }
tell() { whiptail --title "Please check" --msgbox "$1" 9 70 >/dev/tty </dev/tty || true; }
stop_here() { echo "Stopped. Nothing was changed."; exit 0; }

# Every ask_ function changes settings only when answered, and fails if the person cancels.

# ask NAME TITLE TEXT [passwordbox]
ask() {
  local name=$1 value=${!1} msg
  while :; do
    if [ "${4:-}" = passwordbox ]; then value=$(box --title "$2" --passwordbox "$3" 12 70) || return 1
    else value=$(box --title "$2" --inputbox "$3" 12 70 -- "$value") || return 1; fi
    msg=$(wrong "$name" "$value")
    [ -n "$msg" ] || break
    tell "$msg"
  done
  printf -v "$name" %s "$value"
}

# choose NAME TITLE TEXT TAG LABEL [TAG LABEL...]
choose() {
  local name=$1 title=$2 text=$3 value rows
  shift 3
  rows=$(($# / 2))
  [ "$rows" -le 10 ] || rows=10
  value=$(box --title "$title" --default-item "${!name}" --menu "$text" $((rows + 9)) 74 "$rows" "$@") || return 1
  printf -v "$name" %s "$value"
}

ask_id() { ask CTID "Container ID" "ID for the new container. The next free one is filled in:"; }
ask_name() { ask CT_HOSTNAME "Container name" "Name for the container (letters, digits and dashes):"; }

ask_password() {
  local first second msg
  while :; do
    first=$(box --title "Root password" --passwordbox "Password for logging in to the container as root, for example in the Proxmox console.\n\nEmpty = none. You can still get in from the host with pct enter." 12 70) || return 1
    msg=$(wrong PASSWORD "$first")
    if [ -n "$msg" ]; then tell "$msg"; continue; fi
    [ -n "$first" ] || break
    second=$(box --title "Root password" --passwordbox "Type it again:" 9 70) || return 1
    [ "$first" != "$second" ] || break
    tell "Those two did not match."
  done
  PASSWORD=$first
  if [ -z "$PASSWORD" ] && [ "$SSH" = password ]; then SSH=no; fi
}

ask_ssh() {
  local old=$SSH
  choose SSH "SSH" "Should root be able to log in to the container over SSH?" \
    no "No" password "Yes, with the root password" key "Yes, with my SSH key" || return 1
  if [ "$SSH" = password ] && [ -z "$PASSWORD" ]; then ask_password || { SSH=$old; return 1; }; fi
  if [ "$SSH" = password ] && [ -z "$PASSWORD" ]; then SSH=no; fi
  if [ "$SSH" = key ]; then ask SSH_KEY "SSH key" "Paste your public key (one line, starts with something like ssh-ed25519):" || { SSH=$old; return 1; }; fi
  if [ "$SSH" = key ] && [ -z "$SSH_KEY" ]; then SSH=no; fi
}

# pick_storage NAME CONTENT TITLE TEXT
pick_storage() {
  local list=() name type free
  while read -r name type free; do list+=("$name" "$type, $free GB free"); done < <(storages "$2")
  choose "$1" "$3" "$4" "${list[@]}"
}
ask_storage() { pick_storage STORAGE rootdir "Disk storage" "Where should the container's disk go?"; }
ask_template() { pick_storage TEMPLATE_STORAGE vztmpl "Template storage" "Where should the Debian template be downloaded to?"; }
ask_disk() { ask DISK "Disk size" "Size of the disk in GB (4 is enough):"; }
ask_cpu() { ask CORES "CPU" "Number of CPU cores (1 is enough):"; }
ask_memory() { ask MEMORY "Memory" "Memory in MB (512 is enough):"; }

ask_bridge() {
  local list=() b addr
  while read -r b; do
    addr=$(ip -4 -o addr show dev "$b" 2>/dev/null | awk '{printf "%s ", $4}') || true
    list+=("$b" "${addr:-no address on the host}")
  done < <(bridges)
  if [ ${#list[@]} -eq 0 ]; then ask BRIDGE "Network bridge" "Name of the network bridge:"
  else choose BRIDGE "Network bridge" "Which network should the container be on?" "${list[@]}"; fi
}
ask_vlan() { ask VLAN "VLAN" "VLAN tag for the container, 1 to 4094.\n\nEmpty = no VLAN tag:"; }

ask_ip() {
  local how=dhcp old_ip=$IP old_gateway=$GATEWAY
  [ "$IP" = dhcp ] || how=fixed
  choose how "IP address" "How should the container get its IP address?" dhcp "Automatically (DHCP)" fixed "I'll type one in" || return 1
  if [ "$how" = dhcp ]; then IP=dhcp GATEWAY=""; return; fi
  [ "$IP" != dhcp ] || IP=""
  if ask IP "IP address" "Address with its network size, like 192.168.1.50/24:" &&
    ask GATEWAY "Gateway" "Address of the router on that network, like 192.168.1.1:"; then return; fi
  IP=$old_ip GATEWAY=$old_gateway
  return 1
}
ask_ip6() { choose IP6 "IPv6" "Should the container also get an IPv6 address?" none "No" auto "Yes, automatically (SLAAC)" dhcp "Yes, with DHCPv6"; }
ask_dns() { ask DNS "DNS server" "Address of the DNS server. For more than one, put spaces between them.\n\nEmpty = same as the Proxmox host:"; }
ask_domain() { ask DOMAIN "Search domain" "DNS search domain, like home.lan.\n\nEmpty = same as the Proxmox host:"; }
ask_mac() { ask MAC "MAC address" "Useful for a fixed address in your router.\n\nEmpty = random:"; }
ask_mtu() { ask MTU "MTU" "Packet size, only for unusual networks.\n\nEmpty = same as the bridge:"; }
ask_port() { ask PORT "Game port" "Port the game listens on. With 80, players don't have to type a port:"; }
ask_firewall() { choose FIREWALL "Proxmox firewall" "Should the Proxmox firewall filter this container? If yes, you need a rule that lets in the game port." 0 "No" 1 "Yes"; }
ask_autostart() { choose ONBOOT "Autostart" "Should the container start when the Proxmox host starts?" 1 "Yes" 0 "No"; }

ask_pangolin() {
  local how=no old=("$PANGOLIN_ENDPOINT" "$SITE_ID" "$SITE_SECRET")
  [ -z "$PANGOLIN_ENDPOINT" ] || how=yes
  choose how "Pangolin" "Should friends outside your network be able to play, through your Pangolin server?" \
    no "No, or I already have a Pangolin site on this network" yes "Yes, make this container a Pangolin site" || return 1
  if [ "$how" = no ]; then PANGOLIN_ENDPOINT="" SITE_ID="" SITE_SECRET=""; return; fi
  if ask PANGOLIN_ENDPOINT "Pangolin address" "First create a site in your Pangolin dashboard.\n\nAddress of the dashboard, like https://pangolin.example.com:"; then
    if [ -z "$PANGOLIN_ENDPOINT" ]; then SITE_ID="" SITE_SECRET=""; return; fi
    if ask SITE_ID "Pangolin site ID" "The site's ID:" &&
      ask SITE_SECRET "Pangolin site secret" "The site's secret. It stays hidden while you type or paste:" passwordbox; then return; fi
  fi
  PANGOLIN_ENDPOINT=${old[0]} SITE_ID=${old[1]} SITE_SECRET=${old[2]}
  return 1
}

# Asks every question once, in order. Back goes to the one before.
walk_through() {
  local steps=(id name password ssh storage template disk cpu memory bridge vlan ip ip6 dns domain mac mtu firewall port autostart pangolin) i=0
  NO=Back
  while [ "$i" -lt ${#steps[@]} ]; do
    if "ask_${steps[i]}"; then i=$((i + 1))
    elif [ "$i" -gt 0 ]; then i=$((i - 1))
    else stop_here; fi
  done
  NO=Cancel
}

# Shows all the answers. Any of them can still be changed.
review() {
  local pick=create msg ssh height
  while :; do
    height=$(stty size </dev/tty | cut -d" " -f1)
    height=$((height > 30 ? 30 : height < 15 ? 15 : height - 1))
    ssh="no"
    [ "$SSH" = no ] || ssh="root, with $SSH"
    pick=$(NO=Quit; box --title "Check the settings" --ok-button Select --default-item "$pick" --menu \
      "Nothing has been created yet. Choose a line to change it." "$height" 76 $((height - 8)) \
      create ">>> Create the container <<<" \
      id "$CTID" \
      name "$CT_HOSTNAME" \
      password "$([ -n "$PASSWORD" ] && echo set || echo none)" \
      ssh "$ssh" \
      storage "$STORAGE" \
      template "$TEMPLATE_STORAGE" \
      disk "$DISK GB" \
      cpu "$CORES core(s)" \
      memory "$MEMORY MB" \
      bridge "$BRIDGE" \
      vlan "${VLAN:-none}" \
      ip "$([ "$IP" = dhcp ] && echo "automatic (DHCP)" || echo "$IP, gateway $GATEWAY")" \
      ip6 "$IP6" \
      dns "${DNS:-same as the host}" \
      domain "${DOMAIN:-same as the host}" \
      mac "${MAC:-random}" \
      mtu "${MTU:-same as the bridge}" \
      firewall "$([ "$FIREWALL" = 1 ] && echo on || echo off)" \
      port "$PORT" \
      autostart "$([ "$ONBOOT" = 1 ] && echo yes || echo no)" \
      pangolin "${PANGOLIN_ENDPOINT:-no}") || stop_here
    if [ "$pick" != create ]; then "ask_$pick" || true; continue; fi
    msg=$(first_wrong "${ALL[@]}")
    [ -n "$msg" ] || return 0
    tell "$msg"
  done
}

# Offers to update when this host already has a container made by this installer.
offer_update() {
  local list=() conf id name pick
  for conf in "${PVE_LXC:-/etc/pve/lxc}"/*.conf; do
    grep -sE '^tags:.*\bcards-game\b' "$conf" >/dev/null || continue
    id=$(basename "$conf" .conf)
    name=$(awk '$1=="hostname:" && !n++ {print $2}' "$conf")
    list+=("$id" "Update the game in container $id ($name)" "$id-pangolin" "Connect container $id to Pangolin")
  done
  [ ${#list[@]} -gt 0 ] || return 0
  pick=$(NO=Quit; box --title "Already installed" --menu "What would you like to do?" 17 76 9 "${list[@]}" new "Make another container") || stop_here
  case $pick in
    new) ;;
    *-pangolin)
      UPDATE=${pick%-pangolin}
      ask_pangolin || stop_here
      [ -n "$PANGOLIN_ENDPOINT" ] || stop_here ;;
    *) UPDATE=$pick ;;
  esac
}

# ---------- installing ----------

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

# The port the game in the container listens on.
game_port() { in_ct systemctl show -p Environment --value cards | sed -n 's/.*PORT=\([0-9]*\).*/\1/p'; }

install_game() {
  local port
  payload >"$WORK/cards.tar.gz"
  pct push "$CTID" "$WORK/cards.tar.gz" /root/cards.tar.gz </dev/null
  in_ct sh -c 'mkdir -p /opt/cards && tar -xzf /root/cards.tar.gz -C /opt/cards --no-same-owner && rm /root/cards.tar.gz &&
    ln -sf /opt/cards/import.js /usr/local/bin/cards-import &&
    cp /opt/cards/deploy/cards.service /etc/systemd/system/cards.service && systemctl daemon-reload &&
    systemctl enable -q cards && systemctl restart cards'
  port=$(game_port)
  for _ in $(seq 15); do
    if in_ct curl -fsS -o /dev/null "http://localhost:$port/" 2>/dev/null; then return; fi
    sleep 1
  done
  in_ct journalctl -u cards -n 20 --no-pager || true
  die "The game server did not start."
}

set_password() {
  [ -n "$PASSWORD" ] || return 0
  say "Setting the root password"
  printf 'root:%s\n' "$PASSWORD" | pct exec "$CTID" -- chpasswd
}

# shellcheck disable=SC2016 # $1 is for the shell inside the container
set_ssh() {
  local how="prohibit-password"
  [ "$SSH" != no ] || return 0
  [ "$SSH" = key ] || how=yes
  say "Turning on SSH"
  in_ct sh -c 'export DEBIAN_FRONTEND=noninteractive LC_ALL=C; apt-get -qq install -y --no-install-recommends openssh-server >/dev/null &&
    echo "PermitRootLogin $1" >/etc/ssh/sshd_config.d/10-root-login.conf && systemctl enable -q ssh && systemctl restart ssh' sh "$how"
}

install_pangolin() {
  [ -n "$SITE_ID" ] || return 0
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
  local port
  port=$(game_port)
  echo
  say "Ready. On your own network, open:"
  in_ct ip -4 -o addr show scope global | awk -v p="$port" '{split($4,a,"/"); print "    http://" a[1] (p==80 ? "" : ":" p)}'
  echo
  echo "To add another edition from its print-and-play PDF:"
  echo "    pct exec $CTID -- cards-import 'https://...pdf' 'Pack name'"
  if [ -n "$SITE_ID" ]; then
    echo
    echo "For everyone else, add a public resource in Pangolin on this site,"
    echo "with the target http, localhost, port $port."
  fi
  echo
}

[ -z "$SCREEN" ] || [ -n "${UPDATE:-}" ] || offer_update

if [ -n "${UPDATE:-}" ]; then
  CTID=$UPDATE
  msg=$(first_wrong PANGOLIN_ENDPOINT SITE_ID SITE_SECRET)
  [ -z "$msg" ] || die "$msg"
  in_ct test -f /opt/cards/server.js || die "Container $CTID is not running, or does not have the game in it."
  say "Updating the game in container $CTID"
  install_game
  install_pangolin
  show_addresses
  exit 0
fi

CTID=${CTID:-$(pvesh get /cluster/nextid)}
STORAGE=${STORAGE:-$(first_storage rootdir)}
[ -n "$STORAGE" ] || die "No storage accepts containers. Enable that content type on one of your storages."
TEMPLATE_STORAGE=${TEMPLATE_STORAGE:-$(first_storage vztmpl)}
[ -n "$TEMPLATE_STORAGE" ] || die "No storage accepts container templates. Enable that content type on 'local'."
if [ -z "${BRIDGE:-}" ]; then
  BRIDGE=vmbr0
  [ -d /sys/class/net/vmbr0 ] || BRIDGE=$(bridges | awk '!n++')
fi

ALL=(CTID CT_HOSTNAME PASSWORD SSH_KEY SSH STORAGE TEMPLATE_STORAGE DISK CORES MEMORY BRIDGE VLAN IP GATEWAY IP6 DNS DOMAIN MAC MTU FIREWALL PORT ONBOOT
  PANGOLIN_ENDPOINT SITE_ID SITE_SECRET)
if [ -n "$SCREEN" ]; then
  walk_through
  review
else
  msg=$(first_wrong "${ALL[@]}")
  [ -z "$msg" ] || die "$msg"
fi

# Older Proxmox releases cannot run Debian 13 containers.
PVE_MAJOR=$(pveversion | sed -n 's|^pve-manager/\([0-9]*\).*|\1|p')
DEBIAN=12
[ "${PVE_MAJOR:-0}" -lt 9 ] || DEBIAN=13

say "Finding the Debian $DEBIAN template"
pveam update >/dev/null || echo "Could not refresh the template list; using the current one."
TEMPLATE=$(pveam available --section system | awk '{print $2}' | grep "^debian-$DEBIAN-standard_.*amd64" | sort -V | tail -n1) || true
[ -n "$TEMPLATE" ] || die "No Debian $DEBIAN template available."
if ! pveam list "$TEMPLATE_STORAGE" | grep -F "$TEMPLATE" >/dev/null; then pveam download "$TEMPLATE_STORAGE" "$TEMPLATE" </dev/null; fi

NET="name=eth0,bridge=$BRIDGE,ip=$IP"
[ -z "$GATEWAY" ] || NET="$NET,gw=$GATEWAY"
[ -z "$VLAN" ] || NET="$NET,tag=$VLAN"
[ -z "$MAC" ] || NET="$NET,hwaddr=$MAC"
[ "$IP6" = none ] || NET="$NET,ip6=$IP6"
[ -z "$MTU" ] || NET="$NET,mtu=$MTU"
[ "$FIREWALL" = 0 ] || NET="$NET,firewall=1"
EXTRA=()
[ -z "$DNS" ] || EXTRA+=(--nameserver "$(xargs <<<"${DNS//,/ }" | tr " " ,)")
[ -z "$DOMAIN" ] || EXTRA+=(--searchdomain "$DOMAIN")
if [ "$SSH" = key ]; then
  printf '%s\n' "$SSH_KEY" >"$WORK/key.pub"
  EXTRA+=(--ssh-public-keys "$WORK/key.pub")
fi

say "Creating container $CTID ($CT_HOSTNAME) on $STORAGE"
pct create "$CTID" "$TEMPLATE_STORAGE:vztmpl/$TEMPLATE" \
  --hostname "$CT_HOSTNAME" --unprivileged 1 --features nesting=1 --onboot "$ONBOOT" --tags cards-game \
  --cores "$CORES" --memory "$MEMORY" --swap 256 --rootfs "$STORAGE:$DISK" --net0 "$NET" "${EXTRA[@]}" </dev/null
CREATED=$CTID

pct start "$CTID" </dev/null
say "Waiting for the network"
for i in $(seq 60); do
  if in_ct getent hosts deb.debian.org >/dev/null 2>&1; then break; fi
  [ "$i" -lt 60 ] || die "The container has no internet access. Check the bridge, VLAN, IP address, gateway and DNS."
  sleep 1
done

say "Installing Node.js"
in_ct sh -c 'export DEBIAN_FRONTEND=noninteractive LC_ALL=C; apt-get -qq update && apt-get -qq install -y --no-install-recommends nodejs curl ca-certificates >/dev/null'

say "Installing the game"
if [ "$PORT" != 80 ]; then
  # shellcheck disable=SC2016
  in_ct sh -c 'mkdir -p /etc/systemd/system/cards.service.d && printf "[Service]\nEnvironment=PORT=%s\n" "$1" >/etc/systemd/system/cards.service.d/port.conf' sh "$PORT"
fi
install_game
set_password
set_ssh
install_pangolin
show_addresses
