# 🔥 Blazing 5 NFL Pick'em

A private NFL pick'em against the spread for a pool of up to 50 players. Each week, every
player makes five picks, marks one as a Lock, and tries to beat the ESPN lines. The app
grades everything, keeps the standings, tracks the pot, and handles the league's own rules:
Blazing Weeks, must-pick games, season win-total over/unders and Skoldier of the Year.

It runs entirely on Cloudflare's free plan: one Worker, one D1 database, and Cloudflare
Access for sign-in with emailed one-time PINs. There are no servers to look after and
nothing to pay for.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Scripts](#scripts)
- [Project layout](#project-layout)
- [Deploying](#deploying)
- [Running a season](#running-a-season)
- [Importing a season from the sheet](#importing-a-season-from-the-sheet)
- [Testing](#testing) (and CI)
- [League rules](#league-rules)
- [Cost and limits](#cost-and-limits)
- [More documentation](#more-documentation)

## Features

- **Live lines and scores:** spreads, kickoffs and scores come from ESPN every 5 minutes.
  Lines freeze 2 hours before kickoff, and each pick keeps the line it was made at.
- **Weekly bet slip:** 5 picks and 1 Lock, with the league's must-pick games enforced.
  Picks stay hidden from other players until each game kicks off.
- **Standings and pot:** records, Lock records, tiebreakers and projected payouts, updated
  as games finish. Bounties and penalties are recorded automatically.
- **Season over/under:** 5 season win totals with 1 Lock, plus the Skoldier of the Year award.
- **Commissioner tools:** buy-in and bounty amounts, buy-in tracking, must-pick groups,
  hand-entered games such as CFP games, line and score overrides, win-total lines, Blazing
  Week changes, player invites and season rollover.
- **Sign-in:** Cloudflare Access emails each player a one-time PIN. Only invited emails
  get in, and the app never stores a password.

## How it works

```
Browser ──► Cloudflare Access (one-time PIN, allow-list of player emails)
              │  signed identity header
              ▼
         Worker "blazing-five"
           ├─ public/*        static UI (served free, no Worker CPU)
           ├─ /api/*          src/api.ts  ──► D1 "blazing5"
           └─ cron */5 min    src/sync.ts ──► ESPN scoreboards ──► D1
```

- **Rules engine:** all league rules live in `src/rules/` as pure TypeScript with no I/O,
  so they are fully unit tested.
- **Data:** each request loads the season from D1 once, then grades and ranks it in
  memory. Every write bumps a version number, so a Worker reuses its last load until
  something changes.
- **Sync:** a cron job pulls the current and next NFL week from ESPN. It also follows
  scores for hand-entered college games that are matched to ESPN.

## Getting started

### Prerequisites

- Node.js 26 (the version in `.nvmrc`; `nvm use` picks it up) with npm 11.10 or later
- A Cloudflare account, for deploying only. Local development needs no account.

`.npmrc` makes npm install only package versions published at least 7 days ago
(`min-release-age=7`), so a hijacked release has time to be caught before it reaches this
repo. It also refuses to install on an older Node or npm (`engine-strict`), which would
silently ignore that rule. To take a newer release sooner, pass
`--min-release-age=0` to that one install.

### Run it locally

```bash
git clone https://github.com/alex-khalil/blazing-five.git
cd blazing-five
npm install
cp .dev.vars.example .dev.vars   # set DEV_USER_EMAIL to the player you want to be
npm run db:migrate:local
npm run db:seed:local            # sample league from data/blazing5-league.json
npm run dev                      # http://localhost:8787
```

Locally, the app signs you in as `DEV_USER_EMAIL`. That email must belong to a player in
the local database, and it's honoured only on `localhost`, so it can't bypass Access in
production. The sample league's players are placeholders. To work with the real
2026-27 season instead, see [Importing a season from the sheet](#importing-a-season-from-the-sheet).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the Worker locally with a local D1 database |
| `npm test` | Run the rules tests (Vitest) |
| `npm run typecheck` | Type-check the app and the tests |
| `npm run deploy` | Deploy to Cloudflare |
| `npm run db:migrate:local` / `db:migrate:remote` | Apply `migrations/` to the local or the live database |
| `npm run db:seed:local` | Load the sample league into the local database |
| `npm run import:espn` | Download the ESPN scoreboards the season import needs |
| `npm run import:build` | Build the season import SQL from the sheet snapshot |
| `npm run import:check` | Compare the imported season with the sheet's own records |
| `npm run import:local` / `import:remote` | Load the season import into the local or the live database |

## Project layout

```
src/
  worker.ts          entry point: static assets, /api routing, cron
  api.ts             API routes and permission checks
  auth.ts            Cloudflare Access sign-in (DEV_USER_EMAIL on localhost)
  db.ts              loads a season from D1; write statements
  sync.ts            ESPN sync (cron and on demand)
  rules/             the league rules, pure TypeScript
    picks.ts         pick validation, must-pick groups, Season O/U window
    grading.ts       grading, missed picks, bounties and penalties
    standings.ts     standings, ties, payouts, Skoldier of the Year
    espn.ts          ESPN parsing, line freeze
    time.ts          pick windows and kickoff times (Eastern Time)
    types.ts         shared types
public/index.html    the whole UI (one page)
migrations/          D1 schema
scripts/             sample-data loader and the season import tools
data/
  blazing5-league.json   sample league for local development
  import/2026-27/        snapshot of the league sheet, plus corrections.json
test/                rules tests and the opt-in import check
docs/                design notes and the Cloudflare migration write-up
```

## Deploying

This needs the owner's Cloudflare account. The full steps, including the import and the
Access setup, are in [`docs/cloudflare-migration.md`](docs/cloudflare-migration.md#go-live-steps).
In short:

1. `npx wrangler login`
2. `npx wrangler d1 create blazing5`, then put the `database_id` in `wrangler.toml`.
3. `npm run db:migrate:remote`, then load the season (see the import section below).
4. `npm run deploy`. The league's address is `https://blazing-five.<your-subdomain>.workers.dev`.
5. In Cloudflare Zero Trust, turn on **One-time PIN** sign-in. Then add an Access
   application for that address that allows the players' emails.
6. Put the application's AUD tag and your team domain in `wrangler.toml` under `[vars]`,
   then deploy again.

## Running a season

A season, from the commissioner's side:

1. **Before the season:** set the buy-in and bounty in the Commissioner tab. Invite
   players, and add them to the Access policy too. Enter all 32 win-total lines on the
   Season O/U tab.
2. **Two days before the first kickoff:** Season O/U picks open and the win-total lines
   are fixed. Picks close at the first kickoff.
3. **Every week:** picks open Thursday at 6 AM ET. The featured-game chooser picks the
   must-pick game, or you set must-pick groups yourself. Add any non-NFL games by hand.
   ESPN sync does the rest, and you can override a line or score if needed.
4. **During the season:** mark buy-ins paid, and change Blazing Weeks if someone asks.
5. **After week 18:** roll over to the next season. The old season is archived with its
   final standings, and nothing is deleted.

## Importing a season from the sheet

The 2026-27 season started in the league's Google Sheet. `data/import/2026-27/` holds a
verbatim snapshot of that sheet. The import scripts turn it into SQL, matching every game
to ESPN for kickoff times, scores and team names.

```bash
# 1. Players sign in by email. Put the real ones in a local file (git ignores it):
#    data/import/2026-27/players.local.json   →   { "Trey": "trey@example.com", ... }
npm run import:espn      # download ESPN scoreboards into .wrangler/import/espn
npm run import:build     # write .wrangler/import/import.sql
npm run import:check     # the app's records vs the sheet's
npm run import:remote    # load it into the live database (import:local for local)
```

The email file never leaves your computer. `import:build` copies the emails into
`import.sql`, which is also ignored by git, and `import:remote` sends that file straight
to D1. Anyone missing from the file gets a `<name>@pending.invalid` placeholder, which
the commissioner can replace in the app.

`corrections.json` holds the commissioner's fixes to the sheet:

- **`dropPicks`:** picks to leave out of the import.
- **`sheetErrors`:** places where the sheet's hand tally differs from the app's grading.
  The app is right. `import:check` fails on any difference that isn't listed.

## Testing

```bash
npm test             # rules engine
npm run typecheck
npm run import:check # optional: needs import:espn and import:build first
```

The tests cover grading, Locks and Blazing Weeks, must-pick groups, missed picks, line
freezes, the pick windows, bounties, payouts and ties, Season O/U and Skoldier of the Year.

### CI and deploys

GitHub Actions runs `.github/workflows/ci.yml` on every pull request and every push to
`main`: install, typecheck, tests, a Worker build that doesn't deploy, and the D1
migrations plus the sample league on a local database. It needs no secrets.

`.github/workflows/deploy.yml` applies the migrations and deploys on every push to `main`,
or when run by hand. It stays off until the repo has the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` secrets and the variable `DEPLOY_ENABLED` set to `true`
(Settings → Secrets and variables → Actions).

## League rules

These follow the league's "Blazing 5 2026-27" sheet (Rules tab).

1. **Weekly:** 5 picks against the spread. One is your **Lock**, worth 2 wins or 2 losses.
   Lines come from ESPN, update live, and freeze 2 hours before kickoff; your pick keeps
   the line you took. League lines always end in .5, so there are no pushes.
2. **Pick window:** opens Thursday 6:00 AM ET. Each pick is due before its game kicks off;
   you can pick any game that hasn't started yet, whatever day it's played.
3. **Missed picks** are automatic losses (a missed Lock counts 2). A skipped week is 0-6.
4. **Must-pick games:** a rotating member chooses the week's featured game everyone must
   include. The commissioner can instead set any must-pick groups ("pick at least N of
   these"), e.g. two featured games where you must pick one, or Thanksgiving's
   Entrees (2) / Sides (2) / Desserts (1). A must-pick slot you can no longer fill because
   its games kicked off is a loss.
5. **Blazing Week:** declared once and only once, before the first of your picks that week kicks off;
   all 5 picks are Locks. Week 18 if never declared.
   If the commissioner clears it, the week's picks go back to normal with the player's own Lock.
6. **Season over/under:** 5 win totals with 1 Lock. Picks open 2 days before the season's first
   kickoff, when the lines are fixed, and close at that kickoff. The commissioner enters the lines
   (ESPN's public API has no win-total market).
7. **Pay:** buy-in and bounty amounts are set by the commissioner each season. A 6-0 week
   (10-0 in a Blazing Week) or 6-0 season O/U adds the bounty to your winnings; 0-6 (0-10)
   puts it into the pot.
8. **Standings:** final record (Lock = 2). The remaining pot pays 50 / 25 / 12.5 / 7.5 / 5%.
9. **Tiebreakers:** Lock record (weekly + season Locks). Players still tied share the
   place and split its payouts: a two-way tie for 1st splits the 1st and 2nd shares, and
   the next player is 3rd. (The sheet's playoff pick-off isn't built; it almost never comes up.)
10. **Skoldier of the Year:** whoever picks the Minnesota Vikings in Season O/U, over or under, win or lose (a Lock counts 2). It's an award, not a separate game, and doesn't affect records.
11. The commissioner can add games by hand (e.g. CFP) to any week, enter their scores, and remove them.
    A score or line the commissioner corrects on an ESPN game stays put until they hand it back to ESPN.

## Cost and limits

Everything fits Cloudflare's free plan, and the target is $0 a month. Any paid product
needs the owner's sign-off first.

| Free limit | Blazing 5 usage |
|---|---|
| 100k Worker requests a day | About 20k on a busy Sunday with 20 players |
| 5M D1 rows read, 100k written a day | Most requests read 2 rows; the sync writes only games that changed |
| 50 Access seats | The app caps the league at 50 players |

## More documentation

- [`docs/cloudflare-migration.md`](docs/cloudflare-migration.md): architecture, the
  database schema, the full API, go-live steps, and what changed from the Python prototype
- [`CLAUDE.md`](CLAUDE.md): conventions for working on the repo, such as branch names
