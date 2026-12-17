import { describe, expect, it } from 'vitest';
import { parseScoreboard } from '../src/rules/espn';
import { diffWeeklyBonuses, expectedWeeklyBonuses, gradePick, gradeSeasonPick, regradeLeague } from '../src/rules/grading';
import { checkBlazingWeekChange, planSeasonPicks, planWeeklyPicks, type PickInput } from '../src/rules/picks';
import { computeStandings, potTotal, roundHalfEven } from '../src/rules/standings';
import { isWeekUnlocked, weekUnlockTime } from '../src/rules/time';
import { RuleError, type Game, type League, type Pick, type Player } from '../src/rules/types';
import { loadFixture } from './fixture';

let seq = 0;
const id = () => `id_${++seq}`;

function game(over: Partial<Game> = {}): Game {
  return {
    id: over.id ?? id(), season: 2027, week: 1,
    homeTeam: { name: 'Home', abbreviation: 'HOM', logo: '', record: '' },
    awayTeam: { name: 'Away', abbreviation: 'AWY', logo: '', record: '' },
    homeSpread: -3, awaySpread: 3, overUnder: 44, kickoffTime: '2027-09-12T17:00:00Z',
    status: 'scheduled', homeScore: null, awayScore: null, liveClockDetail: '', espnId: null,
    isManualOverride: false, isFeatured: false, ...over,
  };
}

function pick(over: Partial<Pick> = {}): Pick {
  return {
    id: id(), userId: 'u1', week: 1, gameId: 'g', pickedTeam: 'home', pickedTeamName: 'Home', lockedSpread: -3,
    isLock: false, isBlazingWeek: false, result: 'pending', pointsAwarded: 0, submittedAt: '', ...over,
  };
}

const alice: Player = { id: 'u1', name: 'Alice', email: 'a@x.com', role: 'player', avatar: '', blazingWeekUsed: null, buyInPaid: true };
const boss: Player = { ...alice, id: 'u0', name: 'Boss', role: 'admin' };

/** 8 Sunday games in week 1 (Sept 12 2027), plus one already-final Thursday game. */
function league(over: Partial<League> = {}): League {
  const games = Array.from({ length: 8 }, (_, n) => game({ id: `g${n}` }));
  games.push(game({ id: 'thu', kickoffTime: '2027-09-10T00:20:00Z', status: 'final', homeScore: 20, awayScore: 10 }));
  const weeklyConfigs: League['weeklyConfigs'] = {};
  for (let w = 1; w <= 18; w++) weeklyConfigs[w] = { week: w, unlockTime: null, forceUnlocked: false, featuredPickerId: null, featuredGameId: null, isFinalized: false };
  return {
    seasonYear: 2027, buyIn: 20, currentWeek: 1, isSeasonStarted: true, seasonOULocked: false,
    users: [alice, boss], games, picks: [], weeklyConfigs, seasonTeams: [], seasonPicks: [], ledger: [], ...over,
  };
}

const SAT = new Date('2027-09-11T16:00:00Z'); // after Tuesday unlock, before Sunday kickoffs
const five = (lockIdx = 0): PickInput[] => [0, 1, 2, 3, 4].map((n) => ({ gameId: `g${n}`, pickedTeam: 'home', isLock: n === lockIdx }));

describe('rule 1-2: grading against the spread', () => {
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

describe('weekly pick validation', () => {
  it('accepts 5 picks with exactly 1 Lock and freezes the spread', () => {
    const plan = planWeeklyPicks(league(), alice, 1, five(), false, SAT, id);
    expect(plan.picks).toHaveLength(5);
    expect(plan.picks.filter((p) => p.isLock)).toHaveLength(1);
    expect(plan.picks[0].lockedSpread).toBe(-3);
  });
  it('rejects anything but exactly 5 distinct games', () => {
    expect(() => planWeeklyPicks(league(), alice, 1, five().slice(0, 4), false, SAT, id)).toThrow(/exactly 5/);
    const dup = five();
    dup[4] = { ...dup[3] };
    expect(() => planWeeklyPicks(league(), alice, 1, dup, false, SAT, id)).toThrow(/different games/);
  });
  it('rule 2: rejects zero or two Locks', () => {
    const none = five().map((p) => ({ ...p, isLock: false }));
    const two = five().map((p, n) => ({ ...p, isLock: n < 2 }));
    expect(() => planWeeklyPicks(league(), alice, 1, none, false, SAT, id)).toThrow(/exactly 1/);
    expect(() => planWeeklyPicks(league(), alice, 1, two, false, SAT, id)).toThrow(/exactly 1/);
  });
  it('rule 3: must include the featured game', () => {
    const l = league();
    l.weeklyConfigs[1].featuredGameId = 'g7';
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/must-pick/);
    const withFeatured = five();
    withFeatured[4] = { gameId: 'g7', pickedTeam: 'away' };
    expect(planWeeklyPicks(l, alice, 1, withFeatured, false, SAT, id).picks).toHaveLength(5);
  });
  it('rule 5: refuses a game that has kicked off', () => {
    const picks = five();
    picks[4] = { gameId: 'thu', pickedTeam: 'home' };
    expect(() => planWeeklyPicks(league(), alice, 1, picks, false, SAT, id)).toThrow(/kicked off/);
  });
  it('rule 5: an existing pick on a started game must be kept unchanged', () => {
    const l = league();
    l.picks.push(pick({ gameId: 'thu', week: 1, userId: 'u1', pickedTeam: 'away', pickedTeamName: 'Away', lockedSpread: 3 }));
    // Dropping it is refused...
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, SAT, id)).toThrow(/locked in/);
    // ...changing its side is refused...
    const flipped = five();
    flipped[4] = { gameId: 'thu', pickedTeam: 'home' };
    expect(() => planWeeklyPicks(l, alice, 1, flipped, false, SAT, id)).toThrow(/kicked off/);
    // ...resubmitting it as-is keeps the original row and spread.
    const kept = five();
    kept[4] = { gameId: 'thu', pickedTeam: 'away' };
    const plan = planWeeklyPicks(l, alice, 1, kept, false, SAT, id);
    expect(plan.picks.find((p) => p.gameId === 'thu')?.lockedSpread).toBe(3);
  });
  it('rule 5: picks open Tuesday 00:00 ET', () => {
    const l = league();
    const unlock = weekUnlockTime(l, 1);
    expect(unlock.toISOString()).toBe('2027-09-07T04:00:00.000Z'); // Tue Sept 7, midnight EDT
    expect(isWeekUnlocked(l, 1, new Date('2027-09-07T03:59:59Z'))).toBe(false);
    expect(isWeekUnlocked(l, 1, new Date('2027-09-07T04:00:00Z'))).toBe(true);
    expect(() => planWeeklyPicks(l, alice, 1, five(), false, new Date('2027-09-06T12:00:00Z'), id)).toThrow(/locked until/);
  });
  it('rule 5: unlock follows Eastern standard time after DST ends', () => {
    const l = league({ games: [game({ week: 10, kickoffTime: '2027-11-14T18:00:00Z' })] });
    expect(weekUnlockTime(l, 10).toISOString()).toBe('2027-11-09T05:00:00.000Z'); // midnight EST
  });
  it('rule 5: the commissioner can force a week open early', () => {
    const l = league();
    l.weeklyConfigs[1].forceUnlocked = true;
    expect(isWeekUnlocked(l, 1, new Date('2027-08-01T00:00:00Z'))).toBe(true);
  });
});

describe('rule 4: Blazing Week', () => {
  it('makes all 5 picks Locks and spends the Blazing Week', () => {
    const plan = planWeeklyPicks(league(), alice, 1, five(), true, SAT, id);
    expect(plan.isBlazing).toBe(true);
    expect(plan.picks.every((p) => p.isLock && p.isBlazingWeek)).toBe(true);
    expect(plan.claimBlazingWeek).toBe(1);
  });
  it('can only be used once a season', () => {
    const used = { ...alice, blazingWeekUsed: 3 };
    expect(() => planWeeklyPicks(league(), used, 1, five(), true, SAT, id)).toThrow(/already used/);
  });
  it('week 18 is automatic for anyone who never used it', () => {
    const l = league({ games: Array.from({ length: 5 }, (_, n) => game({ id: `g${n}`, week: 18, kickoffTime: '2028-01-09T18:00:00Z' })) });
    const plan = planWeeklyPicks(l, alice, 18, five().map((p) => ({ ...p, isLock: false })), false, new Date('2028-01-06T12:00:00Z'), id);
    expect(plan.isBlazing).toBe(true);
    expect(plan.picks.every((p) => p.isLock)).toBe(true);
  });
  it('players set their own once; only the commissioner overrides', () => {
    expect(() => checkBlazingWeekChange(alice, alice, 5)).not.toThrow();
    expect(() => checkBlazingWeekChange({ ...alice, blazingWeekUsed: 3 }, { ...alice, blazingWeekUsed: 3 }, 5)).toThrow(RuleError);
    expect(() => checkBlazingWeekChange(alice, boss, 5)).toThrow(/commissioner/);
    expect(() => checkBlazingWeekChange(boss, { ...alice, blazingWeekUsed: 3 }, null)).not.toThrow();
  });
});

describe('rule 7: season over/under', () => {
  const team = { teamId: 'kc', teamName: 'KC', abbrev: 'KC', logo: '', conference: 'AFC', division: 'West', winTotalLine: 11.5, currentWins: 0, currentLosses: 0, currentTies: 0 };
  const sp = (selection: 'OVER' | 'UNDER', isLock = false) => ({ id: 'x', userId: 'u1', teamId: 'kc', selection, line: 11.5, isLock, result: 'pending' as const, pointsAwarded: 0, submittedAt: '' });
  it('grades once the result is certain', () => {
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentWins: 12 }).result).toBe('win');
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentLosses: 6 }).result).toBe('loss');
    expect(gradeSeasonPick(sp('OVER'), { ...team, currentWins: 11, currentLosses: 5 }).result).toBe('pending');
    expect(gradeSeasonPick(sp('UNDER', true), { ...team, currentLosses: 6 })).toEqual({ result: 'win', pointsAwarded: 2 });
    expect(gradeSeasonPick(sp('UNDER', true), { ...team, currentWins: 12 })).toEqual({ result: 'loss', pointsAwarded: -2 });
  });
  it('needs 5 distinct teams, 1 Lock, and an open window', () => {
    const teams = ['a', 'b', 'c', 'd', 'e'].map((t) => ({ ...team, teamId: t }));
    const input = teams.map((t, n) => ({ teamId: t.teamId, selection: 'OVER' as const, isLock: n === 0 }));
    expect(planSeasonPicks(league({ seasonTeams: teams }), alice, input, SAT, id)).toHaveLength(5);
    expect(() => planSeasonPicks(league({ seasonTeams: teams }), alice, input.map((p) => ({ ...p, isLock: true })), SAT, id)).toThrow(/exactly 1/);
    expect(() => planSeasonPicks(league({ seasonTeams: teams, seasonOULocked: true }), alice, input, SAT, id)).toThrow(/closed/);
  });
});

describe('rule 8: 5-0 bounty and 0-5 penalty', () => {
  const graded = (result: 'win' | 'loss', n: number) => pick({ id: `p${n}`, gameId: `g${n}`, result, pointsAwarded: result === 'win' ? 1 : -1 });
  it('pays a perfect week and charges a winless one', () => {
    const l = league({ picks: [0, 1, 2, 3, 4].map((n) => graded('win', n)) });
    const exp = expectedWeeklyBonuses(l, '2027-09-13');
    expect(exp).toHaveLength(1);
    expect(exp[0]).toMatchObject({ type: 'PERFECT_BONUS', amount: 5, userId: 'u1', week: 1 });
    expect(potTotal({ ...l, ledger: exp })).toBe(2 * 20 - 5);

    const bad = league({ picks: [0, 1, 2, 3, 4].map((n) => graded('loss', n)) });
    const pen = expectedWeeklyBonuses(bad, '2027-09-13');
    expect(pen[0]).toMatchObject({ type: 'WINLESS_PENALTY' });
    expect(potTotal({ ...bad, ledger: pen })).toBe(2 * 20 + 5);
  });
  it('removes an automatic bonus after a score correction', () => {
    const l = league({ picks: [0, 1, 2, 3, 4].map((n) => graded('win', n)) });
    const stored = expectedWeeklyBonuses(l, 'd');
    l.picks[0].result = 'loss';
    const { add, remove } = diffWeeklyBonuses(stored, expectedWeeklyBonuses(l, 'd'));
    expect(add).toHaveLength(0);
    expect(remove.map((r) => r.id)).toEqual([stored[0].id]);
  });
});

describe('rules 9-10: standings and payouts', () => {
  it('breaks ties on Lock wins, then fewer Lock losses', () => {
    const users = ['a', 'b', 'c'].map((u) => ({ ...alice, id: u, name: u }));
    const p = (userId: string, isLock: boolean, result: 'win' | 'loss', pts: number) => pick({ userId, isLock, result, pointsAwarded: pts });
    const l = league({
      users,
      picks: [
        p('a', false, 'win', 1), p('a', false, 'win', 1), // 2 pts, 0 lock wins
        p('b', true, 'win', 2), // 2 pts, 1 lock win
        p('c', true, 'win', 2), p('c', true, 'loss', -2), p('c', false, 'win', 1), p('c', false, 'win', 1), // 2 pts, 1-1 locks
      ],
    });
    expect(computeStandings(l).map((s) => s.userId)).toEqual(['b', 'c', 'a']);
  });
  it('splits the pot 50/25/12.5/7.5/5', () => {
    const users = Array.from({ length: 10 }, (_, n) => ({ ...alice, id: `u${n}` }));
    const s = computeStandings(league({ users }));
    expect(s.map((r) => r.projectedPayout)).toEqual([100, 50, 25, 15, 10, 0, 0, 0, 0, 0]);
  });
  it('rounds halves to even like the prototype', () => {
    expect(roundHalfEven(17.5)).toBe(18);
    expect(roundHalfEven(10.5)).toBe(10);
  });
});

describe('prototype fixture (weeks 1-9)', () => {
  const l = loadFixture();
  regradeLeague(l);
  const s = computeStandings(l);

  it('reproduces the prototype standings', () => {
    expect(s.map((r) => [r.userName, r.points, r.wins, r.losses, r.lockWins, r.lockLosses, r.projectedPayout])).toEqual([
      ['Mike Peterson', 11, 27, 19, 8, 5, 70],
      ['Sarah Jenkins', 10, 27, 18, 5, 4, 35],
      ['Alex Khalil', -1, 22, 24, 5, 4, 18],
      ['Chloe Rivera', -2, 23, 24, 4, 5, 10],
      ['Dave Miller', -3, 23, 24, 6, 8, 7],
      ['Marcus Vance', -9, 19, 27, 4, 5, 0],
    ]);
    expect(potTotal(l)).toBe(140);
  });

  it('fixes the prototype earnings sign (a bounty is a gain)', () => {
    // Prototype showed Mike at -$10 for one 5-0 bounty and one 0-5 penalty.
    expect(s.find((r) => r.userName === 'Mike Peterson')?.earnings).toBe(0);
    expect(s.find((r) => r.userName === 'Dave Miller')?.earnings).toBe(5);
  });

  it('auto-bonus reconciliation is stable on the fixture', () => {
    const migrated = l.ledger.map((e) => {
      const m = /^ledg_auto_(60|06)_(.+)_w(\d+)$/.exec(e.id);
      return m ? { ...e, id: `auto_${m[1] === '60' ? '50' : '05'}_${l.seasonYear}_${m[2]}_w${m[3]}` } : e;
    });
    const { add, remove } = diffWeeklyBonuses(migrated, expectedWeeklyBonuses(l, 'd'));
    expect({ add: add.length, remove: remove.length }).toEqual({ add: 0, remove: 0 });
  });
});

describe('ESPN scoreboard parsing', () => {
  it('reads status, scores and the home spread', () => {
    const [g] = parseScoreboard({
      events: [{
        id: '401', date: '2027-09-12T17:00Z',
        competitions: [{
          status: { type: { state: 'post', shortDetail: 'Final' } },
          competitors: [
            { homeAway: 'home', score: '27', team: { abbreviation: 'KC', displayName: 'Kansas City Chiefs' } },
            { homeAway: 'away', score: '20', team: { abbreviation: 'BAL', displayName: 'Baltimore Ravens' } },
          ],
          odds: [{ details: 'KC -3.5', spread: -3.5, overUnder: 47.5 }],
        }],
      }],
    });
    expect(g).toMatchObject({ espnId: '401', status: 'final', homeScore: 27, awayScore: 20, homeSpread: -3.5, overUnder: 47.5 });
  });
});
