import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { start } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(new URL('../account.js', import.meta.url), 'utf8')));
const game = (score, own = '') => ({ players: [{ name: 'Jo', score }], turn: 0, own });

// The pages of one test mustn't save during the next.
const later = setTimeout, waiting = [];
globalThis.setTimeout = (...args) => { const t = later(...args); waiting.push(t); return t };

function phone() {
  waiting.splice(0).forEach(clearTimeout);
  const base = game(3), user = { account: 'ana', name: 'Ana', email: 'ana@example.com' };
  const server = { ...user, rev: 1, data: base }, ids = new Set();
  const store = new Map([
    ['forehead', JSON.stringify(base)],
    ['quizhead-account', JSON.stringify({ on: true, ...user, rev: 1, base, pending: null })],
  ]);
  globalThis.localStorage = { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) };
  globalThis.fetch = async () => { throw new TypeError('offline') };
  let online, finish;
  const ui = { savestate: { set textContent(s) {
    if (s.startsWith('Everything is saved') || s.startsWith('Not saved yet')) finish(s);
  } } };
  globalThis.document = { getElementById: k => ui[k] ??= {}, addEventListener() {} };
  globalThis.addEventListener = (k, f) => { if (k === 'online') online = f };
  globalThis.location = { hash: '' };
  const run = f => new Promise(resolve => { finish = resolve; f() });
  const saved = () => JSON.parse(store.get('forehead'));
  async function open() {
    let data = saved(), account;
    const write = next => {
      data = next;
      localStorage.setItem('forehead', JSON.stringify(data));
      account.changed();
    };
    const tab = { idle: true, read: () => { const { players, turn, own } = saved(); return { players, turn, own } }, edit: fields => write({ ...saved(), ...fields }) };
    await run(() => { account = start({ read: tab.read, write, idle: () => tab.idle }) });
    tab.sync = online;
    tab.blur = account.idle;
    return tab;
  }
  function commit({ id, data, rev }) {
    if (rev !== server.rev) return Response.json({ behind: true }, { status: 409 });
    ids.add(id);
    server.data = data;
    return Response.json({ rev: ++server.rev });
  }
  async function send(path, opts) {
    const body = JSON.parse(opts.body);
    if (path === '/api/load') return Response.json({ ...server, applied: ids.has(body.id) });
    return commit(body);
  }
  return { open, run, saved, server, send, commit };
}

test('editing own words in a busy tab keeps the round another tab just uploaded', async () => {
  const { open, run, saved, server, send } = phone();
  const player = await open(), editor = await open();
  player.edit(game(5));
  editor.idle = false; // The own words field has focus, so game.write must wait.
  globalThis.fetch = send;
  await run(player.sync);
  assert.deepEqual(server.data, game(5));
  await run(editor.sync);
  editor.edit({ own: 'penguin' });
  editor.idle = true;
  await run(editor.blur);
  assert.deepEqual(server.data, game(5, 'penguin'));
  assert.deepEqual(editor.read(), server.data);
  assert.deepEqual(saved(), server.data);
  await run(editor.sync);
  assert.equal(server.rev, 3);
});

test('offline edits in another tab do not erase an unuploaded round', async () => {
  const { open, run, saved, server, send } = phone();
  const player = await open(), editor = await open();
  player.edit(game(5));
  editor.edit({ own: 'penguin' });
  const offline = saved();
  globalThis.fetch = send;
  await run(player.sync);
  await run(editor.sync);
  assert.deepEqual(server.data, game(5, 'penguin'));
  assert.deepEqual(offline, server.data);
  assert.deepEqual(player.read(), server.data);
  assert.deepEqual(editor.read(), server.data);
  const rev = server.rev;
  await run(player.sync);
  await run(editor.sync);
  assert.equal(server.rev, rev);
});

test('a corrected offline game syncs on reconnect even if an earlier save exceeded the limit', async () => {
  const { open, run, server, send } = phone();
  const tab = await open();
  const offline = globalThis.fetch;
  const online = (path, opts) => JSON.parse(opts.body).data?.players.length > 200
    ? Response.json({ error: 'bad players' }, { status: 400 }) : send(path, opts);
  globalThis.fetch = online;
  const others = Array.from({ length: 199 }, (_, i) => ({ name: 'P' + i, score: 0 }));
  const players = [...game(3).players, ...others];
  tab.edit({ players });
  await run(tab.sync);
  assert.equal(server.data.players.length, 200);
  // The server cannot reject player 201 until we have a connection.
  globalThis.fetch = (path, opts) => path === '/api/save' ? offline() : send(path, opts);
  tab.edit({ players: [...players, { name: 'Extra', score: 0 }] });
  assert.match(await run(tab.sync), /^Not saved yet/);
  // Remove the extra player and play a round while still offline.
  globalThis.fetch = offline;
  tab.edit({ players: [...game(5).players, ...others], turn: 1 });
  await run(tab.sync);
  globalThis.fetch = online;
  await run(tab.sync);
  assert.equal(server.data.players[0].score, 5);
  assert.deepEqual(server.data, tab.read());
});

test('a late save and an own words edit count one offline round only once', async () => {
  const { open, run, server, send, commit } = phone();
  const player = await open();
  player.edit(game(5));
  const editor = await open(); // Both tabs now see the same five points.
  let delayed, applied = false;
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/load') {
      const reply = await send(path, opts);
      // The first request reaches the server after this load but before the next save.
      if (delayed && !applied) applied = commit(delayed).ok;
      return reply;
    }
    if (!delayed) {
      delayed = JSON.parse(opts.body);
      throw new TypeError('lost connection while saving');
    }
    return send(path, opts);
  };
  await run(player.sync);
  assert.deepEqual(delayed.data, game(5));
  editor.edit({ own: 'penguin' });
  await run(editor.sync);
  assert.ok(applied);
  assert.deepEqual(server.data, game(5, 'penguin'));
  assert.equal(server.rev, 3);
});

test('a rejected save can be corrected without retrying the invalid data forever', async () => {
  const { open, run, server, send } = phone();
  const player = await open();
  globalThis.fetch = (path, opts) => JSON.parse(opts.body).data?.own.length > 20000
    ? Response.json({ error: 'bad save' }, { status: 400 }) : send(path, opts);
  player.edit(game(5, 'a'.repeat(20001)));
  assert.match(await run(player.sync), /^Not saved yet/);
  assert.deepEqual(server.data, game(3));
  player.edit({ own: 'penguin' });
  await run(player.sync);
  assert.deepEqual(server.data, game(5, 'penguin'));
});

test('a later edit can remove a word added in both tabs', async () => {
  const { open, run, server, send } = phone();
  const a = await open(), b = await open();
  a.edit({ own: 'cat' });
  b.edit({ own: 'cat' });
  globalThis.fetch = send;
  await run(b.sync);
  assert.equal(server.data.own, 'cat');
  b.blur();
  b.edit({ own: '' });
  await run(b.sync);
  assert.equal(server.data.own, '');
});

test('a late sign-in error does not sign out a tab that has signed in again since', async () => {
  const { open, run, server, send } = phone();
  const tab = await open();
  let refuse;
  globalThis.fetch = () => new Promise(resolve => { refuse = () => resolve(new Response('{}', { status: 401 })) });
  const late = run(tab.sync);
  const account = JSON.parse(localStorage.getItem('quizhead-account'));
  localStorage.setItem('quizhead-account', JSON.stringify({ ...account, on: true, session: 'new' })); // signed in again in another tab
  globalThis.fetch = send;
  refuse();
  await late;
  await new Promise(r => setTimeout(r, 20));
  assert.equal(JSON.parse(localStorage.getItem('quizhead-account')).on, true);
  tab.edit(game(4));
  await run(tab.sync);
  assert.deepEqual(server.data, game(4));
});

test('an old tab does not replace the game of an account signed in to from another tab', async () => {
  const { open, run, server, send } = phone();
  globalThis.fetch = send;
  const old = await open();
  Object.assign(server, { account: 'ben', data: { players: [{ name: 'Ben', score: 9 }], turn: 0, own: '' } }); // also at revision 1
  const account = JSON.parse(localStorage.getItem('quizhead-account'));
  localStorage.setItem('quizhead-account', JSON.stringify({ ...account, session: 'new' }));
  await run(() => old.edit({ own: 'fox' })); // saves by itself a moment later
  assert.deepEqual(server.data.players.find(p => p.name === 'Ben'), { name: 'Ben', score: 9 });
  assert.equal(server.data.own, 'fox');
});
