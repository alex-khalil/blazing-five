// Grading against the spread, season over/under grading, and the automatic
// 5-0 bounty / 0-5 penalty. All pure: they take data and return data.
import type { Game, LedgerEntry, League, Pick, Player, Result, SeasonPick, SeasonTeam } from './types';

export const BONUS_AMOUNT = 5;
const SEASON_GAMES = 17;

export interface Graded {
  result: Result;
  pointsAwarded: number;
}

/** Rule 1 + 2: win +1, loss -1, push 0; the Lock (and every Blazing pick) doubles it. */
export function gradePick(pick: Pick, game: Game | undefined): Graded {
  if (!game || game.status !== 'final' || game.homeScore == null || game.awayScore == null) {
    return { result: 'pending', pointsAwarded: 0 };
  }
  const diff = pick.pickedTeam === 'home' ? game.homeScore - game.awayScore : game.awayScore - game.homeScore;
  const margin = diff + pick.lockedSpread;
  const mult = pick.isLock ? 2 : 1;
  if (margin > 0.01) return { result: 'win', pointsAwarded: mult };
  if (margin < -0.01) return { result: 'loss', pointsAwarded: -mult };
  return { result: 'push', pointsAwarded: 0 };
}

/** Rule 7: season win totals. Decided as soon as the result is mathematically certain. */
export function gradeSeasonPick(sp: SeasonPick, team: SeasonTeam | undefined): Graded {
  if (!team) return { result: sp.result, pointsAwarded: sp.pointsAwarded };
  const { currentWins: wins, currentLosses: losses } = team;
  const line = sp.line;
  const mult = sp.isLock ? 2 : 1;
  if (sp.selection === 'OVER') {
    if (wins > line) return { result: 'win', pointsAwarded: mult };
    if (SEASON_GAMES - losses < line) return { result: 'loss', pointsAwarded: -mult };
  } else {
    if (losses > SEASON_GAMES - line) return { result: 'win', pointsAwarded: mult };
    if (wins > line) return { result: 'loss', pointsAwarded: -mult };
  }
  return { result: 'pending', pointsAwarded: 0 };
}

/** Re-grade everything in place. Returns the picks whose stored grade changed (to write back). */
export function regradeLeague(league: League): { picks: Pick[]; seasonPicks: SeasonPick[] } {
  const games = new Map(league.games.map((g) => [g.id, g]));
  const teams = new Map(league.seasonTeams.map((t) => [t.teamId, t]));
  const changedPicks: Pick[] = [];
  const changedSeason: SeasonPick[] = [];

  for (const p of league.picks) {
    const g = gradePick(p, games.get(p.gameId));
    if (g.result !== p.result || g.pointsAwarded !== p.pointsAwarded) {
      Object.assign(p, g);
      changedPicks.push(p);
    }
  }
  for (const sp of league.seasonPicks) {
    const g = gradeSeasonPick(sp, teams.get(sp.teamId));
    if (g.result !== sp.result || g.pointsAwarded !== sp.pointsAwarded) {
      Object.assign(sp, g);
      changedSeason.push(sp);
    }
  }
  return { picks: changedPicks, seasonPicks: changedSeason };
}

export const autoLedgerId = (season: number, type: 'PERFECT_BONUS' | 'WINLESS_PENALTY', userId: string, week: number) =>
  `auto_${type === 'PERFECT_BONUS' ? '50' : '05'}_${season}_${userId}_w${week}`;

/**
 * Rule 8: the ledger entries a fully graded 5-pick week should produce.
 * Returns the desired set of automatic entries for the whole season; the caller
 * diffs it against what's stored (so a score correction can also remove one).
 */
export function expectedWeeklyBonuses(league: League, today: string): LedgerEntry[] {
  const byKey = new Map<string, Pick[]>();
  for (const p of league.picks) {
    const k = `${p.userId}|${p.week}`;
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(p);
  }
  const out: LedgerEntry[] = [];
  for (const user of league.users) {
    for (let w = 1; w <= 18; w++) {
      const picks = byKey.get(`${user.id}|${w}`) ?? [];
      if (picks.length !== 5 || picks.some((p) => p.result === 'pending')) continue;
      const wins = picks.filter((p) => p.result === 'win').length;
      const losses = picks.filter((p) => p.result === 'loss').length;
      if (wins === 5) out.push(bonusEntry(league.seasonYear, user, w, 'PERFECT_BONUS', today));
      if (losses === 5) out.push(bonusEntry(league.seasonYear, user, w, 'WINLESS_PENALTY', today));
    }
  }
  return out;
}

function bonusEntry(season: number, user: Player, week: number, type: 'PERFECT_BONUS' | 'WINLESS_PENALTY', date: string): LedgerEntry {
  return {
    id: autoLedgerId(season, type, user.id, week),
    userId: user.id,
    week,
    type,
    amount: BONUS_AMOUNT,
    description:
      type === 'PERFECT_BONUS'
        ? `🔥 Perfect Week ${week} (5-0)! +$${BONUS_AMOUNT} cash bounty from the pot`
        : `💀 Winless Week ${week} (0-5): $${BONUS_AMOUNT} penalty paid into the pot`,
    date,
  };
}

/**
 * Diff the desired automatic entries against the stored ledger.
 * Manually entered bonuses (non-auto ids) for the same week count as already present.
 */
export function diffWeeklyBonuses(ledger: LedgerEntry[], expected: LedgerEntry[]) {
  const expectedIds = new Set(expected.map((e) => e.id));
  const present = (e: LedgerEntry) =>
    ledger.some((l) => l.id === e.id || (l.userId === e.userId && l.week === e.week && l.type === e.type));
  const add = expected.filter((e) => !present(e));
  const remove = ledger.filter((l) => l.id.startsWith('auto_') && !expectedIds.has(l.id));
  return { add, remove };
}
