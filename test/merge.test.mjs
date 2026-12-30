// node --test test/*.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { merge } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(new URL('../account.js', import.meta.url), 'utf8')));
const d = (players = {}, turn = 0, own = '') => ({ players: Object.entries(players).map(([name, score]) => ({ name, score })), turn, own });

test('nothing changed here: take theirs', () => assert.deepEqual(merge(d({ A: 1 }), d({ A: 1 }), d({ B: 2, A: 5 }, 1, 'x')), d({ A: 5, B: 2 }, 0, 'x')));
test('nothing changed there: keep mine', () => assert.deepEqual(merge(d({ A: 1 }, 0, 'x'), d({ A: 4, B: 0 }, 1, 'x\ny'), d({ A: 1 }, 0, 'x')), d({ A: 4, B: 0 }, 1, 'x\ny')));
test('points won on both phones add up', () => assert.deepEqual(merge(d({ A: 10 }), d({ A: 13 }), d({ A: 12 })), d({ A: 15 })));
test('first sign-in joins two families of scores', () => assert.deepEqual(merge(d(), d({ A: 3, B: 1 }), d({ A: 10, C: 2 })), d({ A: 13, B: 1, C: 2 })));
test('a player removed on one phone goes, unless the other kept playing', () => {
  assert.deepEqual(merge(d({ A: 1, B: 2 }), d({ A: 1 }), d({ A: 1, B: 2 })), d({ A: 1 }));
  assert.deepEqual(merge(d({ A: 1, B: 2 }), d({ A: 1, B: 2 }), d({ A: 1 })), d({ A: 1 }));
  assert.deepEqual(merge(d({ A: 1, B: 2 }), d({ A: 1 }), d({ A: 1, B: 6 })), d({ A: 1, B: 6 }));
});
test('scores reset on one phone or both never go below 0', () => {
  assert.deepEqual(merge(d({ A: 10 }), d({ A: 0 }), d({ A: 12 })), d({ A: 2 }));
  assert.deepEqual(merge(d({ A: 10 }), d({ A: 3 }), d({ A: 2 })), d({ A: 5 }));
  assert.deepEqual(merge(d({ A: 10 }), d({ A: 0 }), d({ A: 0 })), d({ A: 0 }));
});
test('own words from both phones are kept, and removals too', () => assert.equal(merge(d({}, 0, 'a\nb\nc'), d({}, 0, 'a\nc\nd'), d({}, 0, 'a\nb\ne')).own, 'a\nd\ne'));
test('whose turn it is follows the person, not the place', () => assert.equal(merge(d({ A: 0, B: 0 }), d({ A: 0, B: 0 }), d({ B: 0 }, 0)).turn, 0));
test('two players with one name stay two', () => {
  const two = { players: [{ name: 'A', score: 1 }, { name: 'A', score: 5 }], turn: 1, own: '' };
  assert.deepEqual(merge(two, two, two), two);
});
