# QuizHead

![A family in a queue giving clues for the word penguin](icons/demo.png)

A family game for waiting in line. One person holds the phone on their forehead, everyone else plays to what they see, and the holder tilts the phone to keep score.

## "Install" (or, don't)

- **Android (Chrome):** open the site and tap **Add to home screen**.
- **iPhone (Safari):** open the site, tap **Share**, then **Add to Home Screen**.

## Files

- `index.html`: the whole game. The cards are the lists near the top of the script (`DECKS`, `ACT`, `FIVE`, `QUIZ`, `PICK`).
- `sw.js`: offline support. Changes show up the second time the app is opened.
- `manifest.webmanifest`, `icons/`: how it looks when installed. `icons/demo.png` is the picture shown when someone shares the link.
- `fonts/`: Lilita One and Nunito, under the SIL Open Font License.

- `account.js`, `server/quizhead_server.py`: the optional sign-in, below.
- `privacy.html`, `terms.html`: what is kept, and the terms. Google's sign-in screen links to both. Keep it true when that changes.

Player names, scores and your own words are saved on your phone, and nowhere else unless you sign in.

## Optional sign-in

"Save with Google" on the start screen keeps players, scores and own words in a Postgres database, so another phone can have them too. It works the way Dog Rank's does: Google proves who someone is, and the server keeps its own session. The phone's copy comes first, so the game is the same signed out, offline, or with the server down.

- When two phones changed something, points won on both add up, and players and words added on either are kept (`merge` in `account.js`).
- The database is the Neon project `quizhead` (`aws-us-west-2`, near the Fly app). The server makes its tables on first use. Health checks leave it alone, so it can sleep.
- The server reads two Fly secrets. Without them the game works and signing in says it isn't ready:
  - `DATABASE_URL`: Neon's direct connection string.
  - `GOOGLE_CLIENT_ID`: a Google web client with `https://quizhead.fly.dev` as an authorized JavaScript origin and `https://quizhead.fly.dev/api/google` as an authorized redirect URI. It is public, not a secret.

## Tests

```
node --test test/*.mjs
QUIZHEAD_TEST_DATABASE_URL=postgresql://... python3 -m unittest discover server   # a throwaway Postgres; its tables are dropped
```

The Node tests run the round timer and the account sync without a browser. To also play through the reload, two-tab, storage and sign-in cases in Chromium, use an existing Playwright installation and set `CHROMIUM_PATH` to the browser executable.

```
CHROMIUM_PATH=/path/to/chromium node --test test/end-reload.test.mjs
```

## Deploy

Merging to `main` updates <https://quizhead.fly.dev/> by itself: `.github/workflows/deploy.yml` checks the files, deploys to [Fly](https://fly.io), and confirms that the live page matches. A change to this README alone doesn't deploy.

The old address, <https://forehead-quiz.fly.dev/>, is a separate Fly app that runs an earlier copy of the same files and points people to the new address. The workflow doesn't touch it.

The site is a small Caddy file server, with the sign-in service behind `/api/`. `Dockerfile` lists the files that are served, so add new ones there.

The workflow signs in with the `FLY_API_TOKEN` repository secret, a deploy token that only reaches this app and lasts a year. To replace it:

```
fly tokens create deploy -a quizhead -n github-actions -x 8760h | gh secret set FLY_API_TOKEN --repo mjacobs/QuizHead
```

To deploy by hand from this folder: `fly deploy --remote-only --ha=false`.

## Run it locally

```
python3 -m http.server 8000
```

Then open http://localhost:8000. Signing in needs the server, so it won't work there. On a computer, the up and down arrow keys stand in for tilting. Tilt on a phone needs https.
