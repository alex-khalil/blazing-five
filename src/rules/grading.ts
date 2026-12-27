// Grading against the spread, season over/under grading, and the automatic
// 6-0 bounty / 0-6 penalty. All pure: they take data and return data.
import { isGameStarted } from './time';
import { REGULAR_WEEKS, type Game, type LedgerEntry, type League, type Pick, type Player, type Result, type SeasonPick, type SeasonTeam } from './types';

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
  const { currentWins: wins, currentLosses: losses, currentTies: ties = 0 } = team;
  const line = sp.line;
  const mult = sp.isLock ? 2 : 1;
  // A tie is neither a win nor a game left to play, so it lowers the most wins still possible.
  const maxWins = wins + Math.max(0, SEASON_GAMES - wins - losses - (ties || 0));
  const over = wins > line;
  const under = maxWins < line;
  if (sp.selection === 'OVER') {
    if (over) return { result: 'win', pointsAwarded: mult };
    if (under) return { result: 'loss', pointsAwarded: -mult };
  } else {
    if (under) return { result: 'win', pointsAwarded: mult };
    if (over) return { result: 'loss', pointsAwarded: -mult };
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

/** Is the player's Blazing Week this week? (Week 18 if never declared.) */
export const isBlazingFor = (user: Player, week: number) =>
  user.blazingWeekUsed === week || (week === REGULAR_WEEKS && user.blazingWeekUsed == null);

/**
 * Sheet rule: picks are due before kickoff, and a missed pick is an automatic loss.
 * Once every game of a regular-season week has kicked off, each empty slot of a
 * player's 5 becomes a loss. If they hadn't marked a Lock, one missed slot is the
 * Lock (-2); in their Blazing Week every slot is a Lock. Skipping a whole week is
 * therefore 0-6 (0-10 in a Blazing Week). Computed, never stored.
 */
export function missedPicks(league: League, now: Date): Pick[] {
  const out: Pick[] = [];
  // Index once: this runs on every request, so no per-player rescans of every pick.
  const gamesByWeek = new Map<number, Game[]>();
  for (const g of league.games) (gamesByWeek.get(g.week) ?? gamesByWeek.set(g.week, []).get(g.week)!).push(g);
  const picksByKey = new Map<string, Pick[]>();
  for (const p of league.picks) {
    const k = `${p.userId}|${p.week}`;
    (picksByKey.get(k) ?? picksByKey.set(k, []).get(k)!).push(p);
  }
  for (let w = 1; w <= REGULAR_WEEKS; w++) {
    const games = gamesByWeek.get(w) ?? [];
    if (!games.length || !games.every((g) => isGameStarted(g, now))) continue;
    for (const user of league.users) {
      const mine = picksByKey.get(`${user.id}|${w}`) ?? [];
      const missing = 5 - mine.length;
      const blazing = isBlazingFor(user, w);
      const hasLock = mine.some((p) => p.isLock);
      for (let n = 0; n < missing; n++) {
        const isLock = blazing || (!hasLock && n === 0);
        out.push({
          id: `missed_${user.id}_w${w}_${n}`, userId: user.id, week: w, gameId: '', pickedTeam: 'home',
          pickedTeamName: 'Missed pick', lockedSpread: 0, isLock, isBlazingWeek: blazing, markedLock: isLock && !blazing,
          result: 'loss', pointsAwarded: isLock ? -2 : -1, submittedAt: '', isMissed: true,
        });
      }
    }
  }
  return out;
}

/** Real picks plus missed-pick losses: what records, standings and bounties count. */
export const scoredPicks = (league: League, now: Date) => [
  ...league.picks.filter((p) => p.week <= REGULAR_WEEKS),
  ...missedPicks(league, now),
];

type BonusType = 'PERFECT_BONUS' | 'WINLESS_PENALTY';

export const autoLedgerId = (season: number, type: BonusType, userId: string, week: number | null) =>
  week == null
    ? `auto_ou${type === 'PERFECT_BONUS' ? '50' : '05'}_${season}_${userId}`
    : `auto_${type === 'PERFECT_BONUS' ? '50' : '05'}_${season}_${userId}_w${week}`;

/**
 * Bounties and penalties (sheet "Pay" rules): a perfect week (6-0, or 10-0 in a
 * Blazing Week) pays the bounty from the pot; a winless one pays the penalty in.
 * The same for the season over/under once all 5 are decided. Returns the desired
 * automatic entries for the whole season; the caller diffs them against storage,
 * so a score correction or an amount change also fixes stored rows.
 */
export function expectedBonuses(league: League, now: Date): LedgerEntry[] {
  const amount = league.bonusAmount;
  if (amount == null || amount <= 0) return []; // commissioner hasn't set an amount
  const today = now.toISOString().slice(0, 10);
  const byKey = new Map<string, Pick[]>();
  for (const p of scoredPicks(league, now)) {
    const k = `${p.userId}|${p.week}`;
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(p);
  }
  const out: LedgerEntry[] = [];
  const check = (user: Player, week: number | null, results: Result[]) => {
    if (results.length !== 5 || results.includes('pending')) return;
    if (results.every((r) => r === 'win')) out.push(bonusEntry(league.seasonYear, user, week, 'PERFECT_BONUS', amount, today));
    if (results.every((r) => r === 'loss')) out.push(bonusEntry(league.seasonYear, user, week, 'WINLESS_PENALTY', amount, today));
  };
  for (const user of league.users) {
    for (let w = 1; w <= REGULAR_WEEKS; w++) check(user, w, (byKey.get(`${user.id}|${w}`) ?? []).map((p) => p.result));
    check(user, null, league.seasonPicks.filter((p) => p.userId === user.id).map((p) => p.result));
  }
  return out;
}

function bonusEntry(season: number, user: Player, week: number | null, type: BonusType, amount: number, date: string): LedgerEntry {
  const what = week == null ? 'Season O/U' : `Week ${week}`;
  return {
    id: autoLedgerId(season, type, user.id, week),
    userId: user.id,
    week,
    type,
    amount,
    description:
      type === 'PERFECT_BONUS'
        ? `🔥 Perfect ${what}! +$${amount} to your winnings from the pot`
        : `💀 Winless ${what}: $${amount} added to the pot`,
    date,
  };
}

/**
 * Diff the desired automatic entries against the stored ledger.
 * Manually entered bonuses (non-auto ids) for the same week count as already present.
 */
export function diffWeeklyBonuses(ledger: LedgerEntry[], expected: LedgerEntry[]) {
  const want = new Map(expected.map((e) => [e.id, e]));
  // Automatic rows that should no longer exist, or whose amount the commissioner changed.
  const remove = ledger.filter((l) => l.id.startsWith('auto_') && want.get(l.id)?.amount !== l.amount);
  const kept = ledger.filter((l) => !remove.includes(l));
  const present = (e: LedgerEntry) =>
    kept.some((l) => l.id === e.id || (l.userId === e.userId && l.week === e.week && l.type === e.type));
  const add = expected.filter((e) => !present(e));
  return { add, remove };
}
