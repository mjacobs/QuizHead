# QuizHead

![A family in a queue giving clues for the word penguin](icons/demo.png)

A family game for waiting in line. One person holds the phone on their forehead, everyone else plays to what they see, and the holder tilts the phone to keep score.

It is a plain web page with no build step. It installs to the home screen on Android and iPhone and works offline.

## Install

- **Android (Chrome):** open the site and tap **Add to home screen**.
- **iPhone (Safari):** open the site, tap **Share**, then **Add to Home Screen**.

## Files

- `index.html`: the whole game. The cards are the lists near the top of the script (`DECKS`, `ACT`, `FIVE`, `QUIZ`, `PICK`).
- `sw.js`: offline support. Changes show up the second time the app is opened.
- `manifest.webmanifest`, `icons/`: how it looks when installed. `icons/demo.png` is the picture shown when someone shares the link.
- `fonts/`: Lilita One and Nunito, under the SIL Open Font License.

Player names, scores and your own words are saved only on your phone.

## Deploy

Merging to `main` updates <https://quizhead.fly.dev/> by itself: `.github/workflows/deploy.yml` checks the files, deploys to [Fly](https://fly.io), and confirms that the live page matches. A change to this README alone doesn't deploy.

The old address, <https://forehead-quiz.fly.dev/>, is a separate Fly app that runs an earlier copy of the same files and points people to the new address. The workflow doesn't touch it.

The site is a small Caddy file server. `Dockerfile` lists the files that are served, so add new ones there.

The workflow signs in with the `FLY_API_TOKEN` repository secret, a deploy token that only reaches this app and lasts a year. To replace it:

```
fly tokens create deploy -a quizhead -n github-actions -x 8760h | gh secret set FLY_API_TOKEN --repo mjacobs/forehead-quiz
```

To deploy by hand from this folder: `fly deploy --remote-only --ha=false`.

## Run it locally

```
python3 -m http.server 8000
```

Then open http://localhost:8000. On a computer, the up and down arrow keys stand in for tilting. Tilt on a phone needs https.
