// Score sync: one ESPN fetch, merge into games, re-grade. Called by the Cron
// Trigger and by the commissioner's "sync now" button.
import { regradeAndSettle } from './api';
import { activeSeason, loadLeague, upsertGameStmt } from './db';
import type { Env } from './env';
import { ESPN_SCOREBOARD, findMatch, mergeEspn, newGameFromEspn, parseScoreboard } from './rules/espn';
import { etParts } from './rules/time';
import type { League } from './rules/types';

const setSetting = (db: D1Database, key: string, value: string) =>
  db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, value);

export async function syncScores(env: Env, league: League, week: number, now: Date) {
  const db = env.DB;
  let payload: unknown;
  try {
    const res = await fetch(`${ESPN_SCOREBOARD}?seasontype=2&week=${week}&dates=${league.seasonYear}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`ESPN responded ${res.status}`);
    payload = await res.json();
  } catch (e) {
    await setSetting(db, 'sync_status', `ESPN unavailable: ${(e as Error).message}`).run();
    return { success: false, message: 'Could not reach the ESPN scoreboard.', updatedCount: 0 };
  }

  const espnGames = parseScoreboard(payload);
  const stmts: D1PreparedStatement[] = [];
  for (const e of espnGames) {
    const existing = findMatch(league.games, week, e);
    const next = existing ? mergeEspn(existing, e) : newGameFromEspn(league.seasonYear, week, e);
    stmts.push(upsertGameStmt(db, next));
    if (existing) Object.assign(existing, next);
    else league.games.push(next);
  }
  stmts.push(setSetting(db, 'last_sync_at', now.toISOString()));
  stmts.push(setSetting(db, 'sync_status', `Synced ${espnGames.length} games at ${now.toISOString().slice(11, 16)} UTC`));
  await db.batch(stmts);

  await regradeAndSettle(db, league, now);
  return { success: true, week, updatedCount: espnGames.length, lastLiveSync: now.toISOString(), message: `Synced ${espnGames.length} games from ESPN.` };
}

/**
 * Cron entry. The trigger fires every 15 minutes; this skips the fetch unless a
 * game in the current week is live or kicked off in the last 4 hours, or it is
 * the daily refresh slot (spreads and schedule changes). That keeps ESPN calls
 * to a few hundred a season.
 */
export async function scheduledSync(env: Env, now: Date) {
  const season = await activeSeason(env.DB);
  const league = await loadLeague(env.DB, season);
  const week = league.currentWeek;
  const games = league.games.filter((g) => g.week === week);
  const windowStart = now.getTime() - 4 * 3600_000;
  const active = games.some((g) => {
    if (g.status === 'in_progress') return true;
    const k = Date.parse(g.kickoffTime);
    return g.status !== 'final' && k <= now.getTime() && k >= windowStart;
  });
  const et = etParts(now);
  const dailySlot = et.hour === 6 && et.minute < 15;
  if (!active && !dailySlot) return { skipped: true };
  return syncScores(env, league, week, now);
}
