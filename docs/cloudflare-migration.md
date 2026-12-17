# Cloudflare migration: what changed and why

This branch moves Blazing 5 from a long-running Python server with a JSON file to
**one Cloudflare Worker + one D1 database, behind Cloudflare Access**, all on free
plans. It follows the "Blazing 5 rebuild handoff" brief, phases 1–4, and gets
phase 6 (cron sync) in place. Phase 5 (turning on Access) is dashboard work and is
listed under [Go-live steps](#go-live-steps).

```
Browser ──► Cloudflare Access (email one-time PIN, allow-list of players)
              │  adds Cf-Access-Jwt-Assertion
              ▼
         Worker "blazing-five"
           ├─ public/*        static assets (free, no Worker CPU)
           ├─ /api/*          src/api.ts  ──► D1 "blazing5"
           └─ cron */15 min   src/sync.ts ──► ESPN scoreboard (1 fetch) ──► D1
```

## File map

| Before | After | Notes |
|---|---|---|
| `app.py` (http.server, 316 lines) | `src/worker.ts`, `src/api.ts` | Same paths and response shapes, so the existing UI works unchanged |
| `league_store.py` (1,136 lines) | `src/rules/*.ts` | Pure functions, no I/O. Covered by `test/rules.test.ts` |
| background ESPN thread (every 60 s) | `src/sync.ts` + Cron Trigger | Fetches only while a game is live, plus one 6 AM ET refresh |
| `data/blazing5-league.json` (the DB) | `migrations/0001_init.sql` (D1) | The JSON file is now only a dev fixture, loaded with `scripts/fixture-to-sql.mjs` |
| `templates/index.html` | `public/index.html` | Small patches: identity from Access, server-computed pot, buy-in not hard-coded |
| `?viewerId=` / `userId` in requests | `src/auth.ts` | Identity is the Access-verified email. Request fields can't choose it |
| `server.ts`, `metadata.json`, `.env.example`, `public/assets/aistudio` | deleted | AI Studio leftovers. The Gemini capability was unused |

## Schema (D1)

`settings`, `seasons`, `players`, `season_players`, `weeks`, `games`, `picks`,
`season_teams`, `season_ou_picks` and `ledger`. Details are in
`migrations/0001_init.sql`.

Departures from the brief's table list, on purpose:

- **`season_players`** holds `blazing_week` and `buy_in_paid`, not `players`.
  Both reset every season, so rollover becomes "insert next season's rows" rather
  than "wipe columns", and past seasons keep their history.
- **Everything is keyed by `season`.** Rollover archives the season (it sets
  `seasons.status` and freezes the standings into `archive_json`) and deletes nothing.
- **`ledger.amount` is always positive**, and `type` gives the direction
  (`BUY_IN`, `PERFECT_BONUS`, `WINLESS_PENALTY`). The prototype mixed signs (see bug 1).
- **`picks.result`/`points` are stored.** Standings read stored grades. Each request
  also re-checks grades in memory and writes back only rows that changed, which
  costs nothing when nothing is stale.
- **`seasons.buy_in`** is a per-season setting (`POST /api/admin/season-settings`).
  New seasons default to $20. The imported 2026 season keeps the prototype's $25
  so its numbers still match.

## API

| Route | Who | Change from prototype |
|---|---|---|
| `GET /api/health` | anyone | — |
| `GET /api/me` | player | new |
| `GET /api/state`, `/api/standings`, `/api/picks/league`, `/api/season-ou/summary` | player | Pick privacy is now always enforced. `viewerId` is honored only for the commissioner. Other players' emails are blanked. O/U picks stay hidden until O/U locks |
| `POST /api/picks/submit`, `/api/season-picks/submit`, `/api/users/blazing-week` | player (self). The commissioner can pass `userId` | — |
| `POST /api/featured-game` | that week's chooser or the commissioner | Was open to anyone |
| `GET /api/finances`, `POST /api/admin/*`, `/api/finances/toggle-buyin`, `/api/users/invite`, `/api/nfl/sync`, `DELETE /api/users/:id` | commissioner | Was open to anyone |
| `PATCH /api/users/:id` | self (name, avatar) or commissioner (also email, role) | Was open to anyone |
| `POST /api/admin/season-settings` | commissioner | new: buy-in |

## Prototype bugs fixed in the port

1. **Earnings sign.** A $5 perfect-week bounty showed up as −$5 in a player's
   earnings. Mike showed −$10 for one bounty and one penalty; he's now $0.
2. **Kickoff lockout never fired.** The `raise` sat inside a `try/except Exception: pass`,
   so picks on started games went through. They're now refused. A pick already made
   on a started game is frozen, and resubmitting the week must keep it unchanged.
3. **Two Blazing Weeks.** Sending `isBlazingWeek: true` worked even after the
   player had used theirs. Now refused.
4. **No access control.** Anyone could act as anyone, see unrevealed picks (by leaving
   out `viewerId`), or call commissioner actions. All of that is closed.
5. **Duplicate games in one week's 5 picks** were accepted. Now refused.
6. **ESPN games with no line** defaulted to a −3 spread. They now stay unpickable
   until a spread exists.

The week 1–9 fixture still reproduces the prototype's standings exactly
(Mike +11, Sarah +10, Alex −1, …, pot $140). That's asserted in the tests and was
checked end to end through D1 with `wrangler dev`.

## Free-tier fit

| Limit (free) | This app |
|---|---|
| 100k Worker requests/day | Each open tab polls every 30 s, about 2.9k requests a day per tab left open all day. Fine for 20 players. Cron adds 96 a day |
| 10 ms CPU/request | Loads one season (~2.5k rows) and grades in memory. Well under 1 ms of JS |
| D1: 5M rows read, 100k written/day | About 2.5k rows read per request, so roughly 2,000 page loads a day before a limit. If that gets tight, raise the UI poll interval or cache standings |
| 5 cron triggers | 1 used |
| Access: 50 seats | `MAX_PLAYERS = 50` is enforced on invite |

No paid product is used. Durable Objects, R2, Queues and KV aren't needed.

## Go-live steps

These need the owner's Cloudflare account. Nothing here was deployed.

1. `npx wrangler login`
2. `npx wrangler d1 create blazing5`, then paste the `database_id` into `wrangler.toml`.
3. `npm run db:migrate:remote`
4. Seed the real league: one `seasons` row (buy-in), `settings.active_season`, the
   real `players` (emails!) and `season_players`. Don't import the fixture JSON:
   its users are placeholders.
5. `npm run deploy`. This gives you `https://blazing-five.<subdomain>.workers.dev`.
6. Zero Trust → Settings → Authentication: add **One-time PIN**.
7. Zero Trust → Access → Applications: add a self-hosted app covering the
   workers.dev hostname (or the custom domain). Policy: Allow, with the players' emails.
8. Copy the app's **AUD tag** and your team domain into `wrangler.toml` `[vars]`,
   then deploy again.
9. Check the result: open the site in a private window, get the PIN, and confirm `/api/me` returns you.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars        # DEV_USER_EMAIL = who you are locally
npm run db:migrate:local
npm run db:seed:local                 # loads data/blazing5-league.json
npm run dev                           # http://localhost:8787
npm test && npm run typecheck
```

`DEV_USER_EMAIL` is honored only for `localhost` requests, so it can't bypass Access
in production.

## Still open

- The brief's open questions: where spreads come from (the code keeps the
  prototype's behavior: ESPN line, commissioner override pins it), custom domain or
  workers.dev, and whether to import the real 2026 season.
- Season win-total lines must be set each season. Rollover copies last year's lines
  as a placeholder, and there is no admin route to edit them yet.
- Team win/loss counts for O/U grading aren't updated by the sync yet (the prototype
  didn't either).
- Clearing a player's Blazing Week leaves all 5 of that week's picks marked as Locks,
  same as the prototype. The commissioner should have the player resubmit.
- UI polish from brief phase 6: mobile pass, and replacing the Tailwind CDN script
  with a build step.
