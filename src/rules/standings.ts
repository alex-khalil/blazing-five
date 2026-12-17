// Rules 9-11: standings, tiebreakers, pot and payouts.
import type { League, LedgerEntry } from './types';

export const PAYOUT_SHARES = [0.5, 0.25, 0.125, 0.075, 0.05] as const;

export interface Standing {
  rank: number;
  userId: string;
  userName: string;
  avatar: string;
  wins: number;
  losses: number;
  pushes: number;
  points: number;
  totalPoints: number;
  lockWins: number;
  lockLosses: number;
  seasonOUWins: number;
  seasonOULosses: number;
  blazingWeekUsed: number | null;
  /** Bounties won minus penalties paid, in dollars. */
  earnings: number;
  projectedPayout: number;
}

/** Signed effect of a ledger entry on the pot, in dollars. */
export function potEffect(l: LedgerEntry): number {
  switch (l.type) {
    case 'BUY_IN':
    case 'WINLESS_PENALTY':
      return l.amount;
    case 'PERFECT_BONUS':
      return -l.amount;
  }
}

/** Signed effect on the player's own cash (excluding the buy-in itself). */
function playerEffect(l: LedgerEntry): number {
  if (l.type === 'PERFECT_BONUS') return l.amount;
  if (l.type === 'WINLESS_PENALTY') return -l.amount;
  return 0;
}

/**
 * The pot as payouts see it: every enrolled player's buy-in, plus penalties,
 * minus bounties. The prototype counts buy-ins as owed whether or not they're
 * marked paid, and so does this; "collected" is reported separately.
 */
export function potTotal(league: League): number {
  const buyIns = league.users.length * league.buyIn;
  const delta = league.ledger.filter((l) => l.type !== 'BUY_IN').reduce((s, l) => s + potEffect(l), 0);
  return Math.max(0, buyIns + delta);
}

export function computeStandings(league: League): Standing[] {
  const rows: Standing[] = league.users.map((u) => {
    const picks = league.picks.filter((p) => p.userId === u.id);
    const sps = league.seasonPicks.filter((p) => p.userId === u.id);
    const count = <T extends { result: string }>(xs: T[], r: string) => xs.filter((x) => x.result === r).length;
    const weeklyWins = count(picks, 'win');
    const weeklyLosses = count(picks, 'loss');
    const ouWins = count(sps, 'win');
    const ouLosses = count(sps, 'loss');
    const locks = [...picks, ...sps].filter((p) => p.isLock);
    const points = [...picks, ...sps].reduce((s, p) => s + p.pointsAwarded, 0);
    return {
      rank: 0,
      userId: u.id,
      userName: u.name,
      avatar: u.avatar,
      wins: weeklyWins + ouWins,
      losses: weeklyLosses + ouLosses,
      pushes: count(picks, 'push'),
      points,
      totalPoints: points,
      lockWins: count(locks, 'win'),
      lockLosses: count(locks, 'loss'),
      seasonOUWins: ouWins,
      seasonOULosses: ouLosses,
      blazingWeekUsed: u.blazingWeekUsed,
      earnings: league.ledger.filter((l) => l.userId === u.id).reduce((s, l) => s + playerEffect(l), 0),
      projectedPayout: 0,
    };
  });

  // Points, then most Lock wins, then fewest Lock losses. Stable sort keeps
  // roster order for exact ties, matching the prototype.
  rows.sort((a, b) => b.points - a.points || b.lockWins - a.lockWins || a.lockLosses - b.lockLosses);

  const pot = potTotal(league);
  rows.forEach((r, i) => {
    r.rank = i + 1;
    r.projectedPayout = i < PAYOUT_SHARES.length ? roundHalfEven(pot * PAYOUT_SHARES[i]) : 0;
  });
  return rows;
}

/** Python's round() is banker's rounding; keep payouts identical to the prototype. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (Math.abs(diff - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

export function commissionerFinances(league: League) {
  const standings = computeStandings(league);
  const byUser = new Map(standings.map((s) => [s.userId, s]));
  const players = league.users
    .map((u, idx) => {
      const s = byUser.get(u.id);
      const mine = league.ledger.filter((l) => l.userId === u.id);
      const bounties = mine.filter((l) => l.type === 'PERFECT_BONUS').reduce((t, l) => t + l.amount, 0);
      const penalties = mine.filter((l) => l.type === 'WINLESS_PENALTY').reduce((t, l) => t + l.amount, 0);
      const projectedPayout = s?.projectedPayout ?? 0;
      return {
        userId: u.id,
        name: u.name,
        avatar: u.avatar,
        buyIn: league.buyIn,
        buyInPaid: u.buyInPaid,
        bounties,
        penalties,
        projectedPayout,
        rank: s?.rank ?? idx + 1,
        points: s?.points ?? 0,
        record: `${s?.wins ?? 0}-${s?.losses ?? 0}`,
        runningValue: league.buyIn + bounties - penalties + projectedPayout,
        netProfitLoss: projectedPayout + bounties - penalties - league.buyIn,
      };
    })
    .sort((a, b) => a.rank - b.rank);

  return {
    success: true,
    buyInPerPlayer: league.buyIn,
    totalPlayers: league.users.length,
    totalBuyInsCollected: league.users.filter((u) => u.buyInPaid).length * league.buyIn,
    totalInitialPot: league.users.length * league.buyIn,
    currentNetPot: potTotal(league),
    players,
  };
}
