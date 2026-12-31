import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { trivia } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(new URL('../account.js', import.meta.url), 'utf8')));
const choices = { topic: 'Space', age: 7 };
const cards = Array.from({ length: 10 }, (_, i) => `What is number ${i}?=${i}`);

test('requests ten Family trivia cards with only topic and age', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ cards }));
  assert.deepEqual(await trivia(choices), cards);
  const [path, options] = fetch.mock.calls[0].arguments;
  assert.equal(path, '/api/trivia');
  assert.deepEqual(JSON.parse(options.body), choices);
});

test('rejects a whole round for bad count, duplicates, format or length', async t => {
  for (const bad of [null, cards.slice(1), ...[cards[1], 3, 'Q?=A=B', 'Q?=<b>A</b>', 'Q?= ', 'Q?=' + 'A'.repeat(31),
    'Q'.repeat(90) + '?=A'].map(card => [card, ...cards.slice(1)])]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ cards: bad }));
    assert.equal(await trivia(choices), null);
    t.mock.restoreAll();
  }
});

test('leaves the built-in deck available when the server is down', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline') });
  assert.equal(await trivia(choices), null);
});
