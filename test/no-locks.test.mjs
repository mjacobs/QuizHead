import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isMainThread, Worker, parentPort, workerData, receiveMessageOnPort } from 'node:worker_threads';

const base = { players: [{ name: 'Jo', score: 3 }], turn: 0, own: '' };
const round = { ...base, players: [{ name: 'Jo', score: 5 }] };

if (isMainThread) {
  test('two tabs without Web Locks race to upload the same offline round', { timeout: 8000 }, race);
  test('without Web Locks the conflict can arrive before the successful reply', { timeout: 8000 }, t => race(t, true));
  test('without Web Locks a tab can post before the other pending ID is stored', { timeout: 8000 }, t => race(t, true, true));
} else {
  await reconnectTab();
}

async function race(t, conflictFirst = false, staggerWrites = false) {
  const user = { account: 'ana', name: 'Ana', email: 'ana@example.com' };
  const server = { ...user, rev: 1, data: base };
  const store = new Map([
    ['forehead', JSON.stringify(round)],
    ['quizhead-account', JSON.stringify({ on: true, ...user, rev: 1, base, pending: null })],
  ]);
  const ids = new Set();
  const bothWriting = Promise.withResolvers(), firstDone = Promise.withResolvers();
  const committed = Promise.withResolvers(), firstPost = Promise.withResolvers();
  let writing = 0;
  const saves = [];
  function tab() {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL(import.meta.url), { workerData: flag });
    t.after(() => worker.terminate());
    return new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', async ({ op, key, value, body }) => {
        if (op === 'done') { firstDone.resolve(); return resolve() }
        if (op === 'get' || op === 'set') {
          // Both event loops read the old base before either writes its pending ID.
          if (op === 'set' && key === 'quizhead-account' && JSON.parse(value).pending && writing < 2) {
            const second = ++writing === 2;
            if (second) bothWriting.resolve();
            await bothWriting.promise;
            // Tab 1 writes, re-reads and sends A. Tab 2 then writes, re-reads and sends B.
            if (staggerWrites && second) await firstPost.promise;
          }
          if (op === 'set') store.set(key, value);
          worker.postMessage(store.get(key));
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
          return;
        }
        if (op === '/api/load') return worker.postMessage({ ...server, applied: ids.has(body.id) });
        // Accept the POST whose ID was overwritten. Let one tab finish before the other gets its reply.
        if (saves.length < 2) {
          const turn = Promise.withResolvers();
          saves.push({ id: body.id, turn });
          firstPost.resolve();
          if (saves.length === 2) {
            const current = JSON.parse(store.get('quizhead-account')).pending?.id;
            const i = saves[0].id === current ? 1 : 0;
            saves[i].turn.resolve();
            saves[1 - i].turn.resolve(conflictFirst ? committed.promise : firstDone.promise);
          }
          await turn.promise;
        }
        if (body.rev !== server.rev) return worker.postMessage({ behind: true });
        ids.add(body.id);
        server.data = body.data;
        const rev = ++server.rev;
        committed.resolve();
        if (conflictFirst && rev === 2) await firstDone.promise;
        worker.postMessage({ rev });
      });
    });
  }
  await Promise.all([tab(), tab()]);
  assert.equal(server.data.players[0].score, 5);
  assert.equal(server.rev, 2);
}

async function reconnectTab() {
  // Each tab has a separate event loop. Both use the same Map for synchronous storage.
  const storage = (op, key, value) => {
    Atomics.store(workerData, 0, 0);
    parentPort.postMessage({ op, key, value });
    if (Atomics.wait(workerData, 0, 0, 5000) === 'timed-out') throw new Error('storage timeout');
    return receiveMessageOnPort(parentPort).message;
  };
  Object.defineProperty(globalThis, 'navigator', { value: {} });
  globalThis.localStorage = { getItem: k => storage('get', k), setItem: (k, v) => storage('set', k, v) };
  globalThis.location = { hash: '' };
  const ui = { savestate: { set textContent(s) {
    if (offline && s.startsWith('Not saved yet')) {
      offline = false;
      return queueMicrotask(reconnect);
    }
    if (s.startsWith('Everything is saved') || s.startsWith('Not saved yet')) parentPort.postMessage({ op: 'done' });
  } } };
  let reconnect, offline = true;
  globalThis.addEventListener = (k, f) => { if (k === 'online') reconnect = f };
  globalThis.document = { getElementById: k => ui[k] ??= {}, addEventListener() {} };
  globalThis.fetch = async (op, opts) => {
    if (offline) throw new TypeError('offline');
    parentPort.postMessage({ op, body: JSON.parse(opts.body) });
    const [r] = await once(parentPort, 'message');
    return Response.json(r, { status: r.behind ? 409 : 200 });
  };
  const { start } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(new URL('../account.js', import.meta.url), 'utf8')));
  let data = JSON.parse(localStorage.getItem('forehead'));
  const account = start({ read: () => JSON.parse(localStorage.getItem('forehead')), idle: () => true, write: d => {
    data = d;
    localStorage.setItem('forehead', JSON.stringify(d));
    account.changed();
  } });
}
