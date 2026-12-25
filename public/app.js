'use strict';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

// Kept on the phone, so closing the browser does not lose your seat.
let token = localStorage.getItem('token');
let watching = sessionStorage.getItem('watch') === '1';
let source = null;
let state = null;
let offline = false;
let busy = false;

let selected = []; // hand card ids, in play order
let swapping = false; // choosing cards to trade for a point
let viewed = null; // which revealed answer this person tapped
let lastKey = ''; // round + phase, to notice when a new step starts
let menuOpen = false;

// h('div.cls', { onclick }, ...children): text always goes in as text, never as HTML.
function h(tag, props, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name);
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.textContent = ''; }, 3500);
}

async function send(action, data) {
  if (busy) return null;
  busy = true;
  // Without a limit, a request lost to bad Wi-Fi would leave every button dead.
  const gaveUp = new AbortController();
  const timer = setTimeout(() => gaveUp.abort(), 8000);
  try {
    const res = await fetch('/api', { method: 'POST', signal: gaveUp.signal, body: JSON.stringify({ token, action, ...data }) });
    const body = await res.json();
    if (!res.ok) { toast(body.error); return null; }
    return body;
  } catch {
    toast('Can’t reach the game. Check your connection.');
    return null;
  } finally {
    clearTimeout(timer);
    busy = false;
  }
}

function connect() {
  if (source) source.close();
  source = new EventSource('/events' + (token ? `?token=${token}` : ''));
  source.addEventListener('state', (e) => { offline = false; state = JSON.parse(e.data); update(); });
  source.addEventListener('gone', () => {
    const wasPlaying = Boolean(state);
    quit();
    if (wasPlaying) toast('You’re no longer in the game. Join again.');
  });
  source.onerror = () => {
    if (!offline) { offline = true; update(); }
    // Browsers give up for good after some errors (e.g. a proxy's 502), so retry ourselves.
    if (source && source.readyState === EventSource.CLOSED) setTimeout(() => { if (token || watching) connect(); }, 2000);
  };
}

function quit() {
  if (source) source.close();
  source = null; token = null; state = null; watching = false; offline = false;
  sessionStorage.removeItem('watch');
  localStorage.removeItem('token');
  render();
}

// Phones freeze background tabs; reconnect as soon as they come back.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (token || watching)) connect();
});

// Tells the server this phone is still here.
setInterval(() => {
  if (token && state) fetch('/api', { method: 'POST', body: JSON.stringify({ token, action: 'ping' }) }).catch(() => {});
}, 20000);

// Redrawing while a finger is down would swallow the tap, so wait for it to lift.
let pressing = false;
let waiting = false;
function update() {
  if (pressing) waiting = true;
  else render();
}
document.addEventListener('pointerdown', () => { pressing = true; });
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => setTimeout(() => {
    pressing = false;
    if (waiting) { waiting = false; render(); }
  }, 0));
}

// ---------- pieces ----------

function names(list) {
  const n = list.map((p) => p.name);
  return n.length < 2 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

function blackCard(black, answers = []) {
  const left = [...answers];
  const parts = black.text.split('_');
  const body = h('div');
  parts.forEach((part, i) => {
    body.append(part);
    if (i === parts.length - 1) return;
    // Drop the answer's own full stop when it lands mid-sentence.
    if (left.length) body.append(h('span.fill', null, left.shift().replace(/([^.])\.$/, '$1')));
    else body.append(h('span.blank', { role: 'img', ariaLabel: 'blank' }));
  });
  for (const a of left) body.append(h('div.answer', null, h('span.fill', null, a)));
  return h('div.card.black', null, body,
    h('div.foot', null, h('span', null, 'Cards Against Humanity'), black.pick > 1 && h('span', null, `PICK ${black.pick}`)));
}

function scores() {
  const s = state;
  return h('ul.scores', { ariaLabel: `Scores, first to ${s.options.target}` },
    s.players.map((p) => h('li' + (s.me && p.id === s.me.id ? '.me' : '') + (p.away ? '.away' : ''), null,
      p.name, ' ', h('b', null, p.score), p.czar && h('span.tag', null, 'Czar'))),
    s.randoScore !== null && h('li', null, 'Rando ', h('b', null, s.randoScore)),
    h('li.muted', null, `First to ${s.options.target}`));
}

const status = (main, sub) => h('p.status', null, main, sub && h('small', null, sub));

const credit = () => h('p.credit', null,
  'Cards from ', h('a', { href: 'https://www.cardsagainsthumanity.com' }, 'Cards Against Humanity'),
  ', used under ', h('a', { href: 'https://creativecommons.org/licenses/by-nc-sa/2.0/' }, 'CC BY-NC-SA 2.0'),
  '. Not made or endorsed by them.');

function menu() {
  if (!state.me) return h('button.link', { onclick: quit }, 'Stop watching');
  const midRound = state.phase === 'play' || state.phase === 'judge';
  const confirmed = (text, fn) => () => { if (confirm(text)) fn(); };
  const leave = confirmed('Leave the game? You lose your points.', async () => { if (await send('leave')) quit(); });
  const m = h('details.menu', { open: menuOpen, ontoggle: (e) => { menuOpen = e.target.open; } },
    h('summary', null, 'Game menu'),
    h('div.row', null,
      state.me.host && midRound && h('button.link', { onclick: confirmed('Skip this round? Everyone gets their cards back.', () => send('skip')) }, 'Skip round'),
      state.me.host && h('button.link', { onclick: confirmed('End the game and go back to the lobby?', () => send('end')) }, 'End game'),
      state.me.host && state.players.filter((p) => p.id !== state.me.id).map((p) =>
        h('button.link', { onclick: confirmed(`Remove ${p.name}?`, () => send('kick', { player: p.id })) }, `Remove ${p.name}`)),
      h('button.link', { onclick: leave }, 'Leave game')),
    h('p.muted', null, `Joining late? ${location.host}`));
  return m;
}

const bar = (...buttons) => h('div.bar', null, buttons);

// ---------- screens ----------

function joinScreen() {
  const input = h('input', {
    id: 'name', maxLength: 20, autocomplete: 'nickname', enterKeyHint: 'go', value: localStorage.getItem('name') || '',
  });
  const submit = async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) { toast('Type a name first.'); input.focus(); return; }
    const res = await send('join', { name });
    if (!res) return;
    token = res.token;
    localStorage.setItem('token', token);
    localStorage.setItem('name', name);
    connect();
  };
  return h('div.join', null,
    h('h1.title', null, 'Cards', h('br'), 'Against', h('br'), 'Humanity'),
    h('form', { onsubmit: submit },
      h('label', { htmlFor: 'name' }, 'Your name'), input,
      h('button.btn', { type: 'submit' }, 'Join game')),
    h('button.link', { onclick: () => { watching = true; sessionStorage.setItem('watch', '1'); connect(); } },
      'Just show the table on this screen'),
    credit());
}

function lobby() {
  const { me, players, options, urls, minPlayers, packs } = state;
  const host = me && me.host;
  const set = (o) => send('options', { options: o });
  const check = (key, label, note) => h('label.opt', null,
    h('span', null, label, h('small', null, note)),
    h('input', { id: key, type: 'checkbox', checked: options[key], disabled: !host, onchange: (e) => set({ [key]: e.target.checked }) }));
  const missing = minPlayers - players.length;
  const waitText = missing > 0 ? `Need ${missing} more player${missing > 1 ? 's' : ''}` : null;
  const hostPlayer = players.find((p) => p.host);

  // The address that got this person here works for others too, unless it is "localhost".
  const local = /^(localhost|127\.|\[::1\])/.test(location.host);
  const list = local && urls.length ? urls : [location.origin];

  return h('div', null, h('div.lobby', null,
    h('section.urls', null, h('h2', null, 'Join from your phone'),
      list.map((u) => h('strong', null, u.replace(/^https?:\/\//, '')))),
    h('section', null, h('h2', null, `Players (${players.length})`),
      players.length ? h('ul.people', null, players.map((p) => h('li', null,
        h('span', null, p.name, me && p.id === me.id && h('span.muted', null, ' (you)')),
        p.host ? h('span.muted', null, 'Host')
          : host && h('button.link', { onclick: () => send('kick', { player: p.id }) }, 'Remove'))))
        : h('p.muted', null, 'Nobody yet.')),
    h('section', null, h('h2', null, 'Rules'),
      h('label.opt', null, h('span', null, 'Points to win'),
        h('select', { id: 'target', disabled: !host, onchange: (e) => set({ target: Number(e.target.value) }) },
          [3, 5, 7, 10, 15, 20].map((n) => h('option', { value: n, selected: n === options.target }, n)))),
      check('rando', 'Rando Cardrissian', 'An imaginary player plays a random card every round.'),
      check('extraDraw', 'Packing Heat', 'Draw extra cards before a Pick 2 or Pick 3.')),
    h('section', null, h('h2', null, 'Card packs'),
      packs.map((p, i) => h('label.opt', null,
        h('span', null, p.name, h('small', null, `${p.white} white, ${p.black} black`)),
        h('input', { id: `pack${i}`, type: 'checkbox', checked: p.on, disabled: !host, onchange: (e) => set({ pack: p.name, on: e.target.checked }) }))),
      !packs.length && h('p.muted', null, 'No packs installed.'))),
  h('button.link', { onclick: async () => { if (!me) quit(); else if (await send('leave')) quit(); } }, me ? 'Leave' : 'Stop watching'),
  credit(),
  host ? bar(h('button.btn', { id: 'main', disabled: missing > 0, onclick: () => send('start') }, waitText || 'Start game'))
    : me && bar(h('button.btn', { disabled: true }, waitText || `Waiting for ${hostPlayer ? hostPlayer.name : 'the host'} to start`)));
}

function playScreen() {
  const { me, black, players } = state;
  const czar = players.find((p) => p.czar);
  const waiting = players.filter((p) => p.waiting);
  const waitText = waiting.length ? `Waiting for ${names(waiting)}.` : 'Waiting for players to come back.';
  const choosing = me && !me.czar && !me.played;
  if (!choosing) { selected = []; swapping = false; }
  selected = selected.filter((id) => me.hand.some((c) => c.id === id));

  const toggle = (id) => {
    if (selected.includes(id)) selected = selected.filter((x) => x !== id);
    else if (swapping || selected.length < black.pick) selected.push(id);
    else if (black.pick === 1) selected = [id];
    else { toast(`Only ${black.pick} cards. Tap one to take it back.`); return; }
    render();
  };
  const textOf = (id) => me.hand.find((c) => c.id === id).text;

  let line;
  if (!me) line = status(`${czar.name} is the Card Czar`, waitText);
  else if (me.czar) line = status('You’re the Card Czar', `Read the black card out loud. ${waitText}`);
  else if (me.played) line = status('Card played', waitText);
  else if (swapping) line = status('Pick the cards to swap', 'It costs you one point.');
  else line = status(black.pick > 1 ? `Pick ${black.pick} cards, in order` : 'Pick your card', `${czar.name} is the Card Czar.`);

  const hand = me && h('div.grid', null, me.hand.map((c) => {
    const at = selected.indexOf(c.id);
    return h('button.card.white' + (at >= 0 ? '.sel' : ''), {
      id: `c${c.id}`, disabled: !choosing, ariaPressed: String(at >= 0), onclick: () => toggle(c.id),
    }, h('span', null, c.text), at >= 0 && (swapping || black.pick > 1) && h('span.order', null, swapping ? '✕' : at + 1));
  }));

  let actions = null;
  if (choosing && swapping) {
    actions = bar(
      h('button.btn.plain', { onclick: () => { swapping = false; selected = []; render(); } }, 'Cancel'),
      h('button.btn', {
        id: 'main', disabled: !selected.length,
        onclick: async () => { if (await send('trade', { cards: selected })) { swapping = false; selected = []; render(); } },
      }, `Swap ${selected.length || ''} card${selected.length === 1 ? '' : 's'}`.replace('  ', ' ')));
  } else if (choosing) {
    actions = bar(
      me.score > 0 && h('button.btn.plain', { onclick: () => { swapping = true; selected = []; render(); } }, 'Swap cards'),
      h('button.btn', { id: 'main', disabled: selected.length !== black.pick, onclick: () => send('play', { cards: selected }) },
        black.pick > 1 ? 'Play cards' : 'Play card'));
  }

  return h('div', null, scores(), h('div.table', null,
    h('div.left', null, blackCard(black, choosing && !swapping ? selected.map(textOf) : []), line),
    hand || h('div')), menu(), credit(), actions);
}

function judgeScreen() {
  const { me, black, players, subs, winner, phase } = state;
  const czar = players.find((p) => p.czar);
  const isCzar = me && me.czar;
  const doing = (what) => (czar.away ? `${czar.name} has gone missing` : `${czar.name} is ${what}`);
  const shown = subs.filter(Boolean).length;
  const all = shown === subs.length;
  const done = Boolean(winner);
  if (viewed !== null && !subs[viewed]) viewed = null;
  const focus = viewed !== null ? viewed : done ? winner.index : shown - 1;

  let line;
  if (done) {
    const won = me && winner.pid === me.id;
    if (phase === 'over') line = status(won ? 'You win the game!' : `${winner.name} wins the game!`, winner.pid === 'rando' ? 'Everyone goes home in a state of everlasting shame.' : null);
    else line = status(won ? 'You win the round!' : `${winner.name} wins the round`, null);
  } else if (isCzar) {
    line = all ? status('Pick the funniest', 'Tap an answer to read it again.') : status(`Read them out loud (${shown} of ${subs.length})`, null);
  } else {
    line = status(doing(all ? 'choosing' : 'reading the answers'),
      czar.away ? 'If they don’t come back in a minute, a new round starts.' : `${shown} of ${subs.length} read.`);
  }

  const grid = h('div.grid', null, subs.map((cards, i) => (cards
    ? h('button.card.white' + (done ? (i === winner.index ? '.winner' : '') : (i === focus ? '.sel' : '')), {
      id: `s${i}`, ariaPressed: String(i === focus), onclick: () => { viewed = i; render(); },
    }, cards.map((t) => h('span', null, t)))
    : h('div.card.white.back', null, h('span', null, 'Cards Against Humanity')))));

  let actions = null;
  if (phase === 'over') {
    if (me && me.host) actions = bar(h('button.btn', { id: 'main', onclick: () => send('end') }, 'Play again'));
  } else if (done) {
    if (me && (me.czar || me.host)) actions = bar(h('button.btn', { id: 'main', onclick: () => send('next') }, 'Next round'));
  } else if (isCzar && !all) {
    actions = bar(h('button.btn', { id: 'main', onclick: () => { viewed = null; send('reveal'); } }, shown ? 'Next answer' : 'Read the first answer'));
  } else if (isCzar) {
    actions = bar(h('button.btn', { id: 'main', disabled: viewed === null, onclick: () => send('pick', { index: viewed }) },
      viewed === null ? 'Tap the winner' : 'This one wins'));
  }

  return h('div', null, scores(), h('div.table', null,
    h('div.left', null, blackCard(black, focus >= 0 ? subs[focus] : []), line), grid), menu(), credit(), actions);
}

function render() {
  const focused = document.activeElement && document.activeElement.id;
  document.body.classList.toggle('watch', Boolean(state && !state.me));
  if (offline) toastEl.textContent = 'Reconnecting…';
  else if (toastEl.textContent === 'Reconnecting…') toastEl.textContent = '';

  let screen;
  if (!token && !watching) screen = joinScreen();
  else if (!state) screen = h('p.status', null, 'Connecting…');
  else {
    const step = state.phase === 'over' ? 'result' : state.phase;
    const key = `${state.round}/${step}`;
    if (key !== lastKey) {
      lastKey = key; selected = []; swapping = false; viewed = null;
      window.scrollTo(0, 0);
    }
    if (state.phase === 'lobby') screen = lobby();
    else if (state.phase === 'play') screen = playScreen();
    else screen = judgeScreen();
  }
  const y = window.scrollY;
  app.replaceChildren(screen);
  window.scrollTo(0, y);
  if (focused) {
    const el = document.getElementById(focused);
    if (el) el.focus({ preventScroll: true });
  }
}

render();
if (token || watching) connect();
