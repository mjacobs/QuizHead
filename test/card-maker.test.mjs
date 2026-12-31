import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { requestCards, appendCards } = await import('data:text/javascript,' +
  encodeURIComponent(readFileSync(new URL('../card-maker.js', import.meta.url), 'utf8')));
const cards = Array.from({ length: 25 }, (_, i) => `Card ${i + 1}`);

test('requests and accepts a valid 25-card pack', async t => {
  const pack = { cards, mixed: false };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(pack));
  assert.deepEqual(await requestCards('our beach trip', '6-8'), pack);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, './api/cards');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(options.body), { topic: 'our beach trip', age: '6-8' });
});

test('rejects malformed packs atomically', async t => {
  let pack;
  t.mock.method(globalThis, 'fetch', async () => Response.json(pack));
  for (const invalid of [
    null,
    { cards, mixed: 'false' },
    { cards: cards.slice(1), mixed: false },
    ...['<b>Word</b>', 'New\nline', 'a'.repeat(61), 'card 1', 25].map(last => ({
      cards: [...cards.slice(0, -1), last], mixed: false,
    })),
  ]) {
    pack = invalid;
    assert.equal(await requestCards('dinosaurs', '9-12'), null);
  }
});

test('an unreachable API or an error response yields no cards', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(await requestCards('space', '13+'), null);
  fetch.mock.mockImplementation(async () => Response.json({ cards, mixed: false }, { status: 503 }));
  assert.equal(await requestCards('space', '13+'), null);
});

test('unauthorized generation asks the player to sign in', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 401 }));
  assert.deepEqual(await requestCards('dinosaurs', '6-8'), { signInNeeded: true });
});

test('preserves existing text and appends the edited cards in order', () => {
  assert.equal(appendCards(' Grandma’s soup \nOur dog\n', ['Beach tent', 'Hermit crab']),
    ' Grandma’s soup \nOur dog\nBeach tent\nHermit crab');
  assert.equal(appendCards('', ['Sandcastle', 'Seashell']), 'Sandcastle\nSeashell');
});

test('accepts an exact fit and rejects a result that would require truncation', () => {
  const existing = 'x'.repeat(19_995);
  assert.equal(appendCards(existing, ['Kite']), existing + '\nKite');
  assert.equal(appendCards(existing + 'x', ['Kite']), null);
  assert.equal(appendCards(existing, ['Kite', 'Crab']), null);
});
