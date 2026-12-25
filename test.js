'use strict';
// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { Game, GameError, parseBlack, HAND } = require('./game');

const white = Array.from({ length: 200 }, (_, i) => `w${i}`);
const black = parseBlack('One _.\nTwo _ and _.\nNo blanks?\nHaiku. [pick 3]\n1\n2\n3\n4\n5\n6');

function table(n, options) {
  const g = new Game([{ name: 'Test', white, black }]);
  const ps = Array.from({ length: n }, (_, i) => g.join(`p${i}`));
  ps.forEach((p) => { p.online = true; });
  g.setOptions(g.hostId, options || {});
  return g;
}
const others = (g) => g.present().filter((p) => p.id !== g.czarId);
const playAll = (g) => others(g).forEach((p) => g.play(p.id, p.hand.slice(0, g.card.pick)));
const revealAll = (g) => { while (g.revealed < g.subs.length) g.reveal(g.czarId); };

// Every white card must be in exactly one place.
function checkCards(g) {
  const live = g.phase === 'result' || g.phase === 'over' ? [] : g.subs.flatMap((s) => s.cards);
  const all = [...g.whiteDeck, ...g.whiteDiscard, ...g.players.flatMap((p) => p.hand), ...[...g.played.values()].flat(), ...live];
  assert.equal(all.length, white.length);
  assert.equal(new Set(all).size, white.length);
}

test('black card parsing', () => {
  assert.deepEqual(black.slice(0, 4).map((b) => b.pick), [1, 2, 1, 3]);
  assert.equal(black[3].text, 'Haiku.');
});

test('a full round', () => {
  const g = table(4);
  g.start(g.hostId);
  const czar = g.czarId;
  assert.throws(() => g.play(czar, []), GameError);
  playAll(g);
  assert.equal(g.phase, 'judge');
  assert.throws(() => g.pick(czar, 0), /Read all/);
  revealAll(g);
  const winner = g.subs[1].pid;
  g.pick(czar, 1);
  assert.equal(g.player(winner).score, 1);
  g.next(czar);
  assert.notEqual(g.czarId, czar);
  const extra = g.card.pick - 1;
  for (const p of others(g)) assert.equal(p.hand.length, HAND + extra);
  checkCards(g);
});

test('nobody can see who played what, or hidden answers', () => {
  const g = table(3);
  g.start(g.hostId);
  playAll(g);
  const ids = others(g).map((p) => p.id);
  const v = g.view(g.czarId);
  assert.deepEqual(v.subs, [null, null]);
  g.reveal(g.czarId);
  const text = JSON.stringify(g.view(null).subs);
  assert.ok(ids.every((id) => !text.includes(id)));
  assert.equal(g.view(null).me, null);
});

test('you can only play cards you hold, once each', () => {
  const g = table(3);
  g.start(g.hostId);
  const [a, b] = others(g);
  assert.throws(() => g.play(a.id, b.hand.slice(0, g.card.pick)), GameError);
  assert.throws(() => g.play(a.id, Array(g.card.pick + 1).fill(a.hand[0])), GameError);
  assert.throws(() => g.play(a.id, 'x'), GameError);
});

test('an away czar only loses the round once judging is stuck', () => {
  const g = table(4);
  g.start(g.hostId);
  const old = g.czarId;
  g.setAway(old);
  playAll(g);
  assert.equal(g.phase, 'judge');
  assert.equal(g.replaceMissingCzar(g.judgeSince + 1000, 60000), false);
  assert.equal(g.replaceMissingCzar(g.judgeSince + 61000, 60000), true);
  assert.equal(g.phase, 'play');
  assert.notEqual(g.czarId, old);
  checkCards(g);
});

test('everyone leaving and some coming back does not get stuck', () => {
  const g = table(3);
  g.start(g.hostId);
  const czar = g.czarId;
  g.players.map((p) => p.id).forEach((id) => g.setAway(id));
  g.players.filter((p) => p.id !== czar).forEach((p) => g.setPresent(p.id));
  playAll(g);
  assert.equal(g.replaceMissingCzar(Date.now() + 61000, 60000), true);
  assert.equal(g.phase, 'play');
});

test('a seat can be reclaimed by name only once its owner is away', () => {
  const g = table(3);
  g.start(g.hostId);
  const p = g.players[1];
  p.online = false;
  assert.throws(() => g.join('P1'), /taken/);
  g.setAway(p.id);
  assert.equal(g.join(' p1 '), p);
  assert.equal(p.away, false);
});

test('packs combine without repeats and can be switched off', () => {
  const g = table(3);
  g.packs = [{ name: 'A', white, black }, { name: 'B', white: ['W1!', 'new'], black: [] }];
  assert.equal(g.cardsInPlay().white.length, 201);
  g.setOptions(g.hostId, { pack: 'A', on: false });
  assert.throws(() => g.start(g.hostId), /Not enough cards/);
  g.setOptions(g.hostId, { pack: 'A', on: true });
  g.start(g.hostId);
  assert.equal(g.phase, 'play');
});

test('swapping cards costs a point', () => {
  const g = table(3);
  g.start(g.hostId);
  const p = others(g)[0];
  assert.throws(() => g.trade(p.id, [p.hand[0]]), /point/);
  p.score = 1;
  const before = [...p.hand];
  g.trade(p.id, before.slice(0, 4));
  assert.equal(p.score, 0);
  assert.equal(p.hand.length, before.length);
  assert.equal(p.hand.filter((c) => before.includes(c)).length, before.length - 4);
  checkCards(g);
});

test('hundreds of random games with people joining, leaving and dropping', () => {
  const r = (n) => Math.floor(Math.random() * n);
  for (let run = 0; run < 300; run++) {
    const g = table(3 + r(6), { rando: run % 2 === 0, target: 3 + r(5), extraDraw: run % 3 !== 0 });
    g.start(g.hostId);
    let late = 0;
    for (let step = 0; step < 400 && g.phase !== 'over' && g.phase !== 'lobby'; step++) {
      const roll = r(40);
      const anyone = g.players[r(g.players.length)];
      g.replaceMissingCzar(Date.now() + 1e6, 60000);
      if (roll === 0) g.setAway(anyone.id);
      else if (roll === 1 && g.players.length > 3) g.remove(anyone.id);
      else if (roll === 2 && g.players.length < 12) g.join(`late${late++}`);
      else if (roll === 3) g.players.filter((p) => p.away).forEach((p) => g.setPresent(p.id));
      else if (g.phase === 'play') {
        const w = g.waitingFor();
        if (w.length) { const p = w[r(w.length)]; g.play(p.id, p.hand.slice(-g.card.pick)); }
        else g.players.forEach((p) => g.setPresent(p.id));
      } else if (g.phase === 'judge') {
        if (g.revealed < g.subs.length) g.reveal(g.czarId);
        else g.pick(g.czarId, r(g.subs.length));
      } else if (g.phase === 'result') {
        if (g.hostId) g.next(g.hostId); else g.players.forEach((p) => g.setPresent(p.id));
      }
      if (g.phase !== 'lobby') { checkCards(g); assert.ok(g.player(g.czarId)); }
      g.players.forEach((p) => g.view(p.id));
    }
  }
});
