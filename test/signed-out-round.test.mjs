import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { start } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(new URL('../account.js', import.meta.url), 'utf8')));
const game = score => ({ players: [{ name: 'Jo', score }], turn: 0, own: '' });

test('saving a setting after another tab signs in cannot score the signed-out round twice', async t => {
  const user = { account: 'ana', name: 'Ana', email: 'ana@example.com' };
  const server = { ...user, rev: 1, data: game(3) };
  const store = new Map([
    ['forehead', JSON.stringify(game(3))],
    ['quizhead-account', JSON.stringify({ on: false, ...user, rev: 1, base: game(3), pending: null })],
  ]);
  globalThis.localStorage = { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) };
  globalThis.history = { replaceState() {} };
  globalThis.addEventListener = () => {};
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/load') return Response.json({ ...server, applied: false });
    const { data, rev } = JSON.parse(opts.body);
    if (rev !== server.rev) return Response.json({ behind: true }, { status: 409 });
    server.data = data;
    return Response.json({ rev: ++server.rev });
  };
  function open(hash = '') {
    const { players, turn, own } = JSON.parse(store.get('forehead'));
    let data = { players, turn, own };
    const saved = Promise.withResolvers();
    const ui = { savestate: { set textContent(s) {
      if (s.startsWith('Everything is saved')) saved.resolve();
      if (s.startsWith('Not saved yet')) saved.reject(new Error(s));
    } } };
    globalThis.document = { getElementById: k => ui[k] ??= { scrollIntoView() {} }, addEventListener() {} };
    globalThis.location = { hash };
    const write = (next, sound = true) => {
      data = next;
      localStorage.setItem('forehead', JSON.stringify({ ...data, sound }));
      account.changed();
    };
    const account = start({ read: () => { const { players, turn, own } = JSON.parse(localStorage.getItem('forehead')); return { players, turn, own } }, write, idle: () => true });
    return { write, saved: saved.promise };
  }

  const first = open();
  first.write(game(5)); // Won two points while signed out.
  await open('#signed-in').saved;
  assert.deepEqual(server.data, game(5));

  // The first tab still shows five. Toggle sound, which calls save() in index.html.
  let scheduled;
  t.mock.method(globalThis, 'setTimeout', callback => { scheduled = callback });
  first.write(game(5), false);
  await scheduled?.(); // Run the debounced sync if one was scheduled.
  assert.deepEqual(server.data, game(5));
  assert.equal(server.rev, 2);
});
