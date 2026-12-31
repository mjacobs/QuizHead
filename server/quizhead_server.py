#!/usr/bin/env python3
"""Optional sign-in for QuizHead: keeps a signed-in person's players, scores and own words in Postgres.

The game never needs this. Caddy serves the game and passes /api/ here (see Caddyfile and start.sh).
It follows Dog Rank's server: Google proves who someone is, and a random token of our own keeps them
signed in. Two environment variables set it up, and without either one sign-in says it isn't available:

  DATABASE_URL      a Postgres address, such as Neon's direct connection string
  GOOGLE_CLIENT_ID  the Google client for this site (public, not a secret)

Needs psycopg 3 and google-auth (py3-psycopg, py3-google-auth and py3-requests on Alpine).
"""
import hashlib
import hmac
import json
import os
import random
import secrets
import sys
import threading
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row

MAX_BODY = 200_000
MAX_PLAYERS = 200
MAX_NAME = 16  # as in the game's name box
MAX_OWN = 20_000
MAX_SCORE = 1_000_000_000
SESSION_DAYS = 180  # a session not used for this long ends
COOKIE = "__Host-quizhead"
KEEP_IDS = 20  # how many recent saves to remember, to recognize one whose reply was lost
GOOGLE_ISSUERS = ("accounts.google.com", "https://accounts.google.com")
EMPTY = {"players": [], "turn": 0, "own": ""}

SCHEMA_LOCK = 0x7175697A  # any number; machines that start at once create the tables one at a time
SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,  -- Google's id for the person, which never changes, unlike their email
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  created TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,      -- sha256 of the token in the cookie; the token itself is never kept
  account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  used TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account);
CREATE TABLE IF NOT EXISTS saves (
  account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,             -- goes up by one with each save, so a phone can tell it is behind
  data JSONB NOT NULL,              -- {players: [{name, score}], turn, own}
  recent TEXT[] NOT NULL,           -- ids of the latest saves
  updated TIMESTAMPTZ NOT NULL DEFAULT now()
);
"""


class BadRequest(Exception):
    pass


class SignInNeeded(Exception):
    pass


class Database:
    """One connection, opened again when the database drops it (Neon does when it sleeps)."""

    def __init__(self, url):
        self.url = url
        self.con = None
        self.tables = False
        self.lock = threading.Lock()

    def connect(self):
        # No prepared statements, so Neon's pooled address works too.
        options = {"autocommit": True, "row_factory": dict_row, "prepare_threshold": None, "connect_timeout": 15}
        if psycopg.pq.version() >= 160000 and not {"sslcert", "sslkey", "sslcertmode"} & conninfo_to_dict(self.url).keys():
            options["sslcertmode"] = "disable"  # else libpq looks for a certificate in the home folder
        con = psycopg.connect(self.url, **options)
        try:
            if not self.tables:
                with con.transaction():
                    con.execute("SELECT pg_advisory_xact_lock(%s)", (SCHEMA_LOCK,))
                    con.execute(SCHEMA)
                self.tables = True
        except BaseException:
            con.close()
            raise
        return con

    def run(self, answer, *args):
        with self.lock:
            for attempt in (1, 2):
                try:
                    if self.con is None or self.con.closed:
                        self.con = self.connect()
                    return answer(self.con, *args)
                except psycopg.OperationalError:
                    if self.con is not None:
                        self.con.close()
                    self.con = None
                    if attempt == 2:
                        raise

    def close(self):
        with self.lock:
            if self.con is not None:
                self.con.close()
            self.con = None


def token_hash(token):
    return hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()


def verify_google(credential, client_id):
    """The claims in a Google ID token, once Google's signature, our client id, expiry and issuer check out."""
    from google.auth.transport.requests import Request  # only signing in needs these
    from google.oauth2 import id_token
    try:
        claims = id_token.verify_oauth2_token(credential, Request(), client_id)
    except ValueError as e:
        raise BadRequest(f"bad sign-in: {e}")
    if claims.get("iss") not in GOOGLE_ISSUERS:
        raise BadRequest("bad sign-in: wrong issuer")
    return claims


def sign_in(con, claims):
    """Make or update the account for these Google claims and start a session. Returns its token."""
    if not claims.get("sub") or not claims.get("email") or not claims.get("email_verified"):
        raise BadRequest("bad sign-in: no verified email")
    email = str(claims["email"]).strip().lower()
    name = str(claims.get("given_name") or claims.get("name") or email.split("@")[0]).strip()[:60]
    token = secrets.token_urlsafe(32)
    with con.transaction():
        account = con.execute(
            "INSERT INTO accounts (id, google_sub, email, name) VALUES (%s, %s, %s, %s) "
            "ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email, name = excluded.name RETURNING id",
            (secrets.token_hex(16), str(claims["sub"]), email, name)).fetchone()["id"]
        con.execute("DELETE FROM sessions WHERE used < now() - make_interval(days => %s)", (SESSION_DAYS,))
        con.execute("INSERT INTO sessions (token_hash, account) VALUES (%s, %s)", (token_hash(token), account))
    return token


def account_for(con, token):
    row = token and con.execute(
        "SELECT a.id, a.name, a.email, s.used < now() - interval '1 day' AS stale FROM sessions s "
        "JOIN accounts a ON a.id = s.account WHERE s.token_hash = %s AND s.used > now() - make_interval(days => %s)",
        (token_hash(token), SESSION_DAYS)).fetchone()
    if not row:
        raise SignInNeeded()
    if row["stale"]:  # once a day is enough to keep it going
        con.execute("UPDATE sessions SET used = now() WHERE token_hash = %s", (token_hash(token),))
    return row


def saved(con, account, save_id):
    row = con.execute("SELECT rev, data, recent FROM saves WHERE account = %s", (account,)).fetchone()
    if not row:
        return {"rev": 0, "data": EMPTY, "applied": False}
    return {"rev": row["rev"], "data": row["data"], "applied": save_id in row["recent"]}


def load(con, token, body):
    """What is saved, and whether the save called `id`, whose reply the phone never got, went in."""
    a = account_for(con, token)
    return {"account": a["id"], "name": a["name"], "email": a["email"], **saved(con, a["id"], body.get("id"))}


def whole(value, low, high):
    return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high


def clean_save(data):
    """The parts of a save we keep, or BadRequest."""
    if not isinstance(data, dict):
        raise BadRequest("bad save")
    players, turn, own = data.get("players"), data.get("turn"), data.get("own")
    if not isinstance(players, list) or len(players) > MAX_PLAYERS:
        raise BadRequest("bad players")
    kept = []
    for p in players:
        if not isinstance(p, dict) or not isinstance(p.get("name"), str) or not 0 < len(p["name"]) <= MAX_NAME * 2 \
                or not whole(p.get("score"), -MAX_SCORE, MAX_SCORE):
            raise BadRequest("bad player")
        kept.append({"name": p["name"], "score": p["score"]})
    if not whole(turn, 0, MAX_SCORE) or not isinstance(own, str) or len(own) > MAX_OWN:
        raise BadRequest("bad save")
    return {"players": kept, "turn": turn, "own": own}


def save(con, token, body):
    """Keep a save made on top of `rev`. If another phone saved since, keep nothing and say so."""
    a = account_for(con, token)
    save_id, rev, data = body.get("id"), body.get("rev"), clean_save(body.get("data"))
    if not isinstance(save_id, str) or not 8 <= len(save_id) <= 64 or not whole(rev, 0, 2_000_000_000):
        raise BadRequest("bad save")
    text = json.dumps(data)
    if rev == 0:
        done = con.execute(
            "INSERT INTO saves (account, rev, data, recent) VALUES (%s, 1, %s::jsonb, ARRAY[%s]) "
            "ON CONFLICT DO NOTHING RETURNING rev", (a["id"], text, save_id)).fetchone()
    else:
        done = con.execute(
            "UPDATE saves SET rev = rev + 1, data = %s::jsonb, recent = (ARRAY[%s] || recent)[1:%s], updated = now() "
            "WHERE account = %s AND rev = %s RETURNING rev", (text, save_id, KEEP_IDS, a["id"], rev)).fetchone()
    return {"rev": done["rev"]} if done else {"behind": True}


def sign_out(con, token, body):
    con.execute("DELETE FROM sessions WHERE token_hash = %s", (token_hash(token or ""),))
    return {"ok": True}


def forget(con, token, body):
    """Delete the account with everything saved in it, and sign it out everywhere."""
    con.execute("DELETE FROM accounts WHERE id = %s", (account_for(con, token)["id"],))
    return {"ok": True}


# Reviewed samples in Family trivia's question=answer format, from easy to tricky.
TRIVIA = {
    "Animals": [
        "What pet says meow?=Cat",
        "What animal has a long trunk?=Elephant",
        "What farm animal says moo?=Cow",
        "What animal hops and has long ears?=Rabbit",
        "What do we call a baby dog?=Puppy",
        "Which striped animal looks like a horse?=Zebra",
        "What do bees make from nectar?=Honey",
        "Which bird waddles on ice but cannot fly?=Penguin",
        "How many legs does a spider have?=Eight",
        "Which bear loves to eat bamboo?=Giant panda",
        "What does a tadpole grow into?=Frog or toad",
        "What is the tallest animal on land?=Giraffe",
        "Which mammal can fly by flapping its wings?=Bat",
        "How many hearts does an octopus have?=Three",
        "What is a group of lions called?=A pride",
        "What is the biggest animal on Earth?=Blue whale",
        "What do fish use to breathe underwater?=Gills",
        "What is a baby kangaroo called?=Joey",
    ],
    "Space": [
        "What planet do we live on?=Earth",
        "What shines in the sky and warms us by day?=The Sun",
        "What do you ride to blast off into space?=A rocket",
        "What twinkles in the night sky?=Stars",
        "What do astronauts wear on a spacewalk?=Spacesuits",
        "What looks like a banana in the sky on some nights?=The Moon",
        "Which planet is known as the red planet?=Mars",
        "What tool helps us see faraway stars up close?=Telescope",
        "What do we call a person who travels into space?=Astronaut",
        "What shape is a full Moon?=A circle",
        "Which planet is famous for its big bright rings?=Saturn",
        "What pulls us back down when we jump?=Gravity",
        "Which planet is biggest in our solar system?=Jupiter",
        "Which planet is closest to the Sun?=Mercury",
        "What is the name of our galaxy?=The Milky Way",
        "How many moons does Mars have?=Two",
        "Which planet is hottest in our solar system?=Venus",
        "How long does Earth take to orbit the Sun?=One year",
    ],
    "Dinosaurs": [
        "Did baby dinosaurs hatch from eggs or apples?=Eggs",
        "Which had tiny arms, T. rex or an octopus?=T. rex",
        "What did a plant-eating dinosaur munch on?=Plants",
        "Did long necks help dinosaurs reach leaves high or low?=High",
        "What did dinosaur feet leave in the mud?=Footprints",
        "Did T. rex walk on two legs or six?=Two",
        "How many horns were on a Triceratops face?=Three",
        "Which dinosaur had big plates along its back?=Stegosaurus",
        "What do we call dinosaur bones preserved in rock?=Fossils",
        "Did T. rex have sharp teeth or a duck bill?=Sharp teeth",
        "Which had a longer neck, Brachiosaurus or T. rex?=Brachiosaurus",
        "What did some dinosaurs have in common with birds on the outside?=Feathers",
        "Which armored dinosaur had a big club on its tail?=Ankylosaurus",
        "Which living animals are dinosaurs?=Birds",
        "What is the full name of T. rex?=Tyrannosaurus rex",
        "Which dinosaur had a tall sail on its back and a long snout?=Spinosaurus",
        "What do we call a scientist who studies fossils?=Paleontologist",
        "What do we call a dinosaur that ate only plants?=Herbivore",
    ],
}


def generate_trivia(topic, age):
    """Fake host. Shift the pool toward trickier questions as the youngest player gets older."""
    first = min(6, max(0, age - 6))
    return random.sample(TRIVIA[topic][first:first + 12], 10)


def trivia(con, token, body):
    account_for(con, token)
    topic, age = body.get("topic"), body.get("age")
    if not isinstance(topic, str) or topic not in TRIVIA or not whole(age, 1, 120):
        raise BadRequest("choose a topic and age")
    cards = generate_trivia(topic, age)
    # Only the reviewed pairs for this topic may leave the fake host.
    if (not isinstance(cards, list) or len(cards) != 10
            or any(card not in TRIVIA[topic] for card in cards) or len(set(cards)) != 10):
        raise BadRequest("invalid trivia")
    return {"cards": cards}


ANSWERS = {"/api/trivia": trivia, "/api/load": load, "/api/save": save, "/api/sign-out": sign_out, "/api/forget": forget}
ENDS_SESSION = ("/api/sign-out", "/api/forget")


def make_server(port, url="", client_id="", verify=verify_google):
    database = Database(url) if url else None

    class Handler(BaseHTTPRequestHandler):
        timeout = 20

        def reply(self, status, data=None, headers=()):
            out = b"" if data is None else json.dumps(data).encode()
            self.send_response(status)
            for k, v in (("Content-Type", "application/json"), ("Cache-Control", "no-store"), *headers):
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def cookie(self, name):
            try:
                found = SimpleCookie(self.headers.get("Cookie") or "").get(name)
            except CookieError:
                return ""
            return found.value if found else ""

        def set_cookie(self, token):
            age = SESSION_DAYS * 86400 if token else 0
            return ("Set-Cookie", f"{COOKIE}={token}; Path=/; Max-Age={age}; Secure; HttpOnly; SameSite=Lax")

        def do_GET(self):
            # Leaves the database alone, so health checks don't keep Neon awake.
            self.reply(*((200, {"ok": True}) if self.path == "/api/health" else (404, {"error": "not found"})))

        def do_POST(self):
            try:
                size = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                size = -1
            if not 0 <= size <= MAX_BODY:
                self.close_connection = True
                return self.reply(413, {"error": "too big"})
            raw = self.rfile.read(size)
            try:
                if self.path == "/api/google":
                    return self.google(raw)
                self.json(raw)
            except SignInNeeded:
                self.reply(401, {"error": "sign in first"})
            except (BadRequest, ValueError, RecursionError, psycopg.DataError) as e:
                self.reply(400, {"error": str(e)[:200]})
            except psycopg.Error as e:
                self.log_error("database trouble: %s", e)
                self.reply(503, {"error": "database unavailable"})  # the phone keeps its copy and tries later

        def json(self, raw):
            # Another site can't send this content type here without asking first, which we never allow.
            if (self.headers.get("Content-Type") or "").partition(";")[0].strip().lower() != "application/json":
                raise BadRequest("send JSON")
            origin = self.headers.get("Origin")
            if origin and urlsplit(origin).netloc != self.headers.get("Host"):
                raise BadRequest("wrong site")
            if self.path == "/api/config":
                return self.reply(200, {"googleClientId": client_id if database else ""})
            if self.path not in ANSWERS:
                return self.reply(404, {"error": "not found"})
            if not database:
                return self.reply(503, {"error": "saving isn't set up"})
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise BadRequest("bad body")
            token = self.cookie(COOKIE)
            result = database.run(ANSWERS[self.path], token, body)
            headers = []
            if self.path in ENDS_SESSION:
                headers = [self.set_cookie("")]
            elif self.path == "/api/load":
                headers = [self.set_cookie(token)]  # the cookie lasts as long as the session does
            self.reply(409 if result.get("behind") else 200, result, headers)

        def google(self, raw):
            """Google's button sends the browser here with a signed credential. Go back to the game, signed in or not."""
            try:
                if not database or not client_id:
                    raise BadRequest("sign-in isn't set up")
                form = parse_qs(raw.decode("ascii"))
                credential, sent = form.get("credential", [""])[0], form.get("g_csrf_token", [""])[0]
                # Google's script leaves the same value in a cookie, which another site can't do.
                if not sent or not hmac.compare_digest(sent.encode(), self.cookie("g_csrf_token").encode()):
                    raise BadRequest("the sign-in didn't start here")
                if not credential or len(credential) > 8192:
                    raise BadRequest("no credential")
                token = database.run(sign_in, verify(credential, client_id))
            except Exception as e:  # Google's keys may be out of reach, too; whatever it was, the game goes on
                self.log_error("sign-in failed: %s: %s", type(e).__name__, e)
                return self.reply(303, headers=[("Location", "/#sign-in-failed")])
            self.reply(303, headers=[("Location", "/#signed-in"), self.set_cookie(token)])

        def log_request(self, *args):
            pass  # errors still go to the log

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.database = database
    return server


def main():
    server = make_server(int(os.environ.get("PORT") or 8787), os.environ.get("DATABASE_URL") or "",
                         (os.environ.get("GOOGLE_CLIENT_ID") or "").strip())
    if not server.database:
        print("DATABASE_URL isn't set, so nobody can sign in. The game itself works.", file=sys.stderr, flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
