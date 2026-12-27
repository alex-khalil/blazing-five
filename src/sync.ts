// ESPN sync: lines, scores, kickoffs and team records. The Cron Trigger runs it
// every 5 minutes for the current and next week so lines stay live; the
// commissioner's "sync now" button runs it on demand.
import { regradeAndSettle } from './api';
import { bumpVersionStmt, loadCurrentLeague, updateTeamRecordStmt, upsertGameStmt } from './db';
import type { Env } from './env';
import { cfbScoreboardUrl, findMatch, mergeEspn, mergeScoreOnly, newGameFromEspn, parseScoreboard, parseTeamRecords, scoreboardUrl } from './rules/espn';
import { weekUnlockTime } from './rules/time';
import type { League } from './rules/types';

export const LAST_WEEK = 18;

const setSetting = (db: D1Database, key: string, value: string) =>
  db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, value);

async function fetchWeek(season: number, week: number): Promise<unknown> {
  return fetchJson(scoreboardUrl(season, week));
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`ESPN responded ${res.status}`);
  return res.json();
}

/** Sync the given weeks (one ESPN request each), then re-grade. */
export async function syncScores(env: Env, league: League, weeks: number | number[], now: Date) {
  const db = env.DB;
  const list = (Array.isArray(weeks) ? weeks : [weeks]).filter((w) => w >= 1 && w <= LAST_WEEK);
  const stmts: D1PreparedStatement[] = [];
  let updated = 0;
  const errors: string[] = [];

  for (const week of list) {
    let payload: unknown;
    try {
      payload = await fetchWeek(league.seasonYear, week);
    } catch (e) {
      errors.push(`week ${week}: ${(e as Error).message}`);
      continue;
    }
    for (const e of parseScoreboard(payload)) {
      const existing = findMatch(league.games, week, e);
      const next = existing ? mergeEspn(existing, e, now) : newGameFromEspn(league.seasonYear, week, e);
      // Only write games that actually changed: keeps D1 writes and cache churn low.
      if (existing && JSON.stringify(existing) === JSON.stringify(next)) continue;
      stmts.push(upsertGameStmt(db, next));
      if (existing) Object.assign(existing, next);
      else league.games.push(next);
      updated++;
    }
    // Team records drive season over/under grading.
    if (week <= 18) {
      for (const r of parseTeamRecords(payload)) {
        const t = league.seasonTeams.find((t) => t.abbrev.toUpperCase() === r.abbr.toUpperCase());
        if (!t || (t.currentWins === r.wins && t.currentLosses === r.losses && t.currentTies === r.ties)) continue;
        stmts.push(updateTeamRecordStmt(db, league.seasonYear, r.abbr, r.wins, r.losses, r.ties));
        Object.assign(t, { currentWins: r.wins, currentLosses: r.losses, currentTies: r.ties });
        updated++;
      }
    }
  }

  // Hand-entered college games matched to ESPN (e.g. imported CFP games): follow
  // their scores once they've kicked off, one request per game day.
  const live = league.games.filter(
    (g) => list.includes(g.week) && g.source === 'manual' && g.espnId && g.status !== 'final' && Date.parse(g.kickoffTime) <= now.getTime(),
  );
  for (const url of new Set(live.map((g) => cfbScoreboardUrl(g.kickoffTime)))) {
    let events;
    try {
      events = parseScoreboard(await fetchJson(url));
    } catch (e) {
      errors.push(`college scores: ${(e as Error).message}`);
      continue;
    }
    for (const g of live) {
      const e = events.find((x) => x.espnId === g.espnId);
      if (!e) continue;
      const next = mergeScoreOnly(g, e);
      if (JSON.stringify(next) === JSON.stringify(g)) continue;
      stmts.push(upsertGameStmt(db, next));
      Object.assign(g, next);
      updated++;
    }
  }

  const status = errors.length ? `ESPN unavailable (${errors.join('; ')})` : `Synced at ${now.toISOString().slice(11, 16)} UTC (${updated} changes)`;
  stmts.push(setSetting(db, 'sync_status', status));
  if (!errors.length) stmts.push(setSetting(db, 'last_sync_at', now.toISOString()));
  if (updated) stmts.push(bumpVersionStmt(db));
  await db.batch(stmts);
  await regradeAndSettle(db, league, now);

  return {
    success: errors.length < list.length,
    weeks: list,
    updatedCount: updated,
    lastLiveSync: now.toISOString(),
    message: errors.length ? `Some weeks failed: ${errors.join('; ')}` : `Synced from ESPN: ${updated} changes.`,
  };
}

/**
 * Cron entry, every 5 minutes: sync the current and next week (2 ESPN calls),
 * then move the current week forward once the next week's picks have opened
 * (Thursday morning).
 */
export async function scheduledSync(env: Env, now: Date) {
  const league = await loadCurrentLeague(env.DB);
  const season = league.seasonYear;
  const week = league.currentWeek;
  const result = await syncScores(env, league, [week, week + 1], now);

  let advanceTo = week;
  for (let w = week + 1; w <= LAST_WEEK; w++) {
    if (league.games.some((g) => g.week === w) && weekUnlockTime(league, w) <= now) advanceTo = w;
  }
  if (advanceTo !== week) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE seasons SET current_week = ?2 WHERE year = ?1`).bind(season, advanceTo),
      bumpVersionStmt(env.DB),
    ]);
  }
  return { ...result, currentWeek: advanceTo };
}
