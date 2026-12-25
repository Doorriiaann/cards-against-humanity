'use strict';
// Game rules only: no networking in here. server.js turns requests into calls on Game.

const crypto = require('crypto');

const HAND = 10;
const MAX_PLAYERS = 20;
const RANDO = 'rando';

class GameError extends Error {}
const fail = (msg) => { throw new GameError(msg); };

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function parseLines(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== '#' && !l.startsWith('# '));
}

const parseWhite = (text) => parseLines(text);

function parseBlack(text) {
  return parseLines(text).map((line) => {
    const tag = line.match(/\s*\[pick ([1-3])\]$/i);
    const body = (tag ? line.slice(0, tag.index) : line).replace(/_+/g, '_');
    const blanks = body.split('_').length - 1;
    return { text: body, pick: Math.min(3, Math.max(1, blanks, tag ? Number(tag[1]) : 0)) };
  });
}

class Game {
  // packs: [{ name, white: [text], black: [{ text, pick }] }]
  constructor(packs) {
    this.packs = packs;
    this.off = new Set(); // names of packs the host switched off
    this.players = [];
    this.options = { target: 7, rando: false, extraDraw: true };
    this.hostId = null;
    this.toLobby();
  }

  toLobby() {
    this.phase = 'lobby';
    this.players = this.players.filter((p) => !p.away);
    for (const p of this.players) { p.hand = []; p.score = 0; }
    this.randoScore = 0;
    this.round = 0;
    this.czarId = null;
    this.card = null;
    this.played = new Map(); // player id -> white card ids, while people are choosing
    this.subs = []; // shuffled plays, while the czar is judging
    this.revealed = 0;
    this.winner = null;
    this.judgeSince = 0;
    this.fixHost();
  }

  // The cards in play, without the repeats that different editions share.
  cardsInPlay() {
    const seen = new Set();
    const fresh = (kind, text) => {
      const key = `${kind}${text.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '')}`;
      return !seen.has(key) && seen.add(key);
    };
    const on = this.packs.filter((p) => !this.off.has(p.name));
    return {
      white: on.flatMap((p) => p.white).filter((t) => fresh('w', t)),
      black: on.flatMap((p) => p.black).filter((c) => fresh('b', c.text)),
    };
  }

  // ---- players ----

  player(id) { return this.players.find((p) => p.id === id); }
  present() { return this.players.filter((p) => !p.away); }

  fixHost() {
    const host = this.player(this.hostId);
    if (!host || host.away) this.hostId = (this.present()[0] || { id: null }).id;
  }

  join(rawName) {
    const name = String(rawName || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!name) fail('Type a name first.');
    const same = this.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (same) {
      // Someone who lost their session gets their seat, hand and score back by name, but
      // only once they are marked away, so nobody can grab the hand of a locked phone.
      if (!same.away) fail('That name is taken. If it’s yours, try again in a minute.');
      this.setPresent(same.id);
      return same;
    }
    if (this.players.length >= MAX_PLAYERS) fail(`The game is full (${MAX_PLAYERS} players).`);
    const p = { id: crypto.randomUUID(), name, score: 0, hand: [], online: false, away: false };
    this.players.push(p);
    this.fixHost();
    if (this.phase !== 'lobby' && this.phase !== 'over') {
      this.deal(p, HAND + (this.phase === 'play' ? this.extraCards() : 0));
    }
    return p;
  }

  setPresent(id) {
    const p = this.player(id);
    if (!p) return;
    // Coming back to an empty table: give the czar time to come back too.
    if (!this.present().length) this.judgeSince = Date.now();
    p.away = false;
    this.fixHost();
  }

  // Someone has been disconnected for a while: stop waiting for them, keep their seat.
  setAway(id) {
    const p = this.player(id);
    if (!p || p.away) return;
    if (this.phase === 'lobby') return this.remove(id);
    p.away = true;
    this.fixHost();
    this.checkAllPlayed();
  }

  // An away czar only holds things up once there is something to judge.
  // Returns true if the round was handed to someone else.
  replaceMissingCzar(now, patience) {
    const czar = this.player(this.czarId);
    if (this.phase !== 'judge' || !czar || !czar.away || !this.present().length) return false;
    if (now - this.judgeSince < patience) return false;
    this.abandonRound();
    this.startRound();
    return true;
  }

  remove(id) {
    const p = this.player(id);
    if (!p) return;
    const midRound = this.phase === 'play' || this.phase === 'judge';
    const wasCzar = id === this.czarId;
    if (wasCzar && midRound) this.abandonRound();
    // Keep the turn order: the seat before the leaver becomes the reference point.
    if (wasCzar) {
      const i = this.players.indexOf(p);
      this.czarId = (this.players[(i - 1 + this.players.length) % this.players.length] || {}).id;
    }
    if (this.played.has(id)) {
      this.whiteDiscard.push(...this.played.get(id));
      this.played.delete(id);
    }
    if (p.hand.length) this.whiteDiscard.push(...p.hand);
    this.players = this.players.filter((q) => q !== p);
    this.fixHost();
    if (!this.players.length) return this.toLobby();
    if (wasCzar && midRound) this.startRound();
    else this.checkAllPlayed();
  }

  // ---- cards ----

  drawWhite() {
    if (!this.whiteDeck.length) this.whiteDeck = shuffle(this.whiteDiscard.splice(0));
    return this.whiteDeck.pop();
  }

  deal(p, size) {
    while (p.hand.length < size) {
      const c = this.drawWhite();
      if (c === undefined) return;
      p.hand.push(c);
    }
  }

  extraCards() { return this.options.extraDraw ? this.card.pick - 1 : 0; }

  // Check a list of card ids really is `count` different cards from this hand.
  checkCards(p, cards, count) {
    if (!Array.isArray(cards) || new Set(cards).size !== cards.length) fail('Pick your cards again.');
    if (!cards.every((c) => p.hand.includes(c))) fail('Those cards are not in your hand.');
    if (count && cards.length !== count) fail(`Pick ${count} card${count > 1 ? 's' : ''}.`);
  }

  // ---- rounds ----

  requireHost(id) { if (id !== this.hostId) fail('Only the host can do that.'); }

  setOptions(id, o) {
    this.requireHost(id);
    if (this.phase !== 'lobby') fail('Settings can only change before the game starts.');
    if (Number.isInteger(o.target) && o.target >= 1 && o.target <= 50) this.options.target = o.target;
    for (const k of ['rando', 'extraDraw']) if (typeof o[k] === 'boolean') this.options[k] = o[k];
    if (this.packs.some((p) => p.name === o.pack)) {
      if (o.on) this.off.delete(o.pack); else this.off.add(o.pack);
    }
  }

  minPlayers() { return this.options.rando ? 2 : 3; }

  start(id) {
    this.requireHost(id);
    if (this.phase !== 'lobby') fail('The game has already started.');
    if (this.present().length < this.minPlayers()) fail(`You need at least ${this.minPlayers()} players.`);
    const { white, black } = this.cardsInPlay();
    if (black.length < 10 || white.length < Math.max(50, this.players.length * 15)) fail('Not enough cards. Switch on another pack.');
    this.white = white;
    this.black = black;
    this.whiteDeck = shuffle(this.white.map((_, i) => i));
    this.whiteDiscard = [];
    this.blackDeck = shuffle(this.black.map((_, i) => i));
    this.czarId = this.players[crypto.randomInt(this.players.length)].id;
    this.startRound();
  }

  startRound() {
    const n = this.players.length;
    const from = this.players.findIndex((p) => p.id === this.czarId);
    for (let k = 1; k <= n; k++) {
      const p = this.players[(from + k) % n];
      if (!p.away) { this.czarId = p.id; break; }
    }
    if (!this.blackDeck.length) this.blackDeck = shuffle(this.black.map((_, i) => i));
    this.card = this.black[this.blackDeck.pop()];
    this.round++;
    this.phase = 'play';
    this.played = new Map();
    this.subs = [];
    this.revealed = 0;
    this.winner = null;
    for (const p of this.players) this.deal(p, HAND + (p.id === this.czarId ? 0 : this.extraCards()));
    if (this.options.rando) {
      const cards = [];
      for (let i = 0; i < this.card.pick; i++) {
        const c = this.drawWhite();
        if (c !== undefined) cards.push(c);
      }
      if (cards.length === this.card.pick) this.played.set(RANDO, cards);
    }
  }

  // Throw the round away and give everyone their cards back.
  abandonRound() {
    const plays = this.phase === 'judge' ? this.subs.map((s) => [s.pid, s.cards]) : [...this.played];
    for (const [pid, cards] of plays) {
      const p = this.player(pid);
      if (p) p.hand.push(...cards);
      else this.whiteDiscard.push(...cards);
    }
    this.played = new Map();
    this.subs = [];
  }

  play(id, cards) {
    const p = this.player(id);
    if (this.phase !== 'play') fail('This round is already being judged.');
    if (id === this.czarId) fail('The Card Czar does not play this round.');
    if (this.played.has(id)) fail('You already played.');
    this.checkCards(p, cards, this.card.pick);
    p.hand = p.hand.filter((c) => !cards.includes(c));
    this.played.set(id, [...cards]);
    this.checkAllPlayed();
  }

  waitingFor() {
    if (this.phase !== 'play') return [];
    return this.present().filter((p) => p.id !== this.czarId && !this.played.has(p.id));
  }

  checkAllPlayed() {
    if (this.phase !== 'play' || this.waitingFor().length) return;
    if (![...this.played.keys()].some((pid) => pid !== RANDO)) return;
    this.subs = shuffle([...this.played].map(([pid, cards]) => ({
      pid, cards, name: pid === RANDO ? 'Rando Cardrissian' : this.player(pid).name,
    })));
    this.played = new Map();
    this.revealed = 0;
    this.phase = 'judge';
    this.judgeSince = Date.now();
  }

  reveal(id) {
    if (this.phase !== 'judge' || id !== this.czarId) fail('Only the Card Czar can do that.');
    if (this.revealed < this.subs.length) this.revealed++;
  }

  pick(id, index) {
    if (this.phase !== 'judge' || id !== this.czarId) fail('Only the Card Czar can do that.');
    if (this.revealed < this.subs.length) fail('Read all the answers first.');
    const sub = this.subs[index];
    if (!Number.isInteger(index) || !sub) fail('Pick one of the answers.');
    let score = 0;
    if (sub.pid === RANDO) score = ++this.randoScore;
    else if (this.player(sub.pid)) score = ++this.player(sub.pid).score;
    this.winner = { index, pid: sub.pid, name: sub.name };
    for (const s of this.subs) this.whiteDiscard.push(...s.cards);
    this.phase = score >= this.options.target ? 'over' : 'result';
  }

  next(id) {
    if (this.phase !== 'result') fail('The round is not finished yet.');
    if (id !== this.czarId && id !== this.hostId) fail('Wait for the Card Czar.');
    this.startRound();
  }

  skip(id) {
    this.requireHost(id);
    if (this.phase !== 'play' && this.phase !== 'judge') fail('There is no round to skip.');
    this.abandonRound();
    this.startRound();
  }

  kick(id, target) {
    this.requireHost(id);
    if (id === target) fail('You cannot remove yourself.');
    this.remove(target);
  }

  end(id) {
    this.requireHost(id);
    this.toLobby();
  }

  // "Rebooting the Universe": pay a point to swap any number of cards.
  trade(id, cards) {
    const p = this.player(id);
    if (this.phase !== 'play' || this.played.has(id)) fail('You can only swap cards before you play.');
    if (p.score < 1) fail('You need a point to spend.');
    this.checkCards(p, cards);
    if (!cards.length) fail('Pick the cards to swap.');
    const size = p.hand.length;
    p.hand = p.hand.filter((c) => !cards.includes(c));
    this.deal(p, size);
    this.whiteDiscard.push(...cards);
    p.score--;
  }

  // ---- what one person is allowed to see (id is null for a shared screen) ----

  view(id) {
    const me = this.player(id);
    const text = (c) => this.white[c];
    const judged = this.phase === 'result' || this.phase === 'over';
    const waiting = new Set(this.waitingFor().map((p) => p.id));
    return {
      phase: this.phase,
      round: this.round,
      options: this.options,
      minPlayers: this.minPlayers(),
      packs: this.phase === 'lobby'
        ? this.packs.map((p) => ({ name: p.name, white: p.white.length, black: p.black.length, on: !this.off.has(p.name) }))
        : [],
      players: this.players.map((p) => ({
        id: p.id, name: p.name, score: p.score, away: p.away, online: p.online,
        host: p.id === this.hostId, czar: p.id === this.czarId, waiting: waiting.has(p.id),
      })),
      randoScore: this.options.rando ? this.randoScore : null,
      black: this.card,
      subs: this.subs.map((s, i) => (i < this.revealed || judged ? s.cards.map(text) : null)),
      subSize: this.card ? this.card.pick : 0,
      winner: judged ? this.winner : null,
      me: me ? {
        id: me.id,
        host: me.id === this.hostId,
        czar: me.id === this.czarId,
        played: this.played.has(me.id),
        score: me.score,
        hand: me.hand.map((c) => ({ id: c, text: text(c) })),
      } : null,
    };
  }
}

module.exports = { Game, GameError, parseWhite, parseBlack, HAND };
