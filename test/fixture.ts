// Loads the prototype's JSON into the Worker's League shape, the same mapping
// scripts/fixture-to-sql.mjs applies on the way into D1.
import { readFileSync } from 'node:fs';
import type { League, LedgerType } from '../src/rules/types';

const TYPES: Record<string, LedgerType> = { BUY_IN: 'BUY_IN', PERFECT_6_0_BONUS: 'PERFECT_BONUS', AWFUL_0_6_PENALTY: 'WINLESS_PENALTY' };

export function loadFixture(): League {
  const s = JSON.parse(readFileSync(new URL('../data/blazing5-league.json', import.meta.url), 'utf8'));
  const featured = new Set(Object.values<any>(s.weeklyConfigs).map((c) => c.featuredGameId));
  const weeklyConfigs: League['weeklyConfigs'] = {};
  for (let w = 1; w <= 18; w++) {
    const c = s.weeklyConfigs[w] ?? {};
    weeklyConfigs[w] = {
      week: w, unlockTime: c.unlockTime ?? null, forceUnlocked: !!c.forceUnlocked,
      featuredPickerId: c.featuredPickerId ?? null, featuredGameId: c.featuredGameId ?? null, isFinalized: !!c.isFinalized,
    };
  }
  return {
    seasonYear: s.seasonYear,
    buyIn: 25,
    currentWeek: s.currentWeek,
    isSeasonStarted: s.isSeasonStarted,
    seasonOULocked: s.seasonOULocked,
    users: s.users.map((u: any) => ({ id: u.id, name: u.name, email: u.email, role: u.role, avatar: u.avatar, blazingWeekUsed: u.blazingWeekUsed, buyInPaid: u.buyInPaid })),
    weeklyConfigs,
    games: s.games.map((g: any) => ({
      ...g, liveClockDetail: g.liveClockDetail ?? '', espnId: g.espnId ?? null,
      isManualOverride: !!g.isManualOverride, isFeatured: featured.has(g.id),
    })),
    picks: s.picks.map((p: any) => ({ ...p })),
    seasonTeams: s.seasonTeams.map((t: any) => ({ ...t })),
    seasonPicks: s.seasonPicks.map((p: any) => ({ ...p })),
    ledger: s.ledger.map((l: any) => ({ ...l, type: TYPES[l.type], amount: Math.abs(l.amount), week: l.week ?? null })),
  };
}
