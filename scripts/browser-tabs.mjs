// Two tabs of the real page sharing one phone's storage, with a pretend account server. Run by test/end-reload.test.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const url = 'https://game.invalid/';
const people = (...list) => list.map(([name, score]) => ({ name, score }));

async function phone(t, game, server) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const ids = new Set();
  await context.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    const file = { '/': '../index.html', '/account.js': '../account.js', '/terms.html': '../terms.html' }[pathname];
    if (file) return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) });
    if (!server || server.offline) return route.abort();
    const body = route.request().postDataJSON();
    await server.gate?.(pathname, route.request().frame().page(), 'before');
    if (pathname === '/api/load') return route.fulfill({ json: { account: 'family', name: 'Mia', email: 'mia@example.com', rev: server.rev, data: server.data, applied: ids.has(body.id) } });
    if (pathname !== '/api/save') return route.abort();
    if (body.rev !== server.rev) return route.fulfill({ status: 409, json: { behind: true } });
    ids.add(body.id); server.data = body.data;
    const rev = ++server.rev;
    await server.gate?.(pathname, route.request().frame().page(), 'after');
    return route.fulfill({ json: { rev } });
  });
  await context.addInitScript(([game, signedIn]) => {
    if (localStorage.getItem('forehead')) return;
    localStorage.setItem('forehead', JSON.stringify({ sound: false, turn: 0, own: '', ...game }));
    if (signedIn) localStorage.setItem('quizhead-account', JSON.stringify({ on: true, account: 'family', rev: signedIn.rev, base: signedIn.data, pending: null }));
  }, [game, server && { rev: server.rev, data: server.data }]);
  const open = async () => {
    const page = await context.newPage();
    await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'));
    await page.goto(url);
    return page;
  };
  return { context, open, saved: page => page.evaluate(() => JSON.parse(localStorage.getItem('forehead'))) };
}
const add = async (page, name) => { await page.fill('#newname', name); await page.press('#newname', 'Enter') };
async function win(page, cards) { // leaves the round paused
  await page.click(await page.isVisible('#again') ? '#again' : '#start');
  await page.click('#tapdown');
  await page.clock.runFor(3100);
  for (let i = 0; i < cards; i++) { await page.click('#tapdown'); await page.clock.runFor(800) }
  await page.click('#stage');
}
const names = page => page.locator('#names button').evaluateAll(all => all.map(b => b.getAttribute('aria-label')));
const online = page => page.evaluate(() => dispatchEvent(new Event('online')));
const settled = page => page.locator('#savestate').filter({ hasText: 'Everything is saved' }).waitFor({ state: 'attached' });
const until = async check => { for (let i = 0; i < 100 && !await check(); i++) await new Promise(r => setTimeout(r, 20)) };

test('every kind of change in an out-of-date tab keeps what the other tab saved', async t => {
  const { open, saved } = await phone(t, { players: people(['Jo', 0], ['Sam', 0]) });
  const old = await open(), page = await open();
  await win(page, 2);
  await page.click('#end');
  await add(old, 'Pat');
  assert.deepEqual((await saved(old)).players, people(['Jo', 2], ['Sam', 0], ['Pat', 0]));
  await page.click('#gohome');
  await page.click('#names button:nth-child(2)'); // Sam leaves
  await old.getByText('Your own words', { exact: true }).click();
  await old.fill('#own', 'cat\ndog\nfox');
  await page.click('#sound');
  const got = await saved(page);
  assert.deepEqual([got.players, got.own, got.sound], [people(['Jo', 2], ['Pat', 0]), 'cat\ndog\nfox', true]);
  await add(old, 'Kim');
  assert.equal((await saved(old)).sound, true);
  await until(async () => (await names(page)).length === 3); // the other tab hears of it a moment later
  assert.equal(await page.inputValue('#own'), 'cat\ndog\nfox');
  for (const tab of [old, page]) assert.deepEqual(await names(tab), ['Remove Jo, 2 points', 'Remove Pat, 0 points', 'Remove Kim, 0 points']);
});

test('a round goes to its own player when another tab changes the list during it', async t => {
  const { open, saved } = await phone(t, { players: people(['Al', 0], ['Jo', 0], ['Sam', 0]), turn: 1 });
  const other = await open(), page = await open();
  await win(page, 1);
  await other.click('#names button:first-child');
  await page.click('#end');
  assert.deepEqual((await saved(page)).players, people(['Jo', 1], ['Sam', 0]));
  assert.equal(await page.textContent('#again'), 'Next: Sam holds');
});

test('resetting the scores in one tab is not undone from a recap in another', async t => {
  const { open, saved } = await phone(t, { players: people(['Jo', 3]) });
  const page = await open(), other = await open();
  await win(page, 2);
  await page.click('#end');
  await other.click('#reset');
  await page.click('#log li:first-child button');
  await page.click('#log li:first-child button');
  await page.click('#log li:last-child button');
  assert.deepEqual((await saved(page)).players, people(['Jo', 0]));
});

test('two copies of one paused round count each card once', async t => {
  const { open, saved } = await phone(t, { players: people(['Jo', 0], ['Sam', 0]) });
  const first = await open();
  await win(first, 1);
  const second = await open();
  await first.click('#end');
  await second.click('#resume');
  await second.clock.runFor(800);
  await second.click('#tapdown');
  await second.clock.runFor(800);
  await second.click('#stage');
  await second.click('#end');
  const { players, turn } = await saved(second);
  assert.deepEqual([players, turn], [people(['Jo', 2], ['Sam', 0]), 1]);
});

for (const together of [false, true]) test(`two tabs coming back online ${together ? 'together' : 'one after the other'} upload a round once`, async t => {
  const server = { rev: 1, data: { players: people(['Jo', 3]), turn: 0, own: '' }, offline: true };
  const { open, saved } = await phone(t, server.data, server);
  const first = await open();
  await win(first, 2);
  await first.click('#end');
  const second = await open();
  server.data = { ...server.data, players: people(['Jo', 4]) }; server.rev++; // and another phone won one meanwhile
  server.offline = false;
  await first.click('#gohome');
  if (together) await Promise.all([online(first), online(second)]);
  else { await online(first); await settled(first); await online(second) }
  await Promise.all([settled(first), settled(second)]);
  await online(first); await online(second);
  await Promise.all([settled(first), settled(second)]);
  assert.deepEqual(server.data.players, people(['Jo', 6]));
  assert.deepEqual((await saved(first)).players, people(['Jo', 6]));
});

test('leaving for another page right after a round still sends the points', async t => {
  const server = { rev: 1, data: { players: people(['Jo', 0]), turn: 0, own: '' } };
  const { open } = await phone(t, server.data, server);
  const page = await open();
  await settled(page);
  await win(page, 1);
  await page.click('#end');
  await page.evaluate(() => { location.href = 'terms.html' });
  await until(() => server.data.players[0].score);
  assert.equal(server.data.players[0].score, 1);
});

test('a tab that checks the account before another tab hears its save went in counts the round once', async t => {
  const server = { rev: 1, data: { players: people(['Jo', 3]), turn: 0, own: '' }, offline: true };
  const { open } = await phone(t, server.data, server);
  const first = await open(), second = await open();
  await win(first, 2);
  await first.click('#end');
  await first.click('#gohome');
  server.offline = false;
  const went = Promise.withResolvers(), told = Promise.withResolvers(), asked = Promise.withResolvers();
  let held = true;
  server.gate = async (path, page, when) => {
    if (page === second && path === '/api/load' && held) { held = false; asked.resolve(); await went.promise }
    if (page === first && path === '/api/save' && when === 'after') { went.resolve(); await told.promise }
  };
  await online(second); await asked.promise;
  await online(first); await went.promise;
  await new Promise(r => setTimeout(r, 300));
  told.resolve();
  await Promise.all([settled(first), settled(second)]);
  await online(second); await settled(second);
  assert.deepEqual(server.data.players, people(['Jo', 5]));
});

test('changing Sound before a tab hears of a round does not bring back the old score', async t => {
  const { context, open, saved } = await phone(t, { players: people(['Jo', 3]) });
  await context.addInitScript(() => addEventListener('storage', e => { if (window.deaf) e.stopImmediatePropagation() }));
  const page = await open(), other = await open();
  await other.evaluate(() => { window.deaf = true });
  await win(page, 2);
  await page.click('#end');
  await other.click('#sound');
  assert.deepEqual(await names(other), ['Remove Jo, 5 points']);
  await add(other, 'Sam');
  assert.deepEqual((await saved(other)).players, people(['Jo', 5], ['Sam', 0]));
});

test('of two players with the same name, the one who held the phone gets the points', async t => {
  const { open, saved } = await phone(t, { players: people(['Al', 0], ['Jo', 2], ['Jo', 8]), turn: 2 });
  const other = await open(), page = await open();
  await win(page, 1);
  await other.click('#names button:first-child');
  await page.click('#end');
  const { players, turn } = await saved(page);
  assert.deepEqual([players, turn], [people(['Jo', 2], ['Jo', 9]), 0]);
});

test('correcting one card in both copies of a round takes off one point', async t => {
  const { open, saved } = await phone(t, { players: people(['Jo', 0]) });
  const first = await open();
  await win(first, 2);
  const second = await open();
  for (const tab of [first, second]) await tab.click('#end');
  for (const tab of [first, second]) await tab.click('#log li:first-child button');
  assert.deepEqual((await saved(second)).players, people(['Jo', 1]));
});

test('Next round goes home when another tab has cleared the words', async t => {
  const { open } = await phone(t, { players: people(['Jo', 0], ['Sam', 0]), deck: 'own', own: 'cat\ndog\nfox' });
  const page = await open(), other = await open();
  await win(page, 1);
  await page.click('#end');
  await other.fill('#own', '');
  await page.click('#again');
  assert.equal(await page.isVisible('#home'), true);
  assert.equal(await page.textContent('#start'), 'Add 3 words first');
});
