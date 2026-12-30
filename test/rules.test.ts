import { describe, expect, it } from 'vitest';
import { findMatch, mergeEspn, mergeScoreOnly, newGameFromEspn, parseScoreboard, parseTeamRecords, scoreboardUrl } from '../src/rules/espn';
import { diffWeeklyBonuses, expectedBonuses, gradePick, gradeSeasonPick, missedPicks, regradeLeague } from '../src/rules/grading';
import { checkBlazingWeekChange, checkWinTotals, planSeasonPicks, seasonOUWindow, winTotalsEditable, planWeeklyPicks, type PickInput } from '../src/rules/picks';
import { computeStandings, potTotal, roundHalfEven, skoldierOfTheYear } from '../src/rules/standings';
import { isWeekUnlocked, weekUnlockTime } from '../src/rules/time';
import { RuleError, type Game, type League, type Pick, type Player, type SeasonTeam } from '../src/rules/types';
import { cleanAvatar, cleanName } from '../src/rules/profile';
import { loadFixture } from './fixture';

let seq = 0;
const id = () => `id_${++seq}`;

function game(over: Partial<Game> = {}): Game {
  return {
    id: over.id ?? id(), season: 2027, week: 1,
    homeTeam: { name: 'Home', abbreviation: 'HOM', logo: '', record: '' },
    awayTeam: { name: 'Away', abbreviation: 'AWY', logo: '', record: '' },
    homeSpread: -3.5, awaySpread: 3.5, overUnder: 44, kickoffTime: '2027-09-12T17:00:00Z',
    status: 'scheduled', homeScore: null, awayScore: null, liveClockDetail: '', espnId: null,
    isManualOverride: false, pickGroup: null, source: 'espn', ...over,
  };
}

function pick(over: Partial<Pick> = {}): Pick {
  return {
    id: id(), userId: 'u1', week: 1, gameId: 'g', pickedTeam: 'home', pickedTeamName: 'Home', lockedSpread: -3,
    isLock: false, isBlazingWeek: false, markedLock: false, result: 'pending', pointsAwarded: 0, submittedAt: '', ...over,
  };
}

// Arbitrary test inputs. Real amounts are commissioner settings per season.
const BUY_IN = 100;
const BONUS = 10;

const alice: Player = { id: 'u1', name: 'Alice', email: 'a@x.com', role: 'player', avatar: '', blazingWeekUsed: null, buyInPaid: true };
const boss: Player = { ...alice, id: 'u0', name: 'Boss', role: 'admin' };

/** Week 1 2027: a final Thursday-night game (Sept 9) and 8 Sunday games (Sept 12). */
function league(over: Partial<League> = {}): League {
  const games = Array.from({ length: 8 }, (_, n) => game({ id: `g${n}` }));
  games.push(game({ id: 'thu', kickoffTime: '2027-09-10T00:20:00Z', status: 'final', homeScore: 20, awayScore: 10 }));
  const weeklyConfigs: League['weeklyConfigs'] = {};
  for (let w = 1; w <= 18; w++) weeklyConfigs[w] = { week: w, unlockTime: null, forceUnlocked: false, featuredPickerId: null, isFinalized: false, groups: [] };
  return {
    seasonYear: 2027, buyIn: BUY_IN, bonusAmount: BONUS, currentWeek: 1, isSeasonStarted: true, seasonOULocked: false,
    users: [alice, boss], games, picks: [], weeklyConfigs, seasonTeams: [], seasonPicks: [], ledger: [], ...over,
  };
}

const SAT = new Date('2027-09-11T16:00:00Z'); // after Thursday's unlock, before Sunday's kickoffs
const AFTER_WEEK = new Date('2027-09-14T12:00:00Z'); // every week 1 game has kicked off
function feature(l: League, group: { key: string; name: string; minPicks: number }, gameIds: string[]) {
  l.weeklyConfigs[1].groups.push(group);
  for (const g of l.games) if (gameIds.includes(g.id)) g.pickGroup = group.key;
}
const five = (lockIdx = 0): PickInput[] => [0, 1, 2, 3, 4].map((n) => ({ gameId: `g${n}`, pickedTeam: 'home', isLock: n === lockIdx }));

describe('grading against the spread', () => {
  const final = (h: number, a: number) => game({ status: 'final', homeScore: h, awayScore: a });
  it('covers, fails and pushes', () => {
    expect(gradePick(pick({ lockedSpread: -3 }), final(24, 20))).toEqual({ result: 'win', pointsAwarded: 1 });
    expect(gradePick(pick({ lockedSpread: -3 }), final(22, 20))).toEqual({ result: 'loss', pointsAwarded: -1 });
    expect(gradePick(pick({ lockedSpread: -3 }), final(23, 20))).toEqual({ result: 'push', pointsAwarded: 0 });
    expect(gradePick(pick({ pickedTeam: 'away', lockedSpread: 3 }), final(22, 20))).toEqual({ result: 'win', pointsAwarded: 1 });
  });
  it('the Lock is worth ±2', () => {
    expect(gradePick(pick({ isLock: true }), final(30, 0))).toEqual({ result: 'win', pointsAwarded: 2 });
    expect(gradePick(pick({ isLock: true }), final(0, 30))).toEqual({ result: 'loss', pointsAwarded: -2 });
  });
  it('uses the spread locked at pick time, not the current line', () => {
    expect(gradePick(pick({ lockedSpread: -2.5 }), final(23, 20)).result).toBe('win');
  });
  it('stays pending until the game is final', () => {
    expect(gradePick(pick(), game({ status: 'in_progress', homeScore: 30, awayScore: 0 })).result).toBe('pending');
  });
});

describe('pick window: Thursday morning', () => {
  it('opens Thursday 6:00 AM ET of the week', () => {
    const l = league();
    expect(weekUnlockTime(l, 1).toISOString()).toBe('2027-09-09T10:00:00.000Z'); // Thu Sept 9, 6 AM EDT
    expect(isWeekUnlocked(l, 1, new Date('2027-09-09T09:59:59Z'))).toBe(false);
    expect(isWeekUnlocked(l, 1, new Date('2027-09-09T10:00:00Z'))).toBe(true);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, new Date('2027-09-08T12:00:00Z'), id)).toThrow(/open Thursday/);
  });
  it('opens the Thursday before a week with no Thursday game', () => {
    const l = league({ games: [game({ week: 10, kickoffTime: '2027-11-14T18:00:00Z' })] }); // Sunday only
    expect(weekUnlockTime(l, 10).toISOString()).toBe('2027-11-11T11:00:00.000Z'); // Thu Nov 11, 6 AM EST
  });
  it('stays closed until the week has games', () => {
    expect(isWeekUnlocked(league({ games: [] }), 3, new Date('2028-01-01T00:00:00Z'))).toBe(false);
  });
  it('the commissioner can force a week open early', () => {
    const l = league();
    l.weeklyConfigs[1].forceUnlocked = true;
    expect(isWeekUnlocked(l, 1, new Date('2027-08-01T00:00:00Z'))).toBe(true);
  });
});

describe('weekly picks', () => {
  it('accepts 5 picks with exactly 1 Lock and freezes the spread', () => {
    const plan = planWeeklyPicks(league(), alice, 1, five(), false, SAT, id);
    expect(plan.picks).toHaveLength(5);
    expect(plan.picks.filter((p) => p.isLock)).toHaveLength(1);
    expect(plan.picks[0].lockedSpread).toBe(-3.5);
  });
  it('rejects anything but exactly 5 distinct games', () => {
    expect(() => planWeeklyPicks(league(), alice, 1, five().slice(0, 4), false, SAT, id)).toThrow(/exactly 5/);
    const dup = five();
    dup[4] = { ...dup[3] };
    expect(() => planWeeklyPicks(league(), alice, 1, dup, false, SAT, id)).toThrow(/different game/);
  });
  it('rejects zero or two Locks', () => {
    expect(() => planWeeklyPicks(league(), alice, 1, five().map((p) => ({ ...p, isLock: false })), false, SAT, id)).toThrow(/exactly 1/);
    expect(() => planWeeklyPicks(league(), alice, 1, five().map((p, n) => ({ ...p, isLock: n < 2 })), false, SAT, id)).toThrow(/exactly 1/);
  });
  it('must include the featured game', () => {
    const l = league();
    feature(l, { key: 'f', name: 'Featured game', minPicks: 1 }, ['g7']);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/must-pick/);
    const withFeatured = five();
    withFeatured[4] = { gameId: 'g7', pickedTeam: 'away' };
    expect(planWeeklyPicks(l, alice, 1, withFeatured, false, SAT, id).picks).toHaveLength(5);
  });
  it('a featured game that kicked off unpicked is a missed slot: pick the other 4', () => {
    const l = league();
    feature(l, { key: 'f', name: 'Featured game', minPicks: 1 }, ['thu']);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/other 4/);
    expect(planWeeklyPicks(l, alice, 1, five().slice(0, 4), false, SAT, id).picks).toHaveLength(4);
  });
  it('a group needs at least its minimum ("must pick 1, can pick both")', () => {
    const l = league();
    feature(l, { key: 'f', name: 'Feature games', minPicks: 1 }, ['g6', 'g7']);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/at least 1 from Feature games/);
    const one = five();
    one[4] = { gameId: 'g7', pickedTeam: 'away' };
    expect(planWeeklyPicks(l, alice, 1, one, false, SAT, id).picks).toHaveLength(5);
    const both = five();
    both[3] = { gameId: 'g6', pickedTeam: 'home' };
    both[4] = { gameId: 'g7', pickedTeam: 'away' };
    expect(planWeeklyPicks(l, alice, 1, both, false, SAT, id).picks).toHaveLength(5);
  });
  it('several groups each need their minimum (Thanksgiving: 2 + 2 + 1)', () => {
    const l = league();
    feature(l, { key: 'a', name: 'Entrees', minPicks: 2 }, ['g0', 'g1', 'g2']);
    feature(l, { key: 'b', name: 'Sides', minPicks: 2 }, ['g3', 'g4', 'g5']);
    feature(l, { key: 'c', name: 'Desserts', minPicks: 1 }, ['g6', 'g7']);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/at least 1 from Desserts/);
    const ok = five();
    ok[2] = { gameId: 'g6', pickedTeam: 'home' };
    expect(planWeeklyPicks(l, alice, 1, ok, false, SAT, id).picks).toHaveLength(5);
  });
  it('refuses a game that has kicked off', () => {
    const picks = five();
    picks[4] = { gameId: 'thu', pickedTeam: 'home' };
    expect(() => planWeeklyPicks(league(), alice, 1, picks, false, SAT, id)).toThrow(/kicked off/);
  });
  it('an existing pick on a started game must be kept unchanged', () => {
    const l = league();
    l.picks.push(pick({ gameId: 'thu', week: 1, userId: 'u1', pickedTeam: 'away', pickedTeamName: 'Away', lockedSpread: 3 }));
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/locked in/);
    const flipped = five();
    flipped[4] = { gameId: 'thu', pickedTeam: 'home' };
    expect(() => planWeeklyPicks(l, alice, 1, flipped, false, SAT, id)).toThrow(/kicked off/);
    const kept = five();
    kept[4] = { gameId: 'thu', pickedTeam: 'away' };
    expect(planWeeklyPicks(l, alice, 1, kept, false, SAT, id).picks.find((p) => p.gameId === 'thu')?.lockedSpread).toBe(3);
  });
});

describe('Blazing Week', () => {
  it('makes all 5 picks Locks and spends the Blazing Week', () => {
    const plan = planWeeklyPicks(league(), alice, 1, five(), true, SAT, id);
    expect(plan.picks.every((p) => p.isLock && p.isBlazingWeek)).toBe(true);
    expect(plan.claimBlazingWeek).toBe(1);
    // The player's own Lock is remembered, so clearing Blazing Week restores it.
    expect(plan.picks.filter((p) => p.markedLock).map((p) => p.gameId)).toEqual(['g0']);
  });
  it('can only be used once a season', () => {
    expect(() => planWeeklyPicks(league(), { ...alice, blazingWeekUsed: 3 }, 1, five(), true, SAT, id)).toThrow(/already used/);
  });
  it('week 18 is automatic for anyone who never used it', () => {
    const l = league({ games: Array.from({ length: 5 }, (_, n) => game({ id: `g${n}`, week: 18, kickoffTime: '2028-01-09T18:00:00Z' })) });
    const plan = planWeeklyPicks(l, alice, 18, five().map((p) => ({ ...p, isLock: false })), false, new Date('2028-01-07T12:00:00Z'), id);
    expect(plan.isBlazing).toBe(true);
    expect(plan.picks.every((p) => p.isLock)).toBe(true);
  });
  it('players set their own once; only the commissioner overrides', () => {
    const l = league();
    expect(() => checkBlazingWeekChange(l, alice, alice, 5, SAT)).not.toThrow();
    expect(() => checkBlazingWeekChange(l, { ...alice, blazingWeekUsed: 3 }, { ...alice, blazingWeekUsed: 3 }, 5, SAT)).toThrow(RuleError);
    expect(() => checkBlazingWeekChange(l, alice, boss, 5, SAT)).toThrow(/commissioner/);
    expect(() => checkBlazingWeekChange(l, boss, { ...alice, blazingWeekUsed: 3 }, null, SAT)).not.toThrow();
  });
  it("can't be declared once one of your picks that week has kicked off", () => {
    const g0 = game({ id: 'g0', kickoffTime: '2027-09-12T17:00:00Z' });
    const g1 = game({ id: 'g1', kickoffTime: '2027-09-13T00:20:00Z' });
    const l = league({ games: [g0, g1], picks: [pick({ gameId: 'g1' })] });
    const sunAfternoon = new Date('2027-09-12T20:00:00Z'); // g0 started, but alice only picked g1
    expect(() => checkBlazingWeekChange(l, alice, alice, 1, sunAfternoon)).not.toThrow();
    const after = new Date('2027-09-14T12:00:00Z');
    expect(() => checkBlazingWeekChange(l, alice, alice, 1, after)).toThrow(/already kicked off/);
    expect(() => checkBlazingWeekChange(l, boss, alice, 1, after)).not.toThrow(); // commissioner may still fix it
  });
});

describe('missed picks are automatic losses', () => {
  it('nothing is missed until every game of the week has kicked off', () => {
    expect(missedPicks(league(), SAT)).toEqual([]);
  });
  it('a skipped week is 0-6: four -1s and a -2 Lock', () => {
    const missed = missedPicks(league({ users: [alice] }), AFTER_WEEK);
    expect(missed.map((p) => p.pointsAwarded).sort()).toEqual([-1, -1, -1, -1, -2].sort());
    const s = computeStandings(league({ users: [alice] }), AFTER_WEEK)[0];
    expect([s.wins, s.losses]).toEqual([0, 6]);
  });
  it('a missing slot is a Lock loss only if no Lock was marked', () => {
    const four = (lock: boolean) => [0, 1, 2, 3].map((n) => pick({ gameId: `g${n}`, isLock: lock && n === 0 }));
    expect(missedPicks(league({ users: [alice], picks: four(true) }), AFTER_WEEK).map((p) => p.pointsAwarded)).toEqual([-1]);
    expect(missedPicks(league({ users: [alice], picks: four(false) }), AFTER_WEEK).map((p) => p.pointsAwarded)).toEqual([-2]);
  });
  it('a skipped Blazing Week is 0-10', () => {
    const missed = missedPicks(league({ users: [{ ...alice, blazingWeekUsed: 1 }] }), AFTER_WEEK);
    expect(missed.reduce((s, p) => s + p.pointsAwarded, 0)).toBe(-10);
  });
  it('a skipped week pays the winless penalty', () => {
    const l = league({ users: [alice] });
    expect(expectedBonuses(l, AFTER_WEEK)).toMatchObject([{ type: 'WINLESS_PENALTY', userId: 'u1', week: 1 }]);
  });
});

describe('season over/under', () => {
  const team: SeasonTeam = { teamId: 'kc', teamName: 'KC', abbrev: 'KC', logo: '', conference: 'AFC', division: 'West', winTotalLine: 11.5, currentWins: 0, currentLosses: 0, currentTies: 0 };
  const sp = (selection: 'OVER' | 'UNDER', isLock = false) => ({ id: 'x', userId: 'u1', teamId: 'kc', selection, line: 11.5, isLock, result: 'pending' as const, pointsAwarded: 0, submittedAt: '' });
  const teams = ['a', 'b', 'c', 'd', 'e'].map((t) => ({ ...team, teamId: t }));
  const input = teams.map((t, n) => ({ teamId: t.teamId, selection: 'OVER' as const, isLock: n === 0 }));
  const BEFORE_SEASON = new Date('2027-09-11T12:00:00Z'); // picks open 2 days before the 09-12 kickoff

  it('a tie counts against the most wins still possible', () => {
    const t = (w: number, l: number, ties: number) => ({ ...team, winTotalLine: 8.5, currentWins: w, currentLosses: l, currentTies: ties });
    const line85 = (sel: 'OVER' | 'UNDER') => ({ ...sp(sel), line: 8.5 });
    expect(gradeSeasonPick(line85('OVER'), t(8, 8, 1)).result).toBe('loss');
    expect(gradeSeasonPick(line85('UNDER'), t(8, 8, 1)).result).toBe('win');
    expect(gradeSeasonPick({ ...sp('UNDER'), line: 9.5 }, { ...team, currentWins: 9, currentLosses: 7, currentTies: 1 }).result).toBe('win');
    expect(gradeSeasonPick(line85('OVER'), t(8, 7, 1)).result).toBe('pending'); // one game left: 9 wins still possible
  });
  it('grades once the result is certain', () => {
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentWins: 12 }).result).toBe('win');
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentLosses: 6 }).result).toBe('loss');
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentWins: 11, currentLosses: 5 }).result).toBe('pending');
    expect(gradeSeasonPick(sp('UNDER', true), { ...team, currentLosses: 6 })).toEqual({ result: 'win', pointsAwarded: 2 });
    expect(gradeSeasonPick(sp('UNDER', true), { ...team, currentWins: 12 })).toEqual({ result: 'loss', pointsAwarded: -2 });
  });
  it('needs 5 distinct teams and 1 Lock', () => {
    const preseason = league({ seasonTeams: teams, games: [game()] });
    expect(planSeasonPicks(preseason, alice, input, BEFORE_SEASON, id)).toHaveLength(5);
    expect(() => planSeasonPicks(preseason, alice, input.map((p) => ({ ...p, isLock: true })), BEFORE_SEASON, id)).toThrow(/exactly 1/);
  });
  it('closes at the first kickoff of the season, or when the commissioner locks it', () => {
    expect(() => planSeasonPicks(league({ seasonTeams: teams }), alice, input, SAT, id)).toThrow(/first kickoff/);
    expect(() => planSeasonPicks(league({ seasonTeams: teams, seasonOULocked: true, games: [game()] }), alice, input, BEFORE_SEASON, id)).toThrow(/closed/);
  });
  it('opens 2 days before the first kickoff, when the win-total lines are fixed', () => {
    const preseason = league({ seasonTeams: teams, games: [game()] }); // first kickoff 2027-09-12T17:00Z
    expect(seasonOUWindow(preseason)).toEqual({ opensAt: '2027-09-10T17:00:00.000Z', closesAt: '2027-09-12T17:00:00.000Z' });
    const early = new Date('2027-09-10T16:59:00Z');
    expect(() => planSeasonPicks(preseason, alice, input, early, id)).toThrow(/open Friday, September 10 at 1:00 PM ET/);
    expect(winTotalsEditable(preseason, early)).toBe(true);
    expect(checkWinTotals(preseason, { a: 10.5, b: '' }, early).get('a')).toBe(10.5);
    expect(() => checkWinTotals(preseason, { a: 10 }, early)).toThrow(/\.5/);
    expect(() => checkWinTotals(preseason, { nope: 9.5 }, early)).toThrow(/not found/);
    const open = new Date('2027-09-10T17:00:00Z');
    const SAT_AFTER_KICK = new Date('2027-09-12T18:00:00Z');
    expect(winTotalsEditable(preseason, open)).toBe(false);
    expect(() => checkWinTotals(preseason, { a: 10.5 }, open)).toThrow(/fixed/);
    expect(checkWinTotals(preseason, { a: 11.5 }, open).size).toBe(0); // unchanged: skipped
    const missing = { ...preseason, seasonTeams: teams.map((t, i) => (i === 0 ? { ...t, winTotalLine: null } : t)) };
    expect(checkWinTotals(missing, { a: 9.5 }, open).get('a')).toBe(9.5); // a blank line can still be filled in
    expect(() => checkWinTotals(missing, { a: 9.5 }, SAT_AFTER_KICK)).toThrow(/season has started/);
    expect(planSeasonPicks(preseason, alice, input, open, id)).toHaveLength(5);
  });
  it('a team with no win-total line cannot be picked', () => {
    const noLine = league({ seasonTeams: teams.map((t, i) => (i === 0 ? { ...t, winTotalLine: null } : t)), games: [game()] });
    expect(() => planSeasonPicks(noLine, alice, input, BEFORE_SEASON, id)).toThrow(/no win-total line/);
  });
  it('a 6-0 season O/U pays the bounty, 0-6 the penalty', () => {
    const graded = (result: 'win' | 'loss') =>
      [0, 1, 2, 3, 4].map((n) => ({ ...sp('OVER', n === 0), id: `s${n}`, teamId: `t${n}`, result, pointsAwarded: (n === 0 ? 2 : 1) * (result === 'win' ? 1 : -1) }));
    const users = [alice];
    expect(expectedBonuses(league({ users, seasonPicks: graded('win') }), SAT)).toMatchObject([{ type: 'PERFECT_BONUS', week: null, amount: BONUS }]);
    expect(expectedBonuses(league({ users, seasonPicks: graded('loss') }), SAT)).toMatchObject([{ type: 'WINLESS_PENALTY', week: null }]);
  });
});

describe('bounties and penalties', () => {
  const graded = (result: 'win' | 'loss', n: number, isLock = n === 0) =>
    pick({ id: `p${n}`, gameId: `g${n}`, result, isLock, pointsAwarded: (isLock ? 2 : 1) * (result === 'win' ? 1 : -1) });
  const perfect = () => league({ users: [alice], picks: [0, 1, 2, 3, 4].map((n) => graded('win', n)) });

  it('a 6-0 week pays the bounty and a 0-6 week the penalty, at the season amount', () => {
    const exp = expectedBonuses(perfect(), SAT);
    expect(exp).toMatchObject([{ type: 'PERFECT_BONUS', amount: BONUS, userId: 'u1', week: 1 }]);
    expect(potTotal({ ...perfect(), ledger: exp })).toBe(BUY_IN - BONUS);
    const bad = league({ users: [alice], picks: [0, 1, 2, 3, 4].map((n) => graded('loss', n)) });
    expect(expectedBonuses(bad, SAT)).toMatchObject([{ type: 'WINLESS_PENALTY', amount: BONUS }]);
  });
  it('a 10-0 Blazing Week earns the bounty and 0-10 pays the penalty', () => {
    const blazing = (r: 'win' | 'loss') => league({ users: [alice], picks: [0, 1, 2, 3, 4].map((n) => graded(r, n, true)) });
    expect(expectedBonuses(blazing('win'), SAT)).toMatchObject([{ type: 'PERFECT_BONUS' }]);
    expect(expectedBonuses(blazing('loss'), SAT)).toMatchObject([{ type: 'WINLESS_PENALTY' }]);
  });
  it('creates nothing until the commissioner sets an amount', () => {
    expect(expectedBonuses({ ...perfect(), bonusAmount: null }, SAT)).toEqual([]);
  });
  it('replaces automatic rows when the amount changes', () => {
    const stored = expectedBonuses(perfect(), SAT);
    const { add, remove } = diffWeeklyBonuses(stored, expectedBonuses({ ...perfect(), bonusAmount: BONUS * 2 }, SAT));
    expect(remove.map((r) => r.id)).toEqual([stored[0].id]);
    expect(add.map((a) => [a.id, a.amount])).toEqual([[stored[0].id, BONUS * 2]]);
  });
  it('removes an automatic bonus after a score correction', () => {
    const l = perfect();
    const stored = expectedBonuses(l, SAT);
    l.picks[1].result = 'loss';
    const { add, remove } = diffWeeklyBonuses(stored, expectedBonuses(l, SAT));
    expect(add).toHaveLength(0);
    expect(remove.map((r) => r.id)).toEqual([stored[0].id]);
  });
  it('a bounty counts as winnings', () => {
    const l = perfect();
    l.ledger = expectedBonuses(l, SAT);
    expect(computeStandings(l, SAT)[0].earnings).toBe(BONUS);
  });
});

describe('standings', () => {
  const p = (userId: string, isLock: boolean, result: 'win' | 'loss') =>
    pick({ userId, isLock, result, pointsAwarded: (isLock ? 2 : 1) * (result === 'win' ? 1 : -1) });

  it('records count a Lock as 2, like the sheet', () => {
    const s = computeStandings(league({ users: [alice], picks: [p('u1', true, 'win'), p('u1', false, 'win'), p('u1', false, 'loss')] }), SAT)[0];
    expect([s.wins, s.losses, s.points]).toEqual([3, 1, 2]);
  });
  it('breaks ties on Lock record', () => {
    const users = ['a', 'b', 'c'].map((u) => ({ ...alice, id: u, name: u }));
    const l = league({
      users,
      picks: [
        p('a', false, 'win'), p('a', false, 'win'), // +2, Locks 0-0
        p('b', true, 'win'), // +2, Locks 1-0
        p('c', true, 'win'), p('c', true, 'loss'), p('c', false, 'win'), p('c', false, 'win'), // +2, Locks 1-1
      ],
    });
    expect(computeStandings(l, SAT).map((s) => s.userId)).toEqual(['b', 'c', 'a']);
  });
  it('splits the pot 50/25/12.5/7.5/5', () => {
    const users = Array.from({ length: 10 }, (_, n) => ({ ...alice, id: `u${n}`, name: `P${n}` }));
    const picks = users.map((u, n) => pick({ userId: u.id, result: 'win', pointsAwarded: 10 - n }));
    const pot = 10 * BUY_IN;
    expect(computeStandings(league({ users, picks }), SAT).map((r) => r.projectedPayout)).toEqual(
      [0.5, 0.25, 0.125, 0.075, 0.05, 0, 0, 0, 0, 0].map((x) => x * pot),
    );
  });
  it('has no pot or payouts until a buy-in is set', () => {
    expect(computeStandings(league({ buyIn: null }), SAT).every((r) => r.projectedPayout === 0)).toBe(true);
  });
  it('rounds halves to even', () => {
    expect(roundHalfEven(17.5)).toBe(18);
    expect(roundHalfEven(10.5)).toBe(10);
  });
});

describe('ties', () => {
  it('rank 1, 1, 3 and split the payouts for the places they cover', () => {
    const users = ['Ann', 'Bea', 'Cal'].map((name, n) => ({ ...alice, id: `t${n}`, name }));
    const won = (userId: string, n: number) => pick({ userId, gameId: `w${n}`, result: 'win', pointsAwarded: 1 });
    const picks = [won('t0', 1), won('t0', 2), won('t1', 1), won('t1', 2), won('t2', 1)];
    const s = computeStandings(league({ users, picks, buyIn: 100 }), SAT);
    expect(s.map((r) => [r.userName, r.rank, r.tied, r.projectedPayout])).toEqual([
      ['Ann', 1, true, 112], // (50% + 25%) of 300, split two ways = 112.5, half to even
      ['Bea', 1, true, 112],
      ['Cal', 3, false, 38], // 12.5% of 300 = 37.5
    ]);
  });
});

describe('Skoldier of the Year', () => {
  it('counts Season O/U picks on the Vikings, win or lose, a Lock counts 2', () => {
    const team = (teamId: string, teamName: string): SeasonTeam => ({ teamId, teamName, abbrev: '', logo: '', conference: 'NFC', division: 'North', winTotalLine: 8.5, currentWins: 0, currentLosses: 0, currentTies: 0 });
    const sp = (userId: string, teamId: string, selection: 'OVER' | 'UNDER', isLock: boolean, result: 'win' | 'loss') =>
      ({ id: `${userId}${teamId}`, userId, teamId, selection, line: 8.5, isLock, result, pointsAwarded: 0, submittedAt: '' });
    const users = [alice, { ...alice, id: 'u2', name: 'Bob' }, { ...alice, id: 'u3', name: 'Cat' }, { ...alice, id: 'u4', name: 'Dan' }];
    const seasonPicks = [
      sp('u1', 'min', 'OVER', true, 'loss'),
      sp('u2', 'min', 'UNDER', true, 'win'),
      sp('u3', 'min', 'OVER', false, 'win'),
      sp('u4', 'gb', 'OVER', true, 'win'), // not the Vikings
    ];
    const vik = game({ id: 'vik', homeTeam: { name: 'Minnesota Vikings', abbreviation: 'MIN', logo: '', record: '' } });
    const picks = [pick({ userId: 'u3', gameId: 'vik', pickedTeam: 'home' })]; // weekly picks don't count
    const sk = skoldierOfTheYear(league({ users, seasonPicks, picks, games: [vik], seasonTeams: [team('min', 'Minnesota Vikings'), team('gb', 'Green Bay Packers')] }));
    expect(sk.leaders.map((r) => [r.userName, r.count])).toEqual([['Alice', 2], ['Bob', 2]]);
    expect(sk.table.map((r) => [r.userName, r.count])).toEqual([['Alice', 2], ['Bob', 2], ['Cat', 1]]);
  });
});

describe('ESPN', () => {
  const payload = {
    events: [{
      id: '401', date: '2027-09-12T17:00Z',
      competitions: [{
        status: { type: { state: 'post', shortDetail: 'Final' } },
        competitors: [
          { homeAway: 'home', score: '27', team: { abbreviation: 'KC', displayName: 'Kansas City Chiefs' }, records: [{ type: 'total', summary: '9-4' }] },
          { homeAway: 'away', score: '20', team: { abbreviation: 'BAL', displayName: 'Baltimore Ravens' }, records: [{ type: 'total', summary: '8-4-1' }] },
        ],
        odds: [{ details: 'KC -3.5', spread: -3.5, overUnder: 47.5 }],
      }],
    }],
  };
  it('reads status, scores and the live home spread', () => {
    expect(parseScoreboard(payload)[0]).toMatchObject({ espnId: '401', status: 'final', homeScore: 27, awayScore: 20, homeSpread: -3.5, overUnder: 47.5 });
  });
  it('reads team records for O/U grading', () => {
    expect(parseTeamRecords(payload)).toEqual([{ abbr: 'KC', wins: 9, losses: 4, ties: 0 }, { abbr: 'BAL', wins: 8, losses: 4, ties: 1 }]);
  });
  it('never matches a hand-entered game', () => {
    const e = parseScoreboard(payload)[0];
    const manual = { ...newGameFromEspn(2027, 1, e), source: 'manual' as const, espnId: null };
    expect(findMatch([manual], 1, e)).toBeUndefined();
  });
  it('freezes the line 2 hours before kickoff', () => {
    const e = parseScoreboard(payload)[0];
    const stored = { ...newGameFromEspn(2027, 1, e), homeSpread: -2.5, awaySpread: 2.5 };
    expect(mergeEspn(stored, e, new Date('2027-09-12T14:59Z')).homeSpread).toBe(-3.5); // 2h01m out: follows ESPN
    expect(mergeEspn(stored, e, new Date('2027-09-12T15:00Z')).homeSpread).toBe(-2.5); // 2h out: frozen
  });
});

describe('sample data (weeks 1-9)', () => {
  const l = loadFixture();
  regradeLeague(l);
  const games = new Map(l.games.map((g) => [g.id, g]));

  it('grades every pick on a final game', () => {
    const onFinal = l.picks.filter((p) => games.get(p.gameId)?.status === 'final');
    expect(onFinal.length).toBeGreaterThan(0);
    expect(onFinal.every((p) => p.result !== 'pending')).toBe(true);
  });
  it('standings come out ordered by plus/minus then Lock record', () => {
    const s = computeStandings(l, new Date('2026-11-01T00:00:00Z'));
    for (let n = 1; n < s.length; n++) {
      const [a, b] = [s[n - 1], s[n]];
      const ordered = a.points > b.points || (a.points === b.points && (a.lockWins > b.lockWins || (a.lockWins === b.lockWins && a.lockLosses <= b.lockLosses)));
      expect(ordered).toBe(true);
    }
  });
});

describe('player profiles', () => {
  it('names are plain text', () => {
    expect(cleanName('  Big   O ')).toBe('Big O');
    expect(cleanName("Ben H. (O'Neil) & co")).toBe("Ben H. (O'Neil) & co");
    expect(() => cleanName('<img src=x onerror=alert(1)>')).toThrow(/simple punctuation/);
    expect(() => cleanName('x" onmouseover="y')).toThrow(/simple punctuation/);
    expect(() => cleanName('')).toThrow(/required/);
    expect(() => cleanName('x'.repeat(41))).toThrow(/40/);
  });
  it('avatars are empty or https links that cannot break out of an attribute', () => {
    expect(cleanAvatar('')).toBe('');
    expect(cleanAvatar('https://example.com/me.png')).toBe('https://example.com/me.png');
    expect(() => cleanAvatar('x" onerror="fetch(1)')).toThrow(/https/);
    expect(() => cleanAvatar('https://e.com/a.png" onerror="fetch(1)')).toThrow(/https/);
    expect(() => cleanAvatar('javascript:alert(1)')).toThrow(/https/);
    expect(() => cleanAvatar('data:image/svg+xml,<svg onload=alert(1)>')).toThrow(/https/);
    expect(() => cleanAvatar('http://example.com/me.png')).toThrow(/https/);
  });
});

describe('commissioner score fixes survive the ESPN sync', () => {
  const espn = { espnId: '1', homeAbbr: 'HOM', awayAbbr: 'AWY', homeName: 'Home', awayName: 'Away', homeLogo: '', awayLogo: '', homeRecord: '', awayRecord: '',
    homeSpread: -6.5, overUnder: 40, kickoffTime: '2027-09-12T17:00:00Z', status: 'final' as const, homeScore: 10, awayScore: 20, clockDetail: 'Final' };
  it('a pinned score keeps its status and scores', () => {
    const fixed = game({ status: 'final', homeScore: 24, awayScore: 20, isScoreOverride: true });
    const merged = mergeEspn(fixed, espn, new Date('2027-09-13T00:00:00Z'));
    expect([merged.homeScore, merged.awayScore, merged.status]).toEqual([24, 20, 'final']);
    expect(mergeScoreOnly(fixed, espn).homeScore).toBe(24);
  });
  it('an unpinned game follows ESPN', () => {
    const merged = mergeEspn(game(), espn, new Date('2027-09-13T00:00:00Z'));
    expect([merged.homeScore, merged.awayScore]).toEqual([10, 20]);
  });
});

describe('ESPN matching', () => {
  it('a game ESPN moves to another week keeps its row', () => {
    const stored = game({ id: 'g6', week: 6, espnId: '401' });
    const e = { espnId: '401', homeAbbr: 'HOM', awayAbbr: 'AWY' } as Parameters<typeof findMatch>[2];
    expect(findMatch([stored], 9, e)?.id).toBe('g6');
  });
});
