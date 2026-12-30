// Standings, tiebreakers, pot, payouts and Skoldier of the Year (sheet "Pay" and
// "Tiebreakers" rules).
import { scoredPicks } from './grading';
import type { League, LedgerEntry } from './types';

export const PAYOUT_SHARES = [0.5, 0.25, 0.125, 0.075, 0.05] as const;

export interface Standing {
  rank: number;
  /** True while this player shares the rank (payout split). */
  tied: boolean;
  userId: string;
  userName: string;
  avatar: string;
  /** Record as the sheet keeps it: a Lock counts as 2 wins or 2 losses. */
  wins: number;
  losses: number;
  pushes: number;
  /** Plus/minus: wins minus losses in Lock-weighted units. Standings sort on this. */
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
 * The pot payouts come out of: every enrolled player's buy-in, plus penalties,
 * minus bounties ("of remaining pot"). Buy-ins count as owed whether or not
 * they're marked paid; "collected" is reported separately.
 */
export function potTotal(league: League): number {
  const buyIns = league.users.length * (league.buyIn ?? 0);
  const delta = league.ledger.filter((l) => l.type !== 'BUY_IN').reduce((s, l) => s + potEffect(l), 0);
  return Math.max(0, buyIns + delta);
}

const units = (xs: { pointsAwarded: number }[]) => ({
  wins: xs.reduce((s, p) => s + Math.max(0, p.pointsAwarded), 0),
  losses: xs.reduce((s, p) => s + Math.max(0, -p.pointsAwarded), 0),
});

export function computeStandings(league: League, now: Date = new Date()): Standing[] {
  const scored = scoredPicks(league, now);
  const rows: Standing[] = league.users.map((u) => {
    const picks = scored.filter((p) => p.userId === u.id);
    const sps = league.seasonPicks.filter((p) => p.userId === u.id);
    const all: { pointsAwarded: number; result: string; isLock: boolean }[] = [...picks, ...sps];
    const locks = all.filter((p) => p.isLock);
    const { wins, losses } = units(all);
    const points = wins - losses;
    return {
      rank: 0,
      tied: false,
      userId: u.id,
      userName: u.name,
      avatar: u.avatar,
      wins,
      losses,
      pushes: picks.filter((p) => p.result === 'push').length,
      points,
      totalPoints: points,
      lockWins: locks.filter((p) => p.result === 'win').length,
      lockLosses: locks.filter((p) => p.result === 'loss').length,
      seasonOUWins: units(sps).wins,
      seasonOULosses: units(sps).losses,
      blazingWeekUsed: u.blazingWeekUsed,
      earnings: league.ledger.filter((l) => l.userId === u.id).reduce((s, l) => s + playerEffect(l), 0),
      projectedPayout: 0,
    };
  });

  // Final record (plus/minus), then Lock record (weekly and season Locks).
  const base = (a: Standing, b: Standing) => b.points - a.points || b.lockWins - a.lockWins || a.lockLosses - b.lockLosses;
  rows.sort((a, b) => base(a, b) || a.userName.localeCompare(b.userName));

  // Anyone still level splits: tied players share the rank (1, 1, 3) and the
  // payouts for the places they cover.
  const ordered: Standing[][] = [];
  for (let i = 0; i < rows.length; ) {
    let j = i + 1;
    while (j < rows.length && base(rows[i], rows[j]) === 0) j++;
    ordered.push(rows.slice(i, j));
    i = j;
  }

  const pot = potTotal(league);
  const out: Standing[] = [];
  for (const group of ordered) {
    const start = out.length;
    let shareSum = 0;
    for (let k = 0; k < group.length; k++) shareSum += PAYOUT_SHARES[start + k] ?? 0;
    for (const s of group) {
      s.rank = start + 1;
      s.tied = group.length > 1;
      s.projectedPayout = roundHalfEven((pot * shareSum) / group.length);
      out.push(s);
    }
  }
  return out;
}

/** Round to the nearest dollar, halves to even (no systematic upward drift). */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (Math.abs(diff - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

export const SKOLDIER_TEAM = 'Minnesota Vikings';

/**
 * Skoldier of the Year: who backs the Vikings in Season O/U. Not a separate
 * game: it reads the Season O/U picks on the Vikings win total (over or under,
 * win or lose), with a Lock counting 2. Most wins the title; ties share it.
 */
export function skoldierOfTheYear(league: League) {
  const vikings = new Set(league.seasonTeams.filter((t) => t.teamName === SKOLDIER_TEAM).map((t) => t.teamId));
  const table = league.users
    .map((u) => {
      const mine = league.seasonPicks.filter((p) => p.userId === u.id && vikings.has(p.teamId));
      return {
        userId: u.id,
        userName: u.name,
        count: mine.reduce((s, p) => s + (p.isLock ? 2 : 1), 0),
        locks: mine.filter((p) => p.isLock).length,
        selection: mine[0]?.selection ?? null,
      };
    })
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count || a.userName.localeCompare(b.userName));
  const top = table[0]?.count;
  return { team: SKOLDIER_TEAM, leaders: table.filter((r) => r.count === top), table };
}

export function commissionerFinances(league: League, now: Date = new Date()) {
  const buyIn = league.buyIn ?? 0;
  const standings = computeStandings(league, now);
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
        buyIn,
        buyInPaid: u.buyInPaid,
        bounties,
        penalties,
        projectedPayout,
        rank: s?.rank ?? idx + 1,
        tied: s?.tied ?? false,
        points: s?.points ?? 0,
        record: `${s?.wins ?? 0}-${s?.losses ?? 0}`,
        runningValue: buyIn + bounties - penalties + projectedPayout,
        netProfitLoss: projectedPayout + bounties - penalties - buyIn,
      };
    })
    .sort((a, b) => a.rank - b.rank);

  return {
    success: true,
    buyInPerPlayer: league.buyIn,
    bonusAmount: league.bonusAmount,
    totalPlayers: league.users.length,
    totalBuyInsCollected: league.users.filter((u) => u.buyInPaid).length * buyIn,
    totalInitialPot: league.users.length * buyIn,
    currentNetPot: potTotal(league),
    players,
  };
}
