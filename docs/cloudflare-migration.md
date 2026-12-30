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
           └─ cron */5 min    src/sync.ts ──► ESPN scoreboard (current + next week) ──► D1
```

## File map

| Before | After | Notes |
|---|---|---|
| `app.py` (http.server, 316 lines) | `src/worker.ts`, `src/api.ts` | Same paths and response shapes, so the existing UI works unchanged |
| `league_store.py` (1,136 lines) | `src/rules/*.ts` | Pure functions, no I/O. Covered by `test/rules.test.ts` |
| background ESPN thread (every 60 s) | `src/sync.ts` + Cron Trigger | Every 5 min: lines, scores, kickoffs and team records for the current and next week. Advances the current week when Thursday's window opens |
| `data/blazing5-league.json` (the DB) | `migrations/0001_init.sql` (D1) | The JSON file is now only a dev fixture, loaded with `scripts/fixture-to-sql.mjs` |
| `templates/index.html` | `public/index.html` | Small patches: identity from Access, server-computed pot, buy-in not hard-coded |
| `?viewerId=` / `userId` in requests | `src/auth.ts` | Identity is the Access-verified email. Request fields can't choose it |
| `server.ts`, `metadata.json`, `.env.example`, `public/assets/aistudio` | deleted | AI Studio leftovers. The Gemini capability was unused |

## League rules: source and status

The rules follow the league's **"Blazing 5 2026-27" Google Sheet** (Rules tab), plus
the commissioner's answers where the sheet was silent. The handoff brief's rule list
came from the prototype and is superseded where they differ.

| Rule | Where | Status |
|---|---|---|
| 5 picks ATS, 1 Lock = 2 wins/losses | `rules/grading.ts` | Built |
| Picks open Thursday 6:00 AM ET (`UNLOCK_HOUR_ET`); due before each game's kickoff, any day | `rules/time.ts`, `rules/picks.ts` | Built |
| Missed pick = automatic loss (missed Lock −2); skipped week = 0-6 with penalty | `missedPicks()` | Built (scored once all the week's games have kicked off) |
| Must-pick games: the rotating chooser's featured game, or any groups the commissioner sets ("pick at least N of these"); a slot that can't be filled after kickoff = loss | `pickGroups()`, `groupStatus()`, `POST /api/admin/pick-groups` | Built |
| Blazing Week once, declared before your first pick that week kicks off; default week 18; 10-0 / 0-10 earn the bounty / penalty | `rules/picks.ts`, `expectedBonuses()` | Built |
| Season O/U: 5 picks, 1 Lock; open 2 days before the first kickoff (lines fixed then), close at kickoff; 6-0 / 0-6 bounty / penalty | `seasonOUWindow()`, `checkWinTotals()`, `planSeasonPicks()`, `expectedBonuses()` | Built. Lines entered by the commissioner; team records come from the ESPN sync |
| Standings on final record (Lock = 2) | `computeStandings()` | Built |
| Tiebreak 1: Lock record (weekly + season) | `computeStandings()` | Built (most Lock wins, then fewest Lock losses) |
| Still tied: share the place (1, 1, 3) and split the payouts it covers | `computeStandings()` | Built. The sheet's playoff pick-off is left out on purpose (too rare) |
| Payout 50 / 25 / 12.5 / 7.5 / 5% of the remaining pot | `computeStandings()` | Built |
| Skoldier of the Year: Season O/U picks on the Vikings, win or lose (Lock = 2) | `skoldierOfTheYear()` | Built (shown once O/U picks are revealed) |
| Lines from ESPN, updated live, frozen 2 hours before kickoff; always .5 (no pushes) | `rules/espn.ts`, `sync.ts` | Built. A commissioner-set line pins it and must end in .5 |
| Clearing a Blazing Week restores the player's own Lock | `picks.marked_lock`, `setBlazingWeek()` | Built |
| Commissioner adds / removes games by hand (CFP etc.) | `POST /api/admin/games`, `DELETE /api/admin/games/:id` | Built; scores entered with "Set final" |

## Schema (D1)

`settings`, `seasons`, `players`, `season_players`, `weeks`, `pick_groups`, `games`, `picks`,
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
- **Money amounts are settings, not code.** `seasons.buy_in` and
  `seasons.bonus_amount` (the 6-0 bounty / 0-6 penalty) are set by the commissioner
  per season, in the Commissioner tab or with `POST /api/admin/season-settings`.
  There are no defaults: until they're set, the pot and payouts show nothing and no
  automatic bounties are recorded. Changing the bounty re-prices the season's
  automatic entries. Rollover carries both amounts into the next season.

## API

| Route | Who | Change from prototype |
|---|---|---|
| `GET /api/health` | anyone | — |
| `GET /api/me` | player | new |
| `GET /api/state`, `/api/standings`, `/api/picks/league`, `/api/season-ou/summary` | player | Pick privacy is now always enforced. `viewerId` is honored only for the commissioner. Other players' emails are blanked. O/U picks stay hidden until O/U locks |
| `POST /api/picks/submit`, `/api/season-picks/submit`, `/api/users/blazing-week` | player (self). The commissioner can pass `userId` | — |
| `POST /api/featured-game` | that week's chooser or the commissioner | Was open to anyone. Sets the week's one featured game (a must-pick group of one) |
| `GET /api/finances`, `POST /api/admin/*`, `/api/finances/toggle-buyin`, `/api/users/invite`, `/api/nfl/sync`, `DELETE /api/users/:id` | commissioner | Was open to anyone |
| `PATCH /api/users/:id` | self (name, avatar) or commissioner (also email, role) | Was open to anyone |
| `POST /api/admin/season-settings` | commissioner | new: `buyIn`, `bonusAmount` |
| `POST /api/admin/games`, `DELETE /api/admin/games/:id` | commissioner | new: hand-entered games (any week, never touched by the sync); only those can be removed, and picks on a removed game are cleared |
| `POST /api/admin/override-game` | commissioner | `{ gameId, updates }`: `homeSpread` (ends in .5) pins the line; `homeScore`/`awayScore`/`status` pin the score, so the sync leaves them alone; `followEspn: true` hands the game back to ESPN |
| `POST /api/admin/rollover-season` | commissioner | Needs `{ seasonYear }` equal to the active season, so a double click can't roll over twice |
| `POST /api/admin/win-totals` | commissioner | new: `{ lines: { teamId: 9.5 } }`; lines end in .5. Fixed once O/U picks open (2 days before the first kickoff); a still-blank line can be filled in until kickoff |
| `POST /api/admin/pick-groups` | commissioner | new: a week's must-pick groups, `[{ name, minPicks, gameIds }]` (minimums add up to 5 at most) |

## Prototype bugs fixed in the port

1. **Earnings sign.** A perfect-week bounty showed up as a loss in the player's
   earnings. It now counts as a gain.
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

The sample data in `data/blazing5-league.json` is placeholder: its players, sample
standings, money ledger and past seasons aren't real. The ledger and past seasons
have been removed from it. It's for local development only, and the tests use it
only to check that grading and ordering hold up on a full set of weeks.

## Free-tier fit

| Limit (free) | This app |
|---|---|
| 100k Worker requests/day | Each open tab polls every 30 s: 2.9k requests a day per tab left open all day. 20 players leaving it open for a whole Sunday is ~20k. Cron adds 288 a day |
| 10 ms CPU/request | Grades and ranks one season in memory. Well under the limit |
| D1: 5M rows read, 100k written/day | A full season load is ~2–3k rows. Every write bumps `settings.data_version`, and each Worker isolate reuses its last load while the version is unchanged, so most requests read 2 rows. The sync only writes games that changed |
| 5 cron triggers | 1 used |
| Access: 50 seats | `MAX_PLAYERS = 50` is enforced on invite |

No paid product is used. Durable Objects, R2, Queues and KV aren't needed.

## Go-live steps

These need the owner's Cloudflare account. Nothing here was deployed.

1. `npx wrangler login`
2. `npx wrangler d1 create blazing5`, then paste the `database_id` into `wrangler.toml`.
3. `npm run db:migrate:remote`
4. Load the 2026-27 season from the sheet snapshot in `data/import/2026-27`:
   - Put the players' real emails in `data/import/2026-27/players.local.json`
     (`{ "Khalil": "you@example.com", ... }`; gitignored). Without it, players get
     `<name>@pending.invalid` placeholders and can't sign in until the
     commissioner sets their email in the app.
   - `npm run import:espn` (fetches ESPN scoreboards into `.wrangler/import/espn`)
   - `npm run import:build`, then `npm run import:check` to compare with the sheet's records
   - `npm run import:remote`
   Don't import the sample JSON in `data/blazing5-league.json`: its users are placeholders.
   Then set the buy-in and bounty in the Commissioner tab.
5. `npm run deploy`. This gives you `https://blazing-five.<subdomain>.workers.dev`;
   that is the league's URL unless you add a custom domain later.
6. Zero Trust → Settings → Authentication: add **One-time PIN**.
7. Zero Trust → Access → Applications: add a self-hosted app covering the
   workers.dev hostname (or the custom domain). Policy: Allow, with the players' emails.
8. Copy the app's **AUD tag** and your team domain into `wrangler.toml` `[vars]`,
   then deploy again.
9. Check the result: open the site in a private window, get the PIN, and confirm `/api/me` returns you.
10. Optional, automatic deploys: create a Cloudflare API token (Workers Scripts: Edit, D1: Edit).
    In GitHub (Settings → Secrets and variables → Actions) add the secrets `CLOUDFLARE_API_TOKEN`
    and `CLOUDFLARE_ACCOUNT_ID`, and the variable `DEPLOY_ENABLED` = `true`. From then on, every
    push to `main` runs the migrations and deploys (`.github/workflows/deploy.yml`).

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars        # DEV_USER_EMAIL = who you are locally
npm run db:migrate:local
npm run db:seed:local                 # loads the sample data in data/blazing5-league.json
npm run dev                           # http://localhost:8787
npm test && npm run typecheck
```

`DEV_USER_EMAIL` is honored only for `localhost` requests, so it can't bypass Access
in production.

## Still open

- Win-total lines are entered by hand each season (Season O/U tab, Commissioner box).
  ESPN's public APIs were checked for 2023–2027 and carry no team win-total market, only
  occasional "to record X+ wins" props. Rollover starts the new season with blank lines.
- UI polish from brief phase 6: mobile pass, and replacing the Tailwind CDN script
  with a build step.
