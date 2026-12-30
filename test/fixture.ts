// Loads the prototype's JSON into the Worker's League shape, the same mapping
// scripts/fixture-to-sql.mjs applies on the way into D1.
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import type { League } from '../src/rules/types';

export function loadFixture(): League {
  const s = JSON.parse(readFileSync(new URL('../data/blazing5-league.json', import.meta.url), 'utf8'));
  const featured = new Set(Object.values<any>(s.weeklyConfigs).map((c) => c.featuredGameId));
  const weeklyConfigs: League['weeklyConfigs'] = {};
  for (let w = 1; w <= 18; w++) {
    const c = s.weeklyConfigs[w] ?? {};
    weeklyConfigs[w] = {
      week: w, unlockTime: c.unlockTime ?? null, forceUnlocked: !!c.forceUnlocked,
      featuredPickerId: c.featuredPickerId ?? null, isFinalized: !!c.isFinalized,
      groups: c.featuredGameId ? [{ key: 'featured', name: 'Featured game', minPicks: 1 }] : [],
    };
  }
  return {
    seasonYear: s.seasonYear,
    buyIn: null, // money amounts are commissioner settings, not fixture data
    bonusAmount: null,
    currentWeek: s.currentWeek,
    isSeasonStarted: s.isSeasonStarted,
    seasonOULocked: s.seasonOULocked,
    users: s.users.map((u: any) => ({ id: u.id, name: u.name, email: u.email, role: u.role, avatar: u.avatar, blazingWeekUsed: u.blazingWeekUsed, buyInPaid: u.buyInPaid })),
    weeklyConfigs,
    games: s.games.map((g: any) => ({
      ...g, liveClockDetail: g.liveClockDetail ?? '', espnId: g.espnId ?? null,
      isManualOverride: !!g.isManualOverride, pickGroup: featured.has(g.id) ? 'featured' : null, source: 'espn',
    })),
    picks: s.picks.map((p: any) => ({ ...p, markedLock: !!p.isLock && !p.isBlazingWeek })),
    seasonTeams: s.seasonTeams.map((t: any) => ({ ...t })),
    seasonPicks: s.seasonPicks.map((p: any) => ({ ...p })),
    ledger: [],
  };
}
