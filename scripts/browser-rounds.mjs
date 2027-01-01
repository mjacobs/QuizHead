import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const game = new URL('../index.html', import.meta.url);

async function open(t, options) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T12:01:00Z'));
  return page;
}

async function timedRound(page, settings) {
  await page.goto(game.href);
  for (const name of ['Mia', 'Ben']) {
    await page.fill('#newname', name);
    await page.press('#newname', 'Enter');
  }
  await page.getByText('30 seconds', { exact: true }).click();
  if (settings) {
    await settings.goto(game.href);
    await page.bringToFront();
  }
  await page.click('#start');
  await page.click('#tapdown'); // Start
  await page.clock.runFor(3100);
  await page.click('#tapdown'); // Got it
  await page.clock.runFor(30000);
  assert.equal(await page.textContent('#word'), 'Time’s up');
}

async function checkHome(page, score) {
  assert.equal(await page.getAttribute('#names button:first-child', 'aria-label'), `Remove Mia, ${score} points`);
  assert.equal(await page.textContent('#start'), 'Play: Ben holds');
}

test('a reload at time up preserves the points won and advances the turn', async t => {
  const page = await open(t);
  await timedRound(page);
  await page.reload();
  if (await page.isVisible('#resume')) await page.click('#resume');
  await page.clock.runFor(2000);
  if (await page.isVisible('#gohome')) await page.click('#gohome');
  await checkHome(page, 1);
});

test('muting another open tab during Time’s up preserves the completed score', async t => {
  const page = await open(t);
  const settings = await page.context().newPage();
  await timedRound(page, settings);
  await settings.bringToFront();
  await settings.click('#sound');
  await page.bringToFront();
  await page.clock.runFor(2000);
  assert.equal(await page.textContent('#board li:first-child b'), '1');
  await page.reload();
  await checkHome(page, 1);
  assert.equal(await page.textContent('#sound'), 'Sound off');
});

test('a completed round still fits after its temporary save is discarded', async t => {
  const page = await open(t);
  await page.goto(game.href);
  await page.evaluate(() => {
    // Leave 1,024 UTF-16 code units of Chromium's localStorage quota for QuizHead.
    localStorage.setItem('other', 'x'.repeat(5 * 1024 * 1024 - 1024 - 'other'.length));
    localStorage.setItem('forehead', JSON.stringify({
      players: [{ name: 'Mia', score: 0 }, { name: 'Ben', score: 0 }],
      deck: 'own', own: ['A', 'B', 'C'].map(c => c.repeat(60)).join('\n'),
      sound: false, len: 30,
    }));
  });
  await page.reload();
  await page.click('#start');
  await page.click('#tapdown');
  await page.clock.runFor(3100);
  for (let i = 0; i < 3; i++) {
    await page.click('#tapdown');
    await page.clock.runFor(800);
  }
  assert.equal(await page.textContent('#word'), 'Out of cards');
  await page.clock.runFor(1800);
  assert.equal(await page.textContent('#board li:first-child b'), '3');

  await page.reload();
  await checkHome(page, 3);
});

for (const correct of [false, true]) test(correct
  ? 'an in-flight end save cannot undo an immediate recap correction on reopening'
  : 'a reload overtaking the end save counts the point only once', async t => {
  const page = await open(t, { serviceWorkers: 'block', offline: true });
  const context = page.context();
  const initial = { players: [{ name: 'Mia', score: 5 }], turn: 0, own: 'red\nblue\ngreen' };
  let data = initial, rev = 1, release, firstSave;
  const applied = new Set();
  function save(body) {
    if (body.rev !== rev) return { status: 409, json: { behind: true } };
    data = body.data;
    applied.add(body.id);
    return { json: { rev: ++rev } };
  }

  // Simulate the reload's first read overtaking a slow keepalive save.
  await context.route('**/*', async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/' || path === '/account.js') {
      const file = path === '/' ? game : new URL('account.js', game);
      return route.fulfill({ path: fileURLToPath(file) });
    }
    if (path === '/api/load') {
      const snapshot = { account: 'family', rev, data, applied: applied.has(req.postDataJSON().id) };
      if (correct) release?.();
      return route.fulfill({ json: snapshot });
    }
    if (path === '/api/save') {
      const body = req.postDataJSON();
      if (!firstSave) {
        firstSave = new Promise(resolve => { release = resolve }).then(() => save(body));
        return route.fulfill(await firstSave);
      }
      // The older save wins the race against its retry.
      release();
      await firstSave;
      return route.fulfill(save(body));
    }
    return route.abort();
  });

  await page.addInitScript(base => {
    if (localStorage.getItem('forehead')) return;
    localStorage.setItem('forehead', JSON.stringify({ ...base, deck: 'own', sound: false }));
    localStorage.setItem('quizhead-account', JSON.stringify({ on: true, account: 'family', rev: 1, base }));
  }, initial);
  const saved = () => page.locator('#savestate').filter({ hasText: 'Everything is saved' }).waitFor();
  await page.goto('https://game.invalid/');
  await saved();
  await page.click('#start');
  await page.click('#tapdown');
  await page.clock.runFor(3000);
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowUp']) {
    await page.keyboard.press(key);
    await page.clock.runFor(700);
  }
  assert.equal(await page.textContent('#word'), 'Out of cards');
  if (correct) {
    await page.clock.runFor(1800);
    assert.equal(await page.textContent('#score'), '1');
    await page.click('#log li:first-child button');
    assert.equal(await page.textContent('#board b'), '5');
  } else {
    // Ensure the closing page's request has started before the next page reads the score.
    const saving = page.waitForRequest('**/api/save');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await saving;
  }

  await page.reload();
  await saved();
  await page.reload();
  await saved();
  const score = correct ? 5 : 6;
  assert.equal(await page.getAttribute('#names button', 'aria-label'), `Remove Mia, ${score} points`);
  assert.equal(data.players[0].score, score);
});
