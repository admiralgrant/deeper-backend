# Deeper — Backend

Backend for the Deeper app (Bible quiz, word scramble, verse of the day, live group quizzes).

- Frontend (PWA): https://admiralgrant.github.io/bible-quest/ (repo `admiralgrant/bible-quest`)
- Backend: Node.js + ws + node:sqlite + bcryptjs, exposed through a Cloudflare quick tunnel.

## Run

```
cd /root/bible-quest-server
npm install        # ws, bcryptjs
node server.js     # port 8844
```

Env: reads RESEND_API_KEY from /root/omnicrm/apps/api/.env (shared Resend account).

## Endpoints

- POST /auth/register {email, password} → sends verification email (Resend)
- POST /auth/login {email, password} → {token, user} (403 needs_verification if unverified)
- GET /auth/verify?token=... → verifies the email
- POST /auth/resend {email} → resends verification
- GET /me (Bearer token) → profile + stats (games played, best per mode)
- POST /events (Bearer token) {kind, mode, score, correct, total} → records a finished game
- GET /stats → public counters: users, all-time games, today, per mode
- GET /leaderboard → top 10 by games played
- POST /create {hostName, questions} → live room code
- WS /room?code=&name=&role=host|player → live group quiz protocol (start/next/reveal, answers, results, leaderboard; 30s auto-reveal, rooms expire after 6h)

## Sheet sync

- `sync-deeper-sheet.sh` drains `sheet_sync_queue` (signup / verified / sign_in events) into the "Deeper - Accounts & Signups" Google Sheet, tab Sheet1 columns A–E.
- Host crontab backstop: `*/15 * * * * /root/bible-quest-server/sync-deeper-sheet.sh`

## Database

SQLite at `/root/bible-quest-server/deeper.db`: users, sessions, events, sheet_sync_queue.
