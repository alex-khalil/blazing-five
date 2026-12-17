// Rules 1-5 and 7: validating weekly picks, season over/unders, and Blazing Week.
import { isGameStarted, isWeekUnlocked, formatUnlock, weekUnlockTime } from './time';
import { RuleError, type League, type Pick, type Player, type SeasonPick, type Side } from './types';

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

export function planWeeklyPicks(
  league: League,
  user: Player,
  week: number,
  input: PickInput[],
  requestBlazing: boolean,
  now: Date,
  newId: () => string,
): WeeklyPicksPlan {
  if (!Number.isInteger(week) || week < 1 || week > 18) throw new RuleError('Week must be between 1 and 18.');

  if (!isWeekUnlocked(league, week, now)) {
    const when = formatUnlock.full(weekUnlockTime(league, week));
    throw new RuleError(`Week ${week} picks are locked until ${when} (Tuesday midnight).`);
  }

  if (!Array.isArray(input) || input.length !== 5) throw new RuleError('You must pick exactly 5 games against the spread.');
  if (new Set(input.map((p) => p.gameId)).size !== 5) throw new RuleError('Your 5 picks must be 5 different games.');
  for (const p of input) {
    if (p.pickedTeam !== 'home' && p.pickedTeam !== 'away') throw new RuleError('Each pick must take the home or away side.');
  }

  const featured = league.weeklyConfigs[week]?.featuredGameId;
  if (featured && !input.some((p) => p.gameId === featured)) {
    throw new RuleError('You must include the featured must-pick game in your 5 picks.');
  }

  // Blazing Week: once a season; week 18 is automatic if never used.
  const used = user.blazingWeekUsed;
  if (requestBlazing && used != null && used !== week) {
    throw new RuleError(`You already used your Blazing Week in week ${used}.`);
  }
  const isBlazing = requestBlazing || used === week || (week === 18 && used == null);
  const claimBlazingWeek = isBlazing && used == null ? week : null;

  if (!isBlazing && input.filter((p) => p.isLock).length !== 1) {
    throw new RuleError('Mark exactly 1 of your 5 picks as your Lock (worth ±2).');
  }

  const games = new Map(league.games.map((g) => [g.id, g]));
  const existing = new Map(
    league.picks.filter((p) => p.userId === user.id && p.week === week).map((p) => [p.gameId, p]),
  );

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

export function planSeasonPicks(league: League, user: Player, input: SeasonPickInput[], now: Date, newId: () => string): SeasonPick[] {
  if (league.seasonOULocked) throw new RuleError('Season over/under picks are closed for this season.');
  if (!Array.isArray(input) || input.length !== 5) throw new RuleError('Pick exactly 5 teams for your season over/unders.');
  if (new Set(input.map((p) => p.teamId)).size !== 5) throw new RuleError('Your 5 over/unders must be 5 different teams.');
  if (input.filter((p) => p.isLock).length !== 1) throw new RuleError('Mark exactly 1 team as your season over/under Lock.');

  const teams = new Map(league.seasonTeams.map((t) => [t.teamId, t]));
  return input.map((p) => {
    const team = teams.get(p.teamId);
    if (!team) throw new RuleError(`Team ${p.teamId} not found.`);
    if (p.selection !== 'OVER' && p.selection !== 'UNDER') throw new RuleError('Selection must be OVER or UNDER.');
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
export function checkBlazingWeekChange(actor: Player, target: Player, week: number | null) {
  if (week != null && (!Number.isInteger(week) || week < 1 || week > 18)) throw new RuleError('Week must be between 1 and 18.');
  if (actor.role === 'admin') return;
  if (actor.id !== target.id) throw new RuleError('Only the commissioner can change another player’s Blazing Week.', 403);
  if (week == null) throw new RuleError('Only the commissioner can clear a Blazing Week.', 403);
  if (target.blazingWeekUsed != null && target.blazingWeekUsed !== week) {
    throw new RuleError(`You already used your Blazing Week in week ${target.blazingWeekUsed}.`);
  }
}
