const CARD_COUNT = 25;
const CARD_MAX = 60; // the game displays the first 60 characters of each own word
const OWN_MAX = 20_000; // the own words box and account sync use this same limit
const CARD_TEXT = /^[A-Za-z0-9][A-Za-z0-9 .,'’&()-]{0,59}$/;

export async function requestCards(topic, age, signal) {
  try {
    const res = await fetch('./api/cards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ topic, age }),
      signal,
    });
    if (res.status === 401) return { signInNeeded: true };
    if (!res.ok) return null;
    const { cards, mixed } = await res.json();
    if (typeof mixed !== 'boolean' || !Array.isArray(cards) || cards.length !== CARD_COUNT ||
        !cards.every(card => typeof card === 'string' && card === card.trim() && CARD_TEXT.test(card)) ||
        new Set(cards.map(card => card.toLowerCase())).size !== CARD_COUNT) return null;
    return { cards, mixed };
  } catch {
    return null;
  }
}

export function appendCards(own, cards) {
  const separator = own && !own.endsWith('\n') ? '\n' : '';
  const next = own + separator + cards.join('\n');
  return next.length <= OWN_MAX ? next : null;
}

export function startCardMaker($, readOwn, saveOwn) {
  const dialog = $('cardmaker'), open = $('cardmaker-open'), form = $('cardmaker-form');
  const topic = $('cardmaker-topic'), make = $('cardmaker-make'), add = $('cardmaker-add');
  const list = $('cardmaker-list'), status = $('cardmaker-status'), notice = $('cardmaker-notice');
  let pending;

  function countCards() {
    const count = list.children.length;
    add.textContent = `Add ${count} ${count === 1 ? 'card' : 'cards'}`;
    add.disabled = count === 0;
  }

  function review(pack) {
    list.replaceChildren(...pack.cards.map((card, i) => {
      const row = document.createElement('li');
      row.className = 'row';
      const input = document.createElement('input');
      input.setAttribute('aria-label', `Card ${i + 1}`);
      input.maxLength = CARD_MAX;
      input.value = card;
      const remove = document.createElement('button');
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove card ${i + 1}`);
      remove.onclick = () => {
        const next = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        countCards();
        status.textContent = '';
        (next?.querySelector('button') ?? $('cardmaker-cancel')).focus();
      };
      row.append(input, remove);
      return row;
    }));
    $('cardmaker-mixed').hidden = !pack.mixed;
    form.hidden = true;
    $('cardmaker-review').hidden = false;
    add.hidden = false;
    countCards();
    $('cardmaker-title').focus();
  }

  open.hidden = false;
  open.onclick = () => {
    status.textContent = notice.textContent = '';
    form.hidden = false;
    make.disabled = false;
    add.hidden = $('cardmaker-review').hidden = true;
    list.replaceChildren();
    dialog.showModal();
    topic.focus();
  };
  $('cardmaker-cancel').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    pending?.abort();
    pending = null;
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const value = topic.value.trim();
    if (!value) {
      status.textContent = 'Enter a topic to make cards.';
      topic.focus();
      return;
    }
    const controller = new AbortController();
    pending = controller;
    make.disabled = true;
    status.textContent = 'Making cards…';
    const timeout = setTimeout(() => controller.abort(), 5000);
    const pack = await requestCards(value, $('cardmaker-age').value, controller.signal);
    clearTimeout(timeout);
    if (!dialog.open || pending !== controller) return;
    pending = null;
    make.disabled = false;
    if (pack?.cards) {
      status.textContent = '';
      review(pack);
    } else {
      status.textContent = pack?.signInNeeded
        ? 'Sign in to make cards. You can still play!'
        : 'Card maker is taking a break. You can still play!';
    }
  };
  add.onclick = () => {
    const inputs = [...list.querySelectorAll('input')];
    const blank = inputs.find(input => !input.value.trim());
    if (blank) {
      status.textContent = 'Fill in or remove any blank cards.';
      blank.focus();
      return;
    }
    const next = appendCards(readOwn(), inputs.map(input => input.value.trim()));
    if (next === null) {
      status.textContent = 'These cards won’t all fit. Remove some cards or make room in Your own words.';
      return;
    }
    saveOwn(next);
    dialog.close();
    notice.textContent = `${inputs.length} ${inputs.length === 1 ? 'card' : 'cards'} added to Your own words.`;
  };
}
