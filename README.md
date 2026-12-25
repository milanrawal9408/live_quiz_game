# 9 PM Live Quiz Show (`live-quiz-game`)

A complete, runnable **MERN + Socket.IO** monorepo for a live 9 PM trivia show featuring a server-authoritative 10-second question window, speed + accuracy scoring, atomic double-answer prevention, `localStorage`-backed session reconnection, live leaderboards, and a pitch-black/graphite dark & light responsive UI.

---

## Design Note: Scaling to 100,000 Concurrent Players

To take this exact MERN + Socket.IO architecture from a single Node instance to **100,000 concurrent 9 PM players**, apply the following six horizontal scaling mechanisms:

1. **Stateless Socket.IO Gateways + Redis Pub/Sub Adapter (`@socket.io/redis-adapter`)**: Terminate TLS at an L4/L7 load balancer (sticky sessions only for initial HTTP long-polling handshake, or WebSocket-only upgrade) across 15–25 stateless Node.js gateway pods (~5k–8k open WebSockets per pod). Connect all pods via the Redis Pub/Sub adapter (or Redis Streams sharded adapter) so a single `host:send_question` broadcast fans out cleanly across every gateway without per-node state affinity.
2. **Redis Hot State, Atomic Locks & Sorted Sets (`ZSET`) with Async MongoDB Flush**: Keep the 10-second hot path completely off MongoDB's primary write lock. Validate active question windows from Redis hashes, enforce single-answer locks with `SET quiz:{id}:q:{idx}:lock:{playerId} 1 NX EX 3600`, and update scores + rankings in $O(\log N)$ via a Redis Lua script into a Sorted Set (`ZSET` with composite score `points * 1e7 + (9999999 - totalResponseMs)`). Stream `Answer` documents and `Player` score deltas asynchronously to MongoDB through a worker queue (BullMQ / Redis Streams) in bulk `insertMany` / `bulkWrite` batches while preserving the `{ quizId, questionIndex, playerId }` unique compound index as the durable source of truth.
3. **Server-Authoritative Timing & Clock-Skew Compensation**: Never trust client timestamps. The control-plane leader stamps `startedAt = Date.now()` and `expiresAt = startedAt + 10000` (plus configurable `ANSWER_GRACE_MS` for last-mile mobile jitter), clamping speed bonuses to `expiresAt` and rejecting any packet received after `expiresAt + graceMs` with `LATE_ANSWER`. Including `serverNow` in every sync/question payload lets clients compute `clockOffsetMs = serverNow - Date.now()` for an accurate local countdown bar regardless of device clock drift.
4. **End-to-End Idempotency & Anti-Cheat Guards**: Strip `correctOptionIndex` and `explanation` from `question_started` and `rejoin_state` payloads until `question_ended`. Pair Redis `SET NX` locks with MongoDB's unique compound index `{ quizId, questionIndex, playerId }`, per-socket token-bucket rate limiting (`SocketRateLimiter`), and client-side leading-edge tap locks so double-taps, replay scripts, and network retries cannot double-score.
5. **Persistent Reconnect Tokens & Zero-Stampede Rejoin (`rejoin_quiz`)**: Clients persist a UUID `playerId` token in `localStorage` and emit `rejoin_quiz` on reconnect. Gateways restore score, rank (`ZREVRANK`), active question state (`remainingMs = expiresAt - Date.now()`), and `hasAnswered` lock state directly from Redis hot state. Add randomized client jitter (`randomizationFactor`) and exponential backoff (`600ms`–`4000ms`) to prevent thundering-herd reconnect storms after a regional mobile tower blip.
6. **Backpressure, Coalesced Batching & Tiered Fan-Out for Patchy Mobile Networks**: Never broadcast full $N$-player lists or per-answer events at 100k scale. Coalesce lobby counts and answer distribution ticks in a fixed-interval `BroadcastBatcher` (`250ms`–`500ms`), disable `perMessageDeflate` on Socket.IO gateways to save CPU/RAM under fan-out spikes, broadcast only the **Top 15–20** leaderboard globally after each question, and serve personal `#rank` via batched/on-demand `ZREVRANK` lookups so 3G/4G devices receive compact, non-blocking payloads.

---

## Architecture Overview

```text
live-quiz-game/
├── package.json                 # npm workspaces root ("server", "client")
├── scripts/
│   └── loadtest.js              # Concurrent Socket.IO load-test & latency verifier
├── server/
│   └── src/
│       ├── index.js             # Entrypoint: MongoDB + Express + Socket.IO
│       ├── app.js               # Express app, Helmet, CORS, rate limit, optional Redis adapter
│       ├── config/env.js        # Server-authoritative timing & environment config
│       ├── db/
│       │   ├── connect.js       # Mongoose connection pool
│       │   └── models/          # Quiz, Player, Answer (with unique compound index)
│       ├── state/
│       │   ├── StateStore.js    # Factory selecting RedisStateStore or InMemoryStateStore
│       │   ├── RedisStateStore.js    # Lua ZSET ranking + SET NX EX locks
│       │   └── InMemoryStateStore.js # Zero-dependency local fallback when REDIS_URL is unset
│       ├── services/
│       │   ├── quizEngine.js    # State machine, 10s timers, rejoin restoration, scoring
│       │   ├── scoring.js       # Pure speed + accuracy evaluation & grace window checks
│       │   └── batcher.js       # Coalesced BroadcastBatcher (250ms default)
│       ├── middleware/          # Express rate limiter, Socket token bucket, host secret auth
│       ├── routes/              # /api/quizzes, /api/host/*
│       ├── socket/              # Socket.IO event handlers
│       └── seed/seedQuiz.js     # Idempotent 9PM-LIVE 8-question seed script
└── client/
    └── src/
        ├── index.css            # Pitch-black/graphite dark mode & crisp light mode CSS vars
        ├── hooks/               # useTheme (localStorage), useServerTimer (clock-skew aware)
        ├── utils/               # storage.js (playerId token), socket.js (ack timeout), throttle.js
        ├── components/          # Header, ThemeToggle, ConnectionBanner, CountdownBar, Leaderboard
        └── pages/               # PlayerView.jsx & HostView.jsx
```

---

## MongoDB Schemas

1. **`Quiz` (`server/src/db/models/Quiz.js`)**
   - `code` (unique uppercase string, e.g. `9PM-LIVE`), `title`, `description`, `scheduledFor`
   - `status`: `'LOBBY' | 'QUESTION_ACTIVE' | 'QUESTION_ENDED' | 'FINISHED'`
   - `questionDurationMs` (default `10000`), `graceMs` (default `0`)
   - `activeQuestionIndex`, `questionStartedAt` (epoch ms), `questionExpiresAt` (epoch ms)
   - `questions[]`: `{ text, category, options[], correctOptionIndex, explanation }`

2. **`Player` (`server/src/db/models/Player.js`)**
   - `quizId` (ObjectId ref `Quiz`), `playerId` (persistent UUID token), `name`
   - `score`, `correctCount`, `totalResponseMs`, `connected`, `joinedAt`, `lastSeenAt`
   - Indexes:
     - Unique `{ quizId: 1, playerId: 1 }`
     - Leaderboard fallback `{ quizId: 1, score: -1, totalResponseMs: 1, joinedAt: 1 }`

3. **`Answer` (`server/src/db/models/Answer.js`)**
   - `quizId`, `questionIndex`, `playerId`, `selectedOptionIndex`, `isCorrect`, `points`, `responseMs`, `submittedAt`
   - Unique compound index: **`{ quizId: 1, questionIndex: 1, playerId: 1 }`** (hard DB-level guarantee against double-answering)

---

## Socket.IO Event Contract

### Client → Server (all support acknowledgment callbacks)
| Event | Payload | Behavior |
|---|---|---|
| `join_quiz` | `{ quizCode, playerId?, name }` | Joins `quiz:{quizId}` room, persists `Player`, returns initial `rejoin_state` sync payload. |
| `rejoin_quiz` | `{ quizCode?, quizId?, playerId }` | Restores `score`, `rank`, `activeQuestion` with `remainingMs = expiresAt - Date.now()`, `hasAnswered`, and `leaderboard`. |
| `submit_answer` | `{ quizId, playerId, questionIndex, selectedOptionIndex }` | Validates 10s server window (`expiresAt + graceMs`), claims atomic lock, persists `Answer`, updates score. |
| `host:join` | `{ quizId?, quizCode?, hostSecret }` | Authenticates host and joins `host:{quizId}` room. |
| `host:start_quiz` | `{ quizId, hostSecret }` | Starts the show and broadcasts Question 1 (`index 0`). |
| `host:send_question` | `{ quizId, questionIndex?, hostSecret }` | Broadcasts next question (`activeQuestionIndex + 1`) with fresh `expiresAt = Date.now() + 10000`. |
| `host:end_question` | `{ quizId, hostSecret }` | Ends active question early and triggers reveal + leaderboard. |
| `host:finish_quiz` | `{ quizId, hostSecret }` | Marks quiz `FINISHED` and emits final podium. |
| `host:reset_quiz` | `{ quizId, clearPlayers?, hostSecret }` | Resets quiz back to `LOBBY` (optionally preserving players with `0` score). |

### Server → Client
- `question_started` — Sent simultaneously to `quiz:{quizId}` (`correctOptionIndex` omitted). Includes `startedAt`, `expiresAt`, `durationMs`, `serverNow`.
- `question_ended` — Reveals `correctOptionIndex`, `explanation`, option vote `distribution`, and `totalVotes`.
- `leaderboard_update` — Live top-15 ranks + `totalPlayers` emitted after every question.
- `player_rank_update` — Personalized `{ rank, score, correctCount, lastQuestionOutcome }`.
- `lobby_update` / `answer_count_update` — Coalesced via `BroadcastBatcher` (`250ms` interval).
- `host:answer_progress` / `host:question_started` / `host:question_ended` — Live host telemetry & vote bars.
- `quiz_finished` / `quiz_reset` — End-of-show podium & replay transitions.

---

## Anti-Cheat & Reconnection Guarantees

- **Zero Answer Leakage**: `correctOptionIndex` and `explanation` never leave the server during `QUESTION_ACTIVE`.
- **Server-Authoritative 10s Deadline**: `expiresAt = startedAt + questionDurationMs`. Late packets arriving past `expiresAt + graceMs` receive `LATE_ANSWER`.
- **Speed + Accuracy Scoring**: Incorrect = `0` pts. Correct = `500` base + up to `500` speed bonus (`Math.round(500 + 500 * (remainingMs / durationMs))`), clamped at `expiresAt` even if `ANSWER_GRACE_MS > 0`. Ties break on lowest cumulative `totalResponseMs`.
- **Dual-Layer Single-Answer Lock**: Atomic `StateStore.claimAnswerSlot` (Redis `SET NX EX` or synchronous in-memory `Map`) **plus** MongoDB unique compound index `{ quizId: 1, questionIndex: 1, playerId: 1 }`.
- **Rate Limiting & Mobile Tap Protection**: Express `express-rate-limit` on `/api/*`, per-socket token bucket (`SOCKET_RATE_LIMIT_PER_SEC=12`), and client leading-edge throttle + ack timeouts.
- **Persistent Reconnect**: `playerId` UUID is stored in `localStorage`. Page reloads or 4G dropouts trigger `rejoin_quiz` automatically on reconnect, restoring score, rank, locked selection, and exact server countdown.

---

## Local Setup & Seed Commands

### Prerequisites
- **Node.js** `>= 20` (tested on Node 24)
- **MongoDB** running locally on `mongodb://127.0.0.1:27017` (or set `MONGODB_URI`)
- **Redis** *(optional)*: Leave `REDIS_URL` empty to use the built-in in-memory `StateStore` fallback immediately.

### 1. Install dependencies & configure env
```bash
cd live-quiz-game
npm install
cp .env.example .env
```
*(On Windows PowerShell: `Copy-Item .env.example .env`)*

### 2. Seed the 9 PM Live Quiz (`9PM-LIVE`)
```bash
npm run seed
```

### 3. Run Server + Vite Client in dev mode
```bash
npm run dev
```
- **Player & Host UI**: `http://localhost:5173`
- **API / Socket Server**: `http://localhost:4000`
- **Default Host Secret**: `host-9pm-secret` (configurable in `.env` via `HOST_SECRET`)

### 4. Production build & run
```bash
npm run build
npm start
```

---

## Dark / Light Responsive UI Notes

- **CSS Variable Theme System**: `client/src/index.css` defines `[data-theme="dark"]` (pitch-black `#050507` canvas + `#0c0d11`/`#12141a` graphite surfaces) and `[data-theme="light"]` (`#f4f6fb` / `#ffffff`), toggled via the header button and persisted in `localStorage` under `livequiz_theme` (applied pre-paint in `index.html` to prevent flash).
- **Mobile-First Layout**: Single-column touch-friendly answer cards (`min-height`, full-width targets, clear locked state) stack naturally on phones and expand into a two-column split (`Question / Host Deck` + `Live Leaderboard`) at `>= 840px`.

---

## Verification: Automated Tests & Load Test

### Run Unit & Integration Tests
```bash
npm test
```
Covers:
- `server/test/scoring.test.js`: 10s window boundaries, speed+accuracy math, optional `graceMs`, and late rejection.
- `server/test/stateStore.test.js`: Concurrent atomic `claimAnswerSlot` locks and tie-breaker leaderboard ordering.
- `server/test/integration.test.js`: Full Socket.IO + MongoDB lifecycle (join, `question_started` without answer leak, `submit_answer`, duplicate rejection, `rejoin_quiz` mid-question restoration, late answer rejection, and `leaderboard_update`).

### Run Concurrent Load-Test Verification Script
With MongoDB running, seed the quiz and start the server in one terminal:
```bash
npm run seed
npm run dev:server
```
In a second terminal, run the load test (default `100` concurrent players; pass any count as an argument):
```bash
npm run loadtest
# or test 250 concurrent players:
node scripts/loadtest.js 250
```
The script connects a Host + `N` concurrent Socket.IO players, joins them all, starts Question 1, fires concurrent `submit_answer` packets plus intentional duplicate probes, verifies `rejoin_quiz` state restoration mid-question, prints `p50`/`p95`/`max` latencies, confirms 100% duplicate rejection, and prints the resulting top 5 leaderboard.
