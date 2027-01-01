"""Run with a throwaway Postgres: QUIZHEAD_TEST_DATABASE_URL=postgresql://... python3 -m unittest discover server"""
import http.client
import json
import os
import sys
import threading
import unittest
import uuid

sys.path.insert(0, os.path.dirname(__file__))
import psycopg  # noqa: E402

import quizhead_server as q  # noqa: E402

URL = os.environ.get("QUIZHEAD_TEST_DATABASE_URL")
ANA = {"sub": "1", "email": "Ana@example.com", "email_verified": True, "given_name": "Ana"}
BEN = {"sub": "2", "email": "ben@example.com", "email_verified": True, "given_name": "Ben"}
DATA = {"players": [{"name": "Zoë", "score": 3}], "turn": 0, "own": "Grandma's soup"}


def fake_google(credential, client_id):
    if credential not in ("ana", "ben"):
        raise q.BadRequest("bad sign-in")
    return ANA if credential == "ana" else BEN


class Served(unittest.TestCase):
    def start(self, url, client_id):
        self.server = q.make_server(0, url, client_id, fake_google)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        if self.server.database:
            self.addCleanup(self.server.database.close)

    def post(self, path, body, cookie="", **headers):
        con = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1])
        raw = body if isinstance(body, str) else json.dumps(body)
        con.request("POST", "/api/" + path, raw, {"Content-Type": "application/json", "Cookie": cookie, **headers})
        r = con.getresponse()
        text = r.read()
        con.close()
        return r, json.loads(text) if text else None


@unittest.skipUnless(URL, "needs QUIZHEAD_TEST_DATABASE_URL")
class Saving(Served):
    def setUp(self):
        with psycopg.connect(URL, autocommit=True) as con:
            con.execute("DROP TABLE IF EXISTS saves, sessions, accounts")
        self.start(URL, "client")

    def sign_in(self, who="ana"):
        r, _ = self.post("google", f"credential={who}&g_csrf_token=x", "g_csrf_token=x", **{"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual((r.status, r.headers["Location"]), (303, "/#signed-in"))
        cookie = r.headers["Set-Cookie"]
        for part in ("Secure", "HttpOnly", "SameSite=Lax", "Path=/"):
            self.assertIn(part, cookie)
        return cookie.split(";")[0]

    def save(self, cookie, rev, data=DATA, save_id=None):
        r, body = self.post("save", {"id": save_id or str(uuid.uuid4()), "rev": rev, "data": data}, cookie)
        return r.status, body

    def test_saves_and_loads(self):
        a = self.sign_in()
        _, got = self.post("load", {}, a)
        self.assertEqual((got["rev"], got["email"], got["name"]), (0, "ana@example.com", "Ana"))
        self.assertEqual(self.save(a, 0), (200, {"rev": 1}))
        _, got = self.post("load", {}, self.sign_in())  # another phone
        self.assertEqual((got["rev"], got["data"]), (1, DATA))

    def test_a_phone_that_is_behind_keeps_nothing(self):
        a = self.sign_in()
        self.save(a, 0)
        self.assertEqual(self.save(a, 0), (409, {"behind": True}))
        self.save(a, 1)
        self.assertEqual(self.save(a, 1), (409, {"behind": True}))

    def test_knows_a_save_whose_reply_was_lost(self):
        a = self.sign_in()
        self.save(a, 0, save_id="first-one")
        self.save(a, 1)
        self.assertTrue(self.post("load", {"id": "first-one"}, a)[1]["applied"])
        # The server repeats a save when the database drops the connection just after keeping it.
        self.assertEqual(self.save(a, 1, save_id="first-one"), (409, {"behind": True}))
        self.assertTrue(self.post("load", {"id": "first-one"}, a)[1]["applied"])
        self.assertFalse(self.post("load", {"id": "never-came"}, a)[1]["applied"])

    def test_accounts_are_apart(self):
        a, b = self.sign_in("ana"), self.sign_in("ben")
        self.save(a, 0)
        self.assertEqual(self.post("load", {}, b)[1]["rev"], 0)
        self.post("forget", {}, b)
        self.assertEqual(self.post("load", {}, a)[1]["rev"], 1)

    def test_a_save_made_for_another_account_changes_nothing(self):
        a, b = self.sign_in("ana"), self.sign_in("ben")
        self.save(a, 0)
        self.save(b, 0)
        account = self.post("load", {}, a)[1]["account"]
        body = {"id": "from-ana", "account": account, "rev": 1, "data": {**DATA, "players": []}}
        r, got = self.post("save", body, b)
        self.assertEqual((r.status, got), (409, {"behind": True}))
        self.assertEqual(self.post("load", {}, b)[1]["data"], DATA)
        self.assertEqual(self.post("save", body, a)[1], {"rev": 2})

    def test_sign_out_and_delete(self):
        a, other = self.sign_in(), self.sign_in()
        self.save(a, 0)
        self.assertIn("Max-Age=0", self.post("sign-out", {}, a)[0].headers["Set-Cookie"])
        self.assertEqual(self.post("load", {}, a)[0].status, 401)
        self.assertEqual(self.post("forget", {}, other)[0].status, 200)
        self.assertEqual(self.post("load", {}, other)[0].status, 401)
        self.assertEqual(self.post("load", {}, self.sign_in())[1]["rev"], 0)

    def test_old_sessions_end(self):
        a = self.sign_in()
        with psycopg.connect(URL, autocommit=True) as con:
            con.execute("UPDATE sessions SET used = now() - interval '181 days'")
        self.assertEqual(self.post("load", {}, a)[0].status, 401)

    def test_refuses_sign_ins_that_did_not_start_here(self):
        for body, cookie in (("credential=ana&g_csrf_token=x", ""), ("credential=ana&g_csrf_token=x", "g_csrf_token=y"),
                             ("credential=ana", "g_csrf_token="), ("credential=eve&g_csrf_token=x", "g_csrf_token=x")):
            r, _ = self.post("google", body, cookie)
            self.assertEqual((r.headers["Location"], r.headers["Set-Cookie"]), ("/#sign-in-failed", None))

    def test_refuses_other_sites_and_nonsense(self):
        a = self.sign_in()
        self.assertEqual(self.post("load", {}, a, **{"Content-Type": "text/plain"})[0].status, 400)
        self.assertEqual(self.post("load", {}, a, Origin="https://evil.example")[0].status, 400)
        self.assertEqual(self.post("load", {}, "")[0].status, 401)
        self.assertEqual(self.post("load", "[]", a)[0].status, 400)
        self.assertEqual(self.post("load", "{", a)[0].status, 400)
        for bad in ({}, {**DATA, "turn": -1}, {**DATA, "turn": True}, {**DATA, "own": "x" * 20001},
                    {**DATA, "players": [{"name": "", "score": 1}]}, {**DATA, "players": [{"name": "A", "score": 1.5}]},
                    {**DATA, "own": "\0"}, {**DATA, "own": "\ud800"}, {**DATA, "players": [{"name": "A", "score": 1}] * 201}):
            self.assertEqual(self.save(a, 0, bad)[0], 400, bad)
        self.assertEqual(self.save(a, 0)[0], 200)  # and the connection still works

    def test_two_tabs_resume_one_offline_round(self):
        import subprocess
        cookie = self.sign_in()
        subprocess.run(["node", "--input-type=module", "-e", r"""
          import { readFileSync } from 'node:fs';
          const { start } = await import('data:text/javascript,' + encodeURIComponent(readFileSync('account.js', 'utf8')));
          const [origin, cookie] = process.argv.slice(1);
          const http = fetch;
          const send = (path, opts) => http(origin + path, { ...opts, headers: { ...opts.headers, cookie } });
          const storage = new Map(), ui = {}, events = {};
          globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) };
          globalThis.document = { getElementById: k => ui[k] ??= { scrollIntoView() {} },
            addEventListener: (k, handler) => events[k] = handler };
          globalThis.addEventListener = document.addEventListener;
          globalThis.location = { hash: '#signed-in' };
          globalThis.history = { replaceState() { location.hash = '' } };
          const open = () => {
            let data = JSON.parse(localStorage.getItem('forehead'));
            const write = next => {
              data = next;
              localStorage.setItem('forehead', JSON.stringify(data));
              account.changed();
            };
            const account = start({ read: () => structuredClone(data), write, idle: () => true });
            return { online: events.online, write };
          };
          // Only one tab is making requests at a time.
          let finished;
          ui.savestate = { set textContent(s) {
            if (s.startsWith('Everything is saved') || s.startsWith('Not saved yet')) finished(s);
          } };
          const run = action => new Promise(resolve => { finished = resolve; action() });
          const game = score => ({ players: [{ name: 'Jo', score }], turn: 0, own: '' });
          globalThis.fetch = send;
          localStorage.setItem('forehead', JSON.stringify(game(3)));
          await run(open); // sign in and save the initial score

          // Reopen while offline. Win two points, then open the same game in another tab.
          globalThis.fetch = async () => { throw new TypeError('offline') };
          let first, second;
          await run(() => { first = open() });
          first.write(game(5));
          await run(() => { second = open() });

          // Deliver the second online event after the first tab has finished saving.
          globalThis.fetch = send;
          await run(first.online);
          await run(second.online);
        """, f"http://127.0.0.1:{self.server.server_address[1]}", cookie], check=True, timeout=12)
        _, got = self.post("load", {}, cookie)
        self.assertEqual(got["data"]["players"], [{"name": "Jo", "score": 5}])

    def test_opens_a_dropped_connection_again(self):
        a = self.sign_in()
        self.server.database.con.close()
        self.assertEqual(self.post("load", {}, a)[0].status, 200)


class NotSetUp(Served):
    def setUp(self):
        self.start("", "client")

    def test_says_so(self):
        self.assertEqual(self.post("config", {})[1], {"googleClientId": ""})
        self.assertEqual(self.post("load", {})[0].status, 503)


if __name__ == "__main__":
    unittest.main()
