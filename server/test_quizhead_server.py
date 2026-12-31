"""Run with a throwaway Postgres: QUIZHEAD_TEST_DATABASE_URL=postgresql://... python3 -m unittest discover server"""
import http.client
import json
import os
import sys
import threading
import unittest
import uuid
from unittest.mock import Mock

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
    def start(self, url, client_id, **options):
        self.server = q.make_server(0, url, client_id, fake_google, **options)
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


class SignedIn(Served):
    def setUp(self):
        with psycopg.connect(URL, autocommit=True) as con:
            con.execute("DROP TABLE IF EXISTS saves, sessions, accounts")

    def sign_in(self, who="ana"):
        r, _ = self.post("google", f"credential={who}&g_csrf_token=x", "g_csrf_token=x", **{"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual((r.status, r.headers["Location"]), (303, "/#signed-in"))
        cookie = r.headers["Set-Cookie"]
        for part in ("Secure", "HttpOnly", "SameSite=Lax", "Path=/"):
            self.assertIn(part, cookie)
        return cookie.split(";")[0]


@unittest.skipUnless(URL, "needs QUIZHEAD_TEST_DATABASE_URL")
class Saving(SignedIn):
    def setUp(self):
        super().setUp()
        self.start(URL, "client")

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
        self.assertEqual(self.post("cards", {"topic": "beach", "age": "6-8"})[0].status, 503)


@unittest.skipUnless(URL, "needs QUIZHEAD_TEST_DATABASE_URL")
class CardMaking(SignedIn):
    def test_default_sample_packs_vary_by_topic_and_age(self):
        self.start(URL, "client")
        cookie = self.sign_in()
        beach = {"topic": "our beach trip", "age": "6-8"}
        r, young = self.post("cards", beach, cookie)
        self.assertEqual(r.status, 200)
        self.assertEqual(len(set(young["cards"])), 25)
        self.assertIn("Sandcastle", young["cards"])
        self.assertFalse(young["mixed"])
        for other in ({"topic": "dinosaurs", "age": "6-8"}, {**beach, "age": "13+"}):
            r, pack = self.post("cards", other, cookie)
            self.assertEqual(r.status, 200)
            self.assertNotEqual(pack["cards"], young["cards"])
        r, mixed = self.post("cards", {"topic": "<private trip name>", "age": "9-12"}, cookie)
        self.assertEqual(r.status, 200)
        self.assertTrue(mixed["mixed"])
        self.assertNotIn("private trip name", json.dumps(mixed))

    def test_card_making_needs_an_active_session(self):
        generate = Mock()
        self.start(URL, "client", card_generator=generate)
        cookie = self.sign_in()
        self.assertEqual(self.post("sign-out", {}, cookie)[0].status, 200)
        body = {"topic": "beach", "age": "6-8"}
        for session in ("", cookie):
            with self.subTest(session_present=bool(session)):
                r, got = self.post("cards", body, session)
                self.assertEqual((r.status, got), (401, {"error": "sign in first"}))
        generate.assert_not_called()

    def test_rejects_bad_card_requests_before_generating(self):
        generate = Mock()
        self.start(URL, "client", card_generator=generate)
        cookie = self.sign_in()
        for body in (
            {}, {"topic": "  ", "age": "6-8"}, {"topic": "x" * 81, "age": "6-8"},
            {"topic": "beach", "age": 6}, {"topic": "beach", "age": "5"},
        ):
            self.assertEqual(self.post("cards", body, cookie)[0].status, 400)
        self.assertEqual(self.post("cards", {"topic": "beach", "age": "6-8"}, cookie,
                                   Origin="https://example.test")[0].status, 400)
        generate.assert_not_called()

    def test_rejects_bad_packs_without_returning_any_cards(self):
        generate = Mock()
        self.start(URL, "client", card_generator=generate)
        cookie = self.sign_in()
        good = [f"Card {n}" for n in range(25)]
        packs = [
            "bad response", {"cards": good, "mixed": "yes"}, {"cards": good[:-1], "mixed": False},
            *({"cards": good[:-1] + [bad], "mixed": False}
              for bad in ("<b>Crab</b>", "Line\nBreak", " Card", "a" * 61, "card 0", 25)),
        ]
        for pack in packs:
            with self.subTest(pack=pack):
                generate.return_value = pack
                r, got = self.post("cards", {"topic": "beach", "age": "6-8"}, cookie)
                self.assertEqual((r.status, got), (502, {"error": "cards unavailable"}))


if __name__ == "__main__":
    unittest.main()
