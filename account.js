/* Optional: sign in with Google to keep players, scores and own words on every phone.
   The phone's own copy always comes first, so the game works the same signed out, offline or with the server down.
   Nothing here contacts a server until someone taps "Save with Google". index.html loads this file and gives it
   the few things it needs from the game. The server is server/quizhead_server.py. */

const EMPTY = { players: [], turn: 0, own: '' };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lines = own => own.split('\n').map(x => x.trim()).filter(Boolean);

/** Players by name. Two with the same name are told apart by which comes first. */
function byName(players) {
  const m = new Map();
  for (const p of players) { let k = p.name, n = 2; while (m.has(k)) k = `${p.name}\n${n++}`; m.set(k, p.score) }
  return m;
}
const holderOf = d => d.players.length ? [...byName(d.players).keys()][d.turn % d.players.length] : null;

/** Put together what changed on this phone (base to mine) and elsewhere (base to theirs) since they last matched. */
export function merge(base, mine, theirs) {
  const b = byName(base.players), m = byName(mine.players), t = byName(theirs.players), out = new Map();
  for (const [k, score] of m) {
    if (t.has(k)) {
      const was = b.get(k) ?? 0, other = t.get(k);
      // Points won on both phones add up. If both started again from 0, count only what each has won since.
      out.set(k, score < was && other < was ? score + other : Math.max(0, other + score - was));
    } else if (!b.has(k) || b.get(k) !== score) out.set(k, score); // new here, or still playing here
  }
  for (const [k, score] of t) if (!m.has(k) && (!b.has(k) || b.get(k) !== score)) out.set(k, score);

  const keys = [...out.keys()], hb = holderOf(base), hm = holderOf(mine), ht = holderOf(theirs);
  const next = [hm !== hb ? hm : ht, ht, hm].find(k => k !== null && out.has(k));

  let own = mine.own;
  if (mine.own === base.own) own = theirs.own;
  else if (theirs.own !== base.own) {
    const bl = new Set(lines(base.own)), ml = lines(mine.own), tl = lines(theirs.own);
    own = [...new Set([...ml.filter(x => !bl.has(x) || tl.includes(x)), ...tl.filter(x => !bl.has(x) || ml.includes(x))])].join('\n');
  }
  return { players: keys.map(k => ({ name: k.split('\n')[0], score: out.get(k) })), turn: next === undefined ? 0 : keys.indexOf(next), own: own.slice(0, 20000) };
}

const KEY = 'quizhead-account';
class SignedOut extends Error {}
class Refused extends Error {}

/** A short name for some text, so that tabs saving the same thing call it the same. (cyrb53, by bryc) */
function hash(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677) }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

async function ask(path, body = {}) {
  // keepalive lets a save finish when the phone is locked or the app is closed right after a round
  const text = JSON.stringify(body), r = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text, keepalive: text.length < 30000, signal: AbortSignal.timeout(20000) });
  if (r.status === 401) throw new SignedOut();
  if (path === 'save' && (r.status === 400 || r.status === 413)) throw new Refused();
  if (!r.ok && r.status !== 409) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

/** game: read() gives {players, turn, own}; write(data) replaces them; idle() says whether now is a good time to. */
export function start(game) {
  const $ = id => document.getElementById(id);
  // on: signed in here. base, rev: what this phone and the account last agreed on. pending: a save not yet confirmed.
  let st = { on: false, account: '', name: '', email: '', rev: 0, base: EMPTY, pending: null };
  // Tabs share all of this, so read it again after every wait. `seen` is the copy last read or written here:
  // when a write fails, storage still holds `seen` and this tab carries on with its own.
  let seen = null, look = true; // look: read the account before saving to it
  function fresh() {
    let text = null;
    try { text = localStorage.getItem(KEY) } catch (e) {}
    if (!text || text === seen) return;
    seen = text;
    const { session } = st;
    try { Object.assign(st, JSON.parse(text)) } catch (e) {}
    if (st.session !== session) look = true; // signed in again, perhaps to another account
  }
  const keep = () => { const text = JSON.stringify(st); try { localStorage.setItem(KEY, text); seen = text } catch (e) {} };
  fresh();
  if (!st.device) { st.device = crypto.randomUUID().slice(0, 13); keep() } // tells this phone's saves from another's
  let state = '', note = '', running = null, again = false, timer = 0;

  function paint() {
    $('savebox').hidden = false;
    $('saveout').hidden = st.on; $('savein').hidden = !st.on;
    $('savewho').textContent = st.on ? `Saving to ${st.email}` : '';
    $('savestate').textContent = { saving: 'Saving…', saved: 'Everything is saved. Sign in on another phone to play with the same names and scores.', waiting: 'Not saved yet. This phone has everything, and saves it when it can reach the internet.' }[state] || '';
    $('savenote').textContent = note; $('savenote').hidden = !note;
  }

  async function round() {
    for (let tries = 0; tries < 8; tries++) {
      fresh();
      if (!st.on) return;
      const { account, rev, pending: sent } = st;
      const moved = () => { fresh(); return st.account !== account || st.rev !== rev || st.pending?.id !== sent?.id }; // another tab got there first
      if (look || sent) {
        const r = await ask('load', { id: sent?.id });
        if (moved()) { look = true; continue }
        if (!st.on) return;
        if (r.account !== st.account) {
          // Another account than last time. A new one takes what is on this phone. One that has a save keeps its own,
          // plus whatever changed here since this phone last saved to the other account.
          if (!r.rev) st.base = EMPTY;
          Object.assign(st, { account: r.account, rev: 0, pending: null });
        } else if (sent && r.applied) st.base = sent.data; // it went in; only the reply was lost
        Object.assign(st, { name: r.name, email: r.email });
        if (r.rev !== st.rev) {
          st.pending = null;
          const mine = game.read(), all = merge(st.base, mine, r.data);
          if (!same(all, mine)) {
            if (!game.idle()) { keep(); look = true; return 'later' }
            game.write(all);
          }
          st.base = r.data; st.rev = r.rev;
        }
        look = false; keep();
      }
      // A save whose reply never came may still be on its way. Settle it, as it was, before sending anything newer.
      if (!st.pending) {
        const now = game.read();
        if (same(now, st.base)) return;
        // Two tabs saving the same game at the same moment use the same id, so the account counts it once.
        st.pending = { id: `${st.device}-${st.rev}-${hash(JSON.stringify(now))}`, data: now }; keep();
      }
      const { pending } = st, from = { account: st.account, rev: st.rev };
      let r;
      try { r = await ask('save', { id: pending.id, account: from.account, rev: from.rev, data: pending.data }) } catch (e) {
        if (!(e instanceof Refused)) throw e;
        fresh();
        if (st.pending?.id === pending.id) { st.pending = null; keep() }
        if (same(game.read(), pending.data)) throw e;
        continue; // put right since; send it as it is now
      }
      fresh();
      if (!st.on) return;
      if (r.behind || st.account !== from.account || st.rev !== from.rev) { look = true; continue } // pending stays: this save may be what moved it on
      Object.assign(st, { base: pending.data, rev: r.rev, pending: null }); keep();
    }
    throw new Error('other phones keep saving');
  }

  /** Bring this phone and the account together. One at a time; a call during one runs it again after. */
  function sync() {
    clearTimeout(timer); fresh();
    if (!st.on) return Promise.resolve(false);
    if (running) { again = true; return running }
    state = 'saving'; paint();
    const { session } = st;
    running = round().then(r => { state = r === 'later' ? 'waiting' : 'saved'; return state === 'saved' }, e => {
      if (e instanceof SignedOut) {
        fresh();
        if (st.session !== session) again = true; // an old answer: another tab has signed in again since
        else { st.on = false; note = 'You were signed out. Sign in again to keep saving.'; keep() }
      }
      state = 'waiting'; return false;
    }).then(ok => { running = null; paint(); if (again && st.on) { again = false; return sync() } again = false; return ok });
    return running;
  }
  const soon = () => { fresh(); if (st.on) { clearTimeout(timer); timer = setTimeout(sync, 1200) } };

  let google = null;
  const loadGoogle = () => google ??= new Promise((yes, no) => {
    const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => window.google?.accounts?.id ? yes(window.google.accounts.id) : s.onerror();
    s.onerror = () => { google = null; s.remove(); no(new Error('no Google')) };
    document.head.append(s);
  });
  $('savego').onclick = async () => {
    note = ''; $('savego').disabled = true; $('savego').textContent = 'One moment…'; paint();
    try {
      const { googleClientId } = await ask('config');
      if (!googleClientId) note = 'Saving isn’t ready yet. Your names and scores are still kept on this phone.';
      else {
        const id = await loadGoogle();
        // The whole page goes to Google and back. A pop-up wouldn't find its way back to a game on an iPhone's home screen.
        id.initialize({ client_id: googleClientId, ux_mode: 'redirect', login_uri: location.origin + '/api/google' });
        id.renderButton($('googlebtn'), { type: 'standard', theme: 'outline', size: 'large', text: 'continue_with', shape: 'pill' });
        $('savego').hidden = true;
      }
    } catch (e) { note = 'Couldn’t reach the sign-in. Check your connection and try again.' }
    $('savego').disabled = false; $('savego').textContent = 'Save with Google'; paint();
  };
  $('saveleave').onclick = async () => {
    note = '';
    try {
      await sync();
      if (st.on) await ask('sign-out');
      fresh(); st.on = false; note = 'Signed out. The names and scores are still on this phone.';
    } catch (e) { note = 'Signing out needs a connection. Try again in a moment.' }
    keep(); paint();
  };
  let sure = 0;
  const unsure = () => { clearTimeout(sure); sure = 0; $('saveforget').textContent = 'Delete my account' };
  $('saveforget').onclick = async () => {
    if (!sure) { $('saveforget').textContent = 'Tap again to delete it'; sure = setTimeout(unsure, 5000); return }
    unsure(); note = '';
    try {
      await running; await ask('forget'); fresh();
      Object.assign(st, { on: false, account: '', name: '', email: '', rev: 0, base: EMPTY, pending: null });
      note = 'Your account and its saved copy are deleted. The names and scores are still on this phone.';
    } catch (e) { note = 'Couldn’t delete it just now. Check your connection and try again.' }
    keep(); paint();
  };

  const back = /^#(signed-in|sign-in-failed)$/.exec(location.hash)?.[1];
  if (back) {
    history.replaceState(history.state, '', location.pathname);
    if (back === 'signed-in') { Object.assign(st, { on: true, session: crypto.randomUUID() }); keep() } else note = 'Google sign-in didn’t work. Please try again.';
  }
  addEventListener('storage', e => { if (e.key === KEY) { fresh(); paint() } });
  addEventListener('online', () => { look = true; sync() });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) look = true; if (!document.hidden || !same(game.read(), st.base)) sync() });
  paint(); sync();
  if (back) $('savebox').scrollIntoView({ block: 'center' });
  return { changed: soon, idle: () => { if (look) soon() } };
}
