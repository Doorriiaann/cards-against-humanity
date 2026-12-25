# Cards Against Humanity, for your own server

A small game server. Everyone opens a web page on their phone and plays; nothing to install on the phones.
A TV or laptop can open the same page and choose "Just show the table on this screen".

You need at least 3 players, or 2 with the Rando Cardrissian option. The first person to join is the host and picks the
rules and card packs.

There are two ways to run it: on any computer, for a quick game, or on a Proxmox server that is always on.

## Run on any computer

Install Node.js 18 or newer (https://nodejs.org), download and unzip this folder, open a terminal in it, and run:

    node server.js

Open http://localhost:3000 on that computer. Friends on the same Wi-Fi open the "On your network" address
it prints on their phones. If they can't connect, allow Node.js through the computer's firewall. Stop the server with Ctrl+C. To use another
port, set `PORT`, e.g. `PORT=8080 node server.js` on Mac or Linux.

## Install on Proxmox

In the Proxmox shell (in the web page: your node, then Shell), as root:

    bash -c "$(curl -fsSL https://raw.githubusercontent.com/Doorriiaann/cards-against-humanity/main/install.sh)"

It asks about your setup, one question at a time, and creates nothing until you've checked the answers on the last screen:

- container ID, name, root password, SSH login (off, password or key)
- disk storage and size, template storage, CPU, memory
- network bridge, VLAN, IP address (DHCP or fixed, with gateway), IPv6, DNS, search domain, MAC address, MTU, Proxmox firewall
- game port, start with the host, Pangolin

Press Enter to keep what's filled in. When it's done it prints the address to open. The container is unprivileged and runs
Debian 13 (Debian 12 on Proxmox 8).

### Friends outside your home, through Pangolin

Create a site in your Pangolin dashboard and copy its ID and secret. Answer yes to the installer's Pangolin question and
paste them in. If the game is already installed, run the command again and choose "Connect container to Pangolin".

Then add a public resource in Pangolin on that site, with the target `http`, `localhost`, port `80` (or the game port you
chose). Friends open the resource's address; they install nothing.

Already have a Pangolin site on this network? Answer no, and point a resource at the container's IP and game port.

### Without the questions

Put settings in front of the command and add `YES=1`. They're all listed at the top of `install.sh`. Without `YES=1` they
just pre-fill the questions.

    YES=1 CTID=205 CT_HOSTNAME=cards BRIDGE=vmbr0 VLAN=20 IP=192.168.20.50/24 GATEWAY=192.168.20.1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/Doorriiaann/cards-against-humanity/main/install.sh)"

### From a copy of this folder

To install your own changed version, run this from a terminal in the folder instead. This way asks no questions; put
settings before `bash -s`, inside the quotes. On Windows use Command Prompt, not PowerShell, and double quotes in place of single ones.

    ssh root@YOUR-PROXMOX 'bash -s' < install.sh

## Update

Run the install command again and choose "Update the game". This restarts the server, which ends any game in progress.
Your card packs and settings stay. To skip the menu, put `UPDATE=120` in front, with your container's ID.

## Card packs

Each folder in `packs` (`/opt/cards/packs` in the container) is a pack, and the host picks which ones to play with in the lobby. Repeats between
packs are dealt only once. Updates leave your packs alone.

**From a PDF.** Use an official print-and-play PDF, as a link or as a file already in the container. The importer has been
tried on the International, US and Family editions, but not yet on the others or on translations:

    pct exec 120 -- cards-import 'LINK' 'US Edition'

It takes about a minute and appears in the lobby by itself. The PDFs contain drawings rather than text, so cards are
read with OCR: expect a handful of typos per edition. Doubtful ones are listed at the end so you can fix them in the text files.
For a translated edition add its language code, e.g. `cards-import 'LINK' 'Nederlands' nld`.

Official editions (cardsagainsthumanity.com, December 2026):

- US: https://cdn.sanity.io/files/vc07edlh/production/92c8ddb62ec852fdb1b3f0d2bbb9c82ce881bed2.pdf
- UK: https://cdn.sanity.io/files/vc07edlh/production/65522db9232bae6a68736d6fa3090fba80608866.pdf
- Canada: https://cdn.sanity.io/files/vc07edlh/production/aebe179f48647d7326e34e400bca8226b9df1028.pdf
- Australia: https://cdn.sanity.io/files/vc07edlh/production/c11c33502bd66301b7baf9dda668a10676a3cbf2.pdf
- Family: https://cdn.sanity.io/files/vc07edlh/production/aae064add091655a7bca35a9df27e57d6a7ccfc7.pdf

Without Proxmox, on Debian or Ubuntu: `sudo apt install poppler-utils tesseract-ocr`, then
`node import.js 'LINK' 'US Edition'` in this folder.

**By hand.** Make a folder with a `white.txt` and/or `black.txt`, one card per line, with `_` for each blank.

**Remove one:** delete its folder.

## What's in this folder

| File | What it is |
| --- | --- |
| `install.sh` | The Proxmox installer. It contains the whole game, so this one file is enough |
| `server.js` | The web server |
| `game.js` | The rules |
| `public/` | The page players see |
| `packs/` | The cards, as text files |
| `import.js` | Turns a PDF into a card pack |
| `test.js` | Tests; run with `node --test` |
| `deploy/` | The parts `install.sh` is built from |

After changing anything, run `deploy/build.sh` to rebuild `install.sh`.

## What has been tested

Full games in Chrome with four phone-sized players and a shared screen, and the installer with simulated Proxmox commands
and a real Debian 13 container. It has not yet been run on a real Proxmox host, with a real Pangolin server, or on real phones.

## Security

The game itself has no passwords: anyone who can reach it can join. On a public address, keep Pangolin's
authentication on for the resource. A shared PIN code or password is the easiest for a group of friends.

## Licence

Card text and rules are by Cards Against Humanity (https://www.cardsagainsthumanity.com), from their free
print-and-play PDF, version 2.2, under CC BY-NC-SA 2.0 (https://creativecommons.org/licenses/by-nc-sa/2.0/).
A few typos and duplicates were fixed, and two cards left out. This project is under the same licence: share it
freely, credit them, keep the licence, and don't sell it. Not made or endorsed by Cards Against Humanity.
