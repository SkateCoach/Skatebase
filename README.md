# TrickLab: record or upload, then analyze

The one loop that matters: pick ollie or kickflip, record up to 10 seconds (or upload a clip), get one fix, one drill and a phase-by-phase read, with an honest confidence level.

## What is in here

| Path | What it does |
| --- | --- |
| `public/index.html` | The mobile web app: trick and stance picker, 10 s recorder with optional 5 s timer, upload, review, results |
| `server.js` | Receives the clip, checks it, runs the analysis, deletes the clip |
| `lib/frames.js` | Finds the moment of most motion and pulls 18 dense frames around it plus 6 overview frames |
| `lib/analyze.js` | Sends frames plus the knowledge base to Claude, validates the JSON reply |
| `kb/ollie.json`, `kb/kickflip.json` | The coaching knowledge base. Edit these, not the code, to change coaching |
| `eval/run.js` | Accuracy test against coach labels |

## Run it on Replit

1. In Replit, choose Import from GitHub and pick SkateCoach/Skatebase.
2. In Secrets, add `ANTHROPIC_API_KEY`. Optional: `MODEL` (default `claude-sonnet-5-5`), `RATE_LIMIT_PER_HOUR` (default 20).
3. Press Run. It installs packages and starts the server (see `.replit`).
4. Open the app on your phone through the Replit HTTPS URL. The camera only works over HTTPS.
5. Check `https://<your-url>/api/health` shows `"key": true`.

## Test accuracy before building anything else

1. Put clips in `eval/clips/`.
2. Copy `eval/labels.example.csv` to `eval/labels.csv` and fill one row per clip from the coach's labels. Mistake IDs are in the `kb` files (O1 to O8, K1 to K9).
3. Run `npm run eval` (or `node eval/run.js eval/clips eval/labels.csv 3`).
4. It prints the six pass/fail numbers from the Phase 0 plan and saves every run to `eval/results-<time>.csv`, including token counts for working out the cost per analysis.

## Known limits

- iPhone Safari records in-app; some older Android browsers may not. Upload always works.
- In-app recording is normal speed. For kickflips, slow-motion clips uploaded from the library give the AI a much better look at the flick.
- The knowledge base is draft v0.1, not yet reviewed by a coach.
- No accounts, payments or history yet, by design.

## Server settings (Replit Secrets)

| Name | Needed | What it does |
| --- | --- | --- |
| Replit AI Integrations (Anthropic) | Yes | Supplies Claude credentials. A plain ANTHROPIC_API_KEY also works |
| DATABASE_URL | Yes for production | Added automatically when you add a Replit PostgreSQL database. Without it, logs go to a file that is lost on redeploy |
| MODEL | No | Defaults to claude-sonnet-4-6 |
| REVIEW_PASSWORD | For /review | Password for the quality review page |
| SUPPORT_EMAIL | For the App Store | Shown on /privacy and /support |
| RATE_LIMIT_PER_HOUR | No | Defaults to 20 analyses per IP per hour |

Public pages: /privacy and /support (used in the App Store listing). Health check: /api/health.

## iPhone app

The native app lives in `mobile/` (Expo). It calls this server's API. See `mobile/README.md`.
