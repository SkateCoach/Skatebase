# TrickLab iPhone app (Expo)

Native client for the TrickLab server in the repo root. No backend code lives here.

The server address is set in `app.json` (`expo.extra.apiBaseUrl`): https://skate-base.replit.app

- Bundle identifier: `com.tricklab.app` (permanent once published)
- Expo SDK 58, single screen file `App.js`
- Screens: AI consent, home (trick, stance), record (10 s, optional 5 s timer), upload (iOS trim), preview, analyzing (upload %), result (replay of the key moment at 0.25x, fix, drill, phases, confidence, feedback), settings (stance, withdraw consent, privacy, support)
- Sends `source=ios` and an `idempotency_key` per clip, so a retry never runs a second analysis

Run locally: `npm install`, then `npx expo start` and scan the QR code with Expo Go.
