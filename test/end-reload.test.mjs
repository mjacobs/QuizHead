import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script } from 'node:vm';

const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const game = new Script(page.match(/<script>([\s\S]*?)<\/script>/)[1], { filename: 'index.html' });

// Run the game's own buttons and timer without a browser. Only storage survives a reload.
function open(items) {
  let now = 0, tick;
  const elements = {};
  const element = () => ({
    style: {}, addEventListener() {}, append() {}, querySelector() {},
    setAttribute(k, v) { this[k] = v },
    replaceChildren(...children) { this.children = children },
  });
  const document = {
    getElementById: id => elements[id] ??= element(), createElement: element, querySelectorAll: () => [],
    addEventListener(event, handler) { this[event] = handler },
  };
  game.runInNewContext({
    document, window: {}, navigator: { userAgent: '' }, history: { pushState() {} }, location: { protocol: 'file:' },
    localStorage: { getItem: k => items.get(k) ?? null, setItem: (k, v) => items.set(k, v), removeItem: k => items.delete(k) },
    performance: { now: () => now }, setInterval(fn) { tick = fn }, clearInterval() { tick = null }, setTimeout() {},
    innerWidth: 800, innerHeight: 600, matchMedia: () => ({}), addEventListener() {}, removeEventListener() {}, scrollTo() {},
  });
  return {
    elements, click: id => elements[id].onclick({ stopPropagation() {} }),
    run(ms) { for (let end = now + ms; now < end;) { now += 100; tick?.() } },
    hide() { document.hidden = true; document.visibilitychange() },
  };
}

for (const reload of [true, false]) {
  test(reload ? 'a reload at time up preserves the points and turn' : 'recap counts the completed round only once', () => {
    const players = ['Mia', 'Ben'].map(name => ({ name, score: 0 }));
    const items = new Map([['forehead', JSON.stringify({ players, sound: false, len: 30 })]]);
    const { elements, click, run, hide } = open(items);
    click('start');
    click('tapdown');
    run(3100);
    click('tapdown');
    run(30000);
    assert.equal(elements.word.textContent, 'Time’s up');
    if (reload) hide();
    else {
      run(2000);
      assert.equal(elements.recap.hidden, false);
      click('gohome');
      assert.equal(elements.names.children[0]['aria-label'], 'Remove Mia, 1 points');
    }
    assert.equal(items.has('forehead-round'), false);
    const home = open(items).elements;
    assert.equal(home.names.children[0]['aria-label'], 'Remove Mia, 1 points');
    assert.equal(home.start.textContent, 'Play: Ben holds');
  });
}

if (process.env.CHROMIUM_PATH) { await import('../scripts/browser-rounds.mjs'); await import('../scripts/browser-tabs.mjs') }
