# 🔥 Blazing 5 NFL Pick'em

A pick'em against the spread for a small private pool. It runs on Cloudflare's
free plan: a Worker serves the app and API, D1 stores the league, and Cloudflare
Access handles sign-in with emailed one-time PINs.

- **Rules engine:** `src/rules/` holds pure TypeScript, tested in `test/rules.test.ts`
- **API:** `src/api.ts`. **Auth:** `src/auth.ts`. **Score sync (cron):** `src/sync.ts`
- **Database:** `migrations/` (D1 / SQLite)
- **UI:** `public/index.html`
- **Dev fixture:** `data/blazing5-league.json`, converted by `scripts/fixture-to-sql.mjs`

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local && npm run db:seed:local
npm run dev        # http://localhost:8787
npm test
```

Deployment, the schema and what changed from the Python prototype are in
[`docs/cloudflare-migration.md`](docs/cloudflare-migration.md).

## League rules

1. 5 picks against the spread each week: win +1, loss −1, push 0. The spread is locked when you pick.
2. One of the 5 is your **Lock**, worth ±2.
3. Each week a rotating member picks a **must-pick game** that everyone has to include.
4. **Blazing Week:** once a season, all 5 picks are Locks. If you haven't used it by week 18, week 18 is your Blazing Week.
5. Picks open Tuesday 00:00 ET. A game can't be picked once it has kicked off.
6. **Season over/under:** 5 team win totals with 1 Lock, made before the season.
7. A 5–0 week wins a $5 bounty from the pot. A 0–5 week pays $5 into it.
8. Standings rank by points, then most Lock wins, then fewest Lock losses.
9. The pot pays 50% / 25% / 12.5% / 7.5% / 5%.
