import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../account.js', import.meta.url), 'utf8');
const { roundAward } = await import('data:text/javascript,' + encodeURIComponent(source));
const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const recap = page.slice(page.indexOf('let awardRequest'), page.indexOf('function drawRecap'));

async function render(t, fetch) {
  t.mock.method(globalThis, 'fetch', fetch);
  const box = {};
  const last = { log: [{ w: 'Ana' }, { w: 'Ana at the beach' }, { w: 'Ana again' }] };
  const show = runInNewContext(recap + '\nshowAward', {
    $: () => box, last, account: { award: roundAward }
  });
  await show(false, { name: 'Ana' }, 2);
  return box.textContent;
}

test('only totals travel and the phone adds the name', async t => {
  let request;
  const text = await render(t, async (url, options) => {
    request = [url, JSON.parse(options.body)];
    return Response.json({ award: 'Rocket Socks' });
  });
  assert.deepEqual(request, ['/api/award', { won: 2, missed: 1 }]);
  assert.equal(text, 'Ana won the Rocket Socks Award!');
});

test('only one short, reviewed title can appear', async t => {
  for (const reply of [null, {}, { award: ['Rocket Socks'] }, { award: 'Rocket Socks', extra: 1 },
    { award: 'a'.repeat(500) }, { award: '<b>Hello</b>' }, { award: 'Loser' }]) {
    const text = await render(t, async () => Response.json(reply));
    assert.equal(text, 'Awards are taking a break right now.');
  }
});

test('server down leaves a friendly line on the recap', async t => {
  const text = await render(t, async () => { throw new TypeError('Failed to fetch') });
  assert.equal(text, 'Awards are taking a break right now.');
});
