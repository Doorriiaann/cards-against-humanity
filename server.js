'use strict';
// Web server for the game. No dependencies: needs only Node 18 or newer.
//   GET  /events?token=...  live stream of what this player can see (server-sent events)
//   POST /api               { token, action, ... }

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Game, GameError, parseWhite, parseBlack } = require('./game');

const PORT = Number(process.env.PORT || 3000);
const AWAY_MS = Number(process.env.AWAY_SECONDS || 60) * 1000; // disconnected this long: stop waiting for them
const STALE_MS = Number(process.env.STALE_SECONDS || 75) * 1000; // no ping this long: the phone is gone
const EMPTY_MS = 30 * 60 * 1000; // nobody connected this long: clear the table
const MAX_WATCHERS = 30;
const MAX_TABS = 3;

// Each folder in packs/ is one pack, named after the folder, holding white.txt and/or black.txt.
const PACKS = path.join(__dirname, 'packs');

function readPacks() {
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  let dirs = [];
  try { dirs = fs.readdirSync(PACKS, { withFileTypes: true }); } catch (e) { console.error(e.message); }
  return dirs.filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => ({
      name: d.name,
      white: parseWhite(read(path.join(PACKS, d.name, 'white.txt'))),
      black: parseBlack(read(path.join(PACKS, d.name, 'black.txt'))),
    }))
    .filter((p) => p.white.length || p.black.length)
    .sort((a, b) => a.name.localeCompare(b.name));
}

const game = new Game(readPacks());

function refreshPacks() {
  const packs = readPacks();
  if (JSON.stringify(packs) === JSON.stringify(game.packs)) return false;
  game.packs = packs;
  return true;
}

const tokens = new Map(); // secret token -> player id
const streams = new Set(); // { res, id }
const lastSeen = new Map(); // player id -> last sign of life
let emptySince = Date.now();

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function addresses() {
  const port = PORT === 80 ? '' : `:${PORT}`;
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr|lo)/.test(name)) continue;
    for (const a of list) {
      if (a.family !== 'IPv4' || a.internal) continue;
      found.push(`http://${a.address}${port}`);
    }
  }
  return found;
}

function send(stream, event, data) {
  stream.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast() {
  const urls = addresses();
  for (const s of streams) {
    if (s.id && !game.player(s.id)) {
      send(s, 'gone', {});
      s.res.end();
      streams.delete(s);
    } else {
      send(s, 'state', { ...game.view(s.id), urls });
    }
  }
  for (const [token, id] of tokens) if (!game.player(id)) tokens.delete(token);
  for (const id of lastSeen.keys()) if (!game.player(id)) lastSeen.delete(id);
}

function disconnected(stream) {
  if (!streams.delete(stream)) return;
  if (!streams.size) emptySince = Date.now();
  const p = game.player(stream.id);
  if (!p || [...streams].some((s) => s.id === stream.id)) return;
  p.online = false;
  lastSeen.set(p.id, Date.now());
  broadcast();
}

function openStream(req, res, token) {
  const id = tokens.get(token) || null;
  const same = [...streams].filter((s) => s.id === id);
  if (!id && same.length >= MAX_WATCHERS) { res.writeHead(503); return res.end(); }
  if (id && same.length >= MAX_TABS) same[0].res.destroy();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n');
  const stream = { res, id };
  if (token && !id) {
    send(stream, 'gone', {});
    return res.end();
  }
  streams.add(stream);
  if (id) {
    lastSeen.set(id, Date.now());
    game.player(id).online = true;
    game.setPresent(id);
  }
  req.on('close', () => disconnected(stream));
  res.on('error', () => disconnected(stream));
  broadcast();
}

const ACTIONS = {
  options: (id, m) => game.setOptions(id, m.options || {}),
  start: (id) => game.start(id),
  play: (id, m) => game.play(id, m.cards),
  trade: (id, m) => game.trade(id, m.cards),
  reveal: (id) => game.reveal(id),
  pick: (id, m) => game.pick(id, m.index),
  next: (id) => game.next(id),
  skip: (id) => game.skip(id),
  kick: (id, m) => game.kick(id, m.player),
  end: (id) => game.end(id),
  leave: (id) => game.remove(id),
  ping: () => {},
};

function act(msg) {
  if (msg.action === 'join') {
    const p = game.join(msg.name);
    for (const [t, id] of tokens) if (id === p.id) tokens.delete(t);
    const token = crypto.randomBytes(16).toString('hex');
    tokens.set(token, p.id);
    lastSeen.set(p.id, Date.now());
    return { token };
  }
  const id = tokens.get(msg.token);
  if (!id || !game.player(id)) throw new GameError('You are no longer in this game. Join again.');
  if (!Object.hasOwn(ACTIONS, msg.action)) throw new GameError('Unknown action.');
  lastSeen.set(id, Date.now());
  ACTIONS[msg.action](id, msg);
  return {};
}

function handleApi(req, res) {
  const reply = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (d) => {
    body += d;
    if (body.length > 10000) req.destroy();
  });
  req.on('end', () => {
    let msg;
    try { msg = JSON.parse(body); } catch { /* handled below */ }
    if (!msg || typeof msg !== 'object') return reply(400, { error: 'Bad request.' });
    try {
      const result = act(msg);
      if (msg.action !== 'ping') broadcast();
      reply(200, result);
    } catch (e) {
      if (!(e instanceof GameError)) console.error(e);
      reply(e instanceof GameError ? 400 : 500, { error: e instanceof GameError ? e.message : 'Something broke on the server.' });
    }
  });
}

const server = http.createServer((req, res) => {
  const [pathname, query] = req.url.split('?', 2);
  if (req.method === 'POST' && pathname === '/api') return handleApi(req, res);
  if (req.method === 'GET' && pathname === '/events') return openStream(req, res, new URLSearchParams(query).get('token'));
  const file = req.method === 'GET' && Object.hasOwn(FILES, pathname) && FILES[pathname];
  if (!file) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' });
  fs.createReadStream(path.join(__dirname, 'public', file[0])).pipe(res);
});

// Keeps idle connections open through NAT and lets us notice dead ones.
setInterval(() => { for (const s of streams) s.res.write(': ping\n\n'); }, 15000).unref();

// Notice people who dropped out, and packs added while everyone is in the lobby.
function tick() {
  const now = Date.now();
  let changed = false;
  for (const p of [...game.players]) {
    const quiet = now - (lastSeen.get(p.id) || 0);
    if (p.online && quiet > STALE_MS) {
      // Their stream may look open for many minutes after a phone loses its network.
      for (const s of [...streams]) if (s.id === p.id) { streams.delete(s); s.res.destroy(); }
      p.online = false;
      changed = true;
      if (!streams.size) emptySince = now;
    }
    if (!p.online && !p.away && quiet > AWAY_MS) { game.setAway(p.id); changed = true; }
  }
  if (game.replaceMissingCzar(now, AWAY_MS)) changed = true;
  if (!streams.size && game.players.length && now - emptySince > EMPTY_MS) { game.toLobby(); changed = true; }
  if (streams.size && game.phase === 'lobby' && refreshPacks()) changed = true;
  if (changed) broadcast();
}
setInterval(tick, 2000).unref();

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Try: PORT=${PORT + 1} node server.js` : e.message);
  process.exit(1);
});
server.listen(PORT, () => {
  for (const p of game.packs) console.log(`Pack "${p.name}": ${p.white.length} white, ${p.black.length} black cards.`);
  if (!game.packs.length) console.log('No card packs found in the packs folder.');
  console.log(`On this computer: http://localhost${PORT === 80 ? '' : `:${PORT}`}`);
  for (const url of addresses()) console.log(`On your network:  ${url}`);
});
