// Rules 1-5 and 7: validating weekly picks, season over/unders, and Blazing Week.
import { isGameStarted, isWeekUnlocked, formatUnlock, weekUnlockTime } from './time';
import { REGULAR_WEEKS, RuleError, type Game, type League, type Pick, type PickGroup, type Player, type SeasonPick, type Side } from './types';

export interface PickInput {
  gameId: string;
  pickedTeam: Side;
  isLock?: boolean;
}

export interface WeeklyPicksPlan {
  picks: Pick[];
  isBlazing: boolean;
  /** Set when this submission spends the player's Blazing Week. */
  claimBlazingWeek: number | null;
}

/** A week's must-pick groups with their games. */
export function pickGroups(league: League, week: number): (PickGroup & { games: Game[] })[] {
  return (league.weeklyConfigs[week]?.groups ?? []).map((g) => ({
    ...g,
    games: league.games.filter((x) => x.week === week && x.pickGroup === g.key),
  }));
}

/**
 * How each group stands for one player: a group whose games kicked off before
 * the player could reach its minimum has lost slots, scored as losses.
 */
export function groupStatus(league: League, week: number, pickedIds: Set<string>, now: Date) {
  return pickGroups(league, week).map((g) => {
    const open = g.games.filter((x) => !isGameStarted(x, now) || pickedIds.has(x.id)).length;
    const lost = Math.max(0, g.minPicks - open);
    return { ...g, lost, need: g.minPicks - lost };
  });
}

export function planWeeklyPicks(
  league: League,
  user: Player,
  week: number,
  input: PickInput[],
  requestBlazing: boolean,
  now: Date,
  newId: () => string,
): WeeklyPicksPlan {
  if (!Number.isInteger(week) || week < 1 || week > REGULAR_WEEKS) throw new RuleError('Week must be between 1 and 18.');

  if (!isWeekUnlocked(league, week, now)) {
    const when = formatUnlock.full(weekUnlockTime(league, week));
    throw new RuleError(`Week ${week} picks open ${when}.`);
  }

  const games = new Map(league.games.map((g) => [g.id, g]));
  const existing = new Map(
    league.picks.filter((p) => p.userId === user.id && p.week === week).map((p) => [p.gameId, p]),
  );

  // Must-pick groups: pick at least N from each. A slot a group can no longer
  // fill (its games kicked off unpicked) is an automatic loss: submit the rest
  // and it's scored as missed.
  const groups = groupStatus(league, week, new Set(existing.keys()), now);
  const lost = groups.reduce((s, g) => s + g.lost, 0);
  const required = 5 - lost;

  if (!Array.isArray(input) || input.length !== required) {
    throw new RuleError(
      lost
        ? `${lost} must-pick ${lost === 1 ? 'slot' : 'slots'} can't be filled any more (those games kicked off), so ${lost === 1 ? 'it is a loss' : 'they are losses'}. Pick your other ${required} games.`
        : 'You must pick exactly 5 games against the spread.',
    );
  }
  if (new Set(input.map((p) => p.gameId)).size !== input.length) throw new RuleError('Each pick must be a different game.');
  for (const p of input) {
    if (p.pickedTeam !== 'home' && p.pickedTeam !== 'away') throw new RuleError('Each pick must take the home or away side.');
  }
  for (const g of groups) {
    const picked = input.filter((p) => g.games.some((x) => x.id === p.gameId)).length;
    if (picked < g.need) {
      throw new RuleError(
        g.games.length === 1
          ? `You must include the must-pick game: ${g.games[0].awayTeam.name} @ ${g.games[0].homeTeam.name}.`
          : `Pick at least ${g.need} from ${g.name}.`,
      );
    }
  }

  // Blazing Week: once a season; week 18 is automatic if never used.
  const used = user.blazingWeekUsed;
  if (requestBlazing && used != null && used !== week) {
    throw new RuleError(`You already used your Blazing Week in week ${used}.`);
  }
  const isBlazing = requestBlazing || used === week || (week === 18 && used == null);
  const claimBlazingWeek = isBlazing && used == null ? week : null;

  if (!isBlazing && input.filter((p) => p.isLock).length !== 1) {
    throw new RuleError('Mark exactly 1 of your picks as your Lock (worth ±2).');
  }

  // A pick on a game that has kicked off is frozen: it must be resubmitted unchanged.
  for (const [gameId, prev] of existing) {
    if (isGameStarted(games.get(gameId), now) && !input.some((p) => p.gameId === gameId)) {
      throw new RuleError(`Your pick on ${prev.pickedTeamName} is locked in because that game has kicked off.`);
    }
  }

  const picks = input.map((p): Pick => {
    const game = games.get(p.gameId);
    if (!game || game.week !== week) throw new RuleError(`Game ${p.gameId} is not a week ${week} game.`);
    const isLock = isBlazing || !!p.isLock;
    const prev = existing.get(p.gameId);

    if (isGameStarted(game, now)) {
      if (!prev || prev.pickedTeam !== p.pickedTeam || prev.isLock !== isLock) {
        throw new RuleError(`${game.awayTeam.name} @ ${game.homeTeam.name} has already kicked off.`);
      }
      return { ...prev, isBlazingWeek: isBlazing };
    }

    const spread = p.pickedTeam === 'home' ? game.homeSpread : game.awaySpread;
    if (spread == null) throw new RuleError(`No spread is set yet for ${game.awayTeam.name} @ ${game.homeTeam.name}.`);

    return {
      id: newId(),
      userId: user.id,
      week,
      gameId: game.id,
      pickedTeam: p.pickedTeam,
      pickedTeamName: p.pickedTeam === 'home' ? game.homeTeam.name : game.awayTeam.name,
      lockedSpread: spread,
      isLock,
      isBlazingWeek: isBlazing,
      markedLock: !!p.isLock,
      result: 'pending',
      pointsAwarded: 0,
      submittedAt: now.toISOString(),
    };
  });

  return { picks, isBlazing, claimBlazingWeek };
}

export interface SeasonPickInput {
  teamId: string;
  selection: 'OVER' | 'UNDER';
  isLock?: boolean;
}

/** Win-total lines are taken, and Season O/U picks open, this long before the season's first kickoff. */
export const SEASON_OU_OPEN_MS = 2 * 24 * 60 * 60 * 1000;

/** The Season O/U pick window: opens 2 days before the season's first kickoff, closes at that kickoff. */
export function seasonOUWindow(league: League): { opensAt: string | null; closesAt: string | null } {
  const kicks = league.games.filter((g) => g.week <= REGULAR_WEEKS).map((g) => new Date(g.kickoffTime).getTime()).filter(Number.isFinite);
  if (!kicks.length) return { opensAt: null, closesAt: null };
  const first = Math.min(...kicks);
  return { opensAt: new Date(first - SEASON_OU_OPEN_MS).toISOString(), closesAt: new Date(first).toISOString() };
}

/** Before the window opens the commissioner may still change win-total lines. */
export function winTotalsEditable(league: League, now: Date): boolean {
  const { opensAt } = seasonOUWindow(league);
  return opensAt == null || now < new Date(opensAt);
}

/** Validate a commissioner's win-total lines ({teamId: line}); every line must end in .5. Unchanged lines are skipped. */
export function checkWinTotals(league: League, lines: Record<string, unknown>, now: Date): Map<string, number | null> {
  if (!lines || typeof lines !== 'object') throw new RuleError('Send lines as {teamId: line}.');
  const editable = winTotalsEditable(league, now);
  const teams = new Map(league.seasonTeams.map((t) => [t.teamId, t]));
  const out = new Map<string, number | null>();
  for (const [teamId, v] of Object.entries(lines)) {
    const team = teams.get(teamId);
    if (!team) throw new RuleError(`Team ${teamId} not found.`);
    const blank = v == null || v === '';
    // Once picks open, entered lines are fixed; a team still missing its line can be filled in.
    if (!editable) {
      if (team.winTotalLine != null && (blank || Number(v) !== team.winTotalLine)) {
        throw new RuleError('Win-total lines were fixed when Season O/U picks opened, 2 days before the first kickoff.');
      }
      if (team.winTotalLine != null || blank) continue;
      if (league.games.some((g) => g.week <= REGULAR_WEEKS && isGameStarted(g, now))) throw new RuleError('The season has started; win-total lines can no longer be added.');
    }
    if (blank) { out.set(teamId, null); continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n >= 17 || Math.abs(n % 1) !== 0.5) throw new RuleError(`${teamId.toUpperCase()}: win totals must end in .5 and be between 0.5 and 16.5.`);
    out.set(teamId, n);
  }
  return out;
}

export function planSeasonPicks(league: League, user: Player, input: SeasonPickInput[], now: Date, newId: () => string): SeasonPick[] {
  if (league.seasonOULocked) throw new RuleError('Season over/under picks are closed for this season.');
  if (league.games.some((g) => g.week <= REGULAR_WEEKS && isGameStarted(g, now))) {
    throw new RuleError('Season over/under picks were due before the first kickoff of the season.');
  }
  const { opensAt } = seasonOUWindow(league);
  if (!opensAt || now < new Date(opensAt)) {
    throw new RuleError(opensAt ? `Season over/under picks open ${formatUnlock.full(new Date(opensAt))}, 2 days before the first kickoff.` : 'Season over/under picks open 2 days before the first kickoff; the schedule is not loaded yet.');
  }
  if (!Array.isArray(input) || input.length !== 5) throw new RuleError('Pick exactly 5 teams for your season over/unders.');
  if (new Set(input.map((p) => p.teamId)).size !== 5) throw new RuleError('Your 5 over/unders must be 5 different teams.');
  if (input.filter((p) => p.isLock).length !== 1) throw new RuleError('Mark exactly 1 team as your season over/under Lock.');

  const teams = new Map(league.seasonTeams.map((t) => [t.teamId, t]));
  return input.map((p) => {
    const team = teams.get(p.teamId);
    if (!team) throw new RuleError(`Team ${p.teamId} not found.`);
    if (p.selection !== 'OVER' && p.selection !== 'UNDER') throw new RuleError('Selection must be OVER or UNDER.');
    if (team.winTotalLine == null) throw new RuleError(`${team.teamName} has no win-total line yet; ask the commissioner.`);
    return {
      id: newId(),
      userId: user.id,
      teamId: team.teamId,
      selection: p.selection,
      line: team.winTotalLine,
      isLock: !!p.isLock,
      result: 'pending',
      pointsAwarded: 0,
      submittedAt: now.toISOString(),
    };
  });
}

/** Who may set a Blazing Week: the commissioner any time; a player only once, before using it. */
export function checkBlazingWeekChange(league: League, actor: Player, target: Player, week: number | null, now: Date) {
  if (week != null && (!Number.isInteger(week) || week < 1 || week > 18)) throw new RuleError('Week must be between 1 and 18.');
  if (actor.role === 'admin') return;
  if (actor.id !== target.id) throw new RuleError('Only the commissioner can change another player’s Blazing Week.', 403);
  if (week == null) throw new RuleError('Only the commissioner can clear a Blazing Week.', 403);
  if (target.blazingWeekUsed === week) return;
  if (target.blazingWeekUsed != null) throw new RuleError(`You already used your Blazing Week in week ${target.blazingWeekUsed}.`);
  // Declared before any of your picks that week kicks off, so a result you already know can't be doubled.
  const games = new Map(league.games.map((g) => [g.id, g]));
  const started = league.picks.some((p) => p.userId === target.id && p.week === week && isGameStarted(games.get(p.gameId), now));
  if (started) throw new RuleError(`Week ${week} has already kicked off for your picks; declare a Blazing Week before your first pick of the week starts.`);
}
