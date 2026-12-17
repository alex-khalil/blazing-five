// ESPN scoreboard parsing and merge. Pure: the cron handler does the one fetch.
import type { Game, GameStatus } from './types';

export const ESPN_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

export interface EspnGame {
  espnId: string;
  homeAbbr: string;
  awayAbbr: string;
  homeName: string;
  awayName: string;
  homeLogo: string;
  awayLogo: string;
  homeRecord: string;
  awayRecord: string;
  status: GameStatus;
  homeScore: number | null;
  awayScore: number | null;
  kickoffTime: string | null;
  clockDetail: string;
  homeSpread: number | null;
  overUnder: number | null;
}

// ESPN's payload is loosely typed; read it defensively.
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export function parseScoreboard(payload: Json): EspnGame[] {
  const events: Json[] = payload?.events ?? [];
  return events.flatMap((ev) => {
    const comp = ev?.competitions?.[0];
    if (!comp) return [];
    const home = comp.competitors?.find((c: Json) => c.homeAway === 'home') ?? {};
    const away = comp.competitors?.find((c: Json) => c.homeAway === 'away') ?? {};
    const state = comp.status?.type?.state;
    const status: GameStatus = state === 'post' ? 'final' : state === 'in' ? 'in_progress' : 'scheduled';
    const score = (c: Json) => (status !== 'scheduled' && c.score != null ? parseInt(c.score, 10) : null);
    const homeAbbr = home.team?.abbreviation ?? '';
    return [
      {
        espnId: String(ev.id),
        homeAbbr,
        awayAbbr: away.team?.abbreviation ?? '',
        homeName: home.team?.displayName ?? homeAbbr,
        awayName: away.team?.displayName ?? away.team?.abbreviation ?? '',
        homeLogo: home.team?.logo ?? '',
        awayLogo: away.team?.logo ?? '',
        homeRecord: home.records?.[0]?.summary ?? '',
        awayRecord: away.records?.[0]?.summary ?? '',
        status,
        homeScore: score(home),
        awayScore: score(away),
        kickoffTime: ev.date ?? null,
        clockDetail: comp.status?.type?.shortDetail ?? comp.status?.type?.detail ?? '',
        homeSpread: parseHomeSpread(comp.odds?.[0], homeAbbr),
        overUnder: typeof comp.odds?.[0]?.overUnder === 'number' ? comp.odds[0].overUnder : null,
      },
    ];
  });
}

function parseHomeSpread(odd: Json, homeAbbr: string): number | null {
  if (!odd) return null;
  const close = odd.pointSpread?.home?.close?.line;
  if (close != null && close !== '') {
    const n = parseFloat(close);
    return Number.isFinite(n) ? n : null;
  }
  const details = String(odd.details ?? '').trim();
  if (!details) return null;
  if (details === 'EVEN' || details === 'PK' || details === '0') return 0;
  if (odd.spread == null) return null;
  const s = Math.abs(parseFloat(odd.spread));
  if (!Number.isFinite(s)) return null;
  return details.startsWith(homeAbbr) ? -s : s; // "KC -3.5" means KC favored
}

/** Match by ESPN id first, then by both team abbreviations. */
export function findMatch(games: Game[], week: number, e: EspnGame): Game | undefined {
  const sameWeek = games.filter((g) => g.week === week);
  return (
    sameWeek.find((g) => g.espnId === e.espnId) ??
    sameWeek.find((g) => g.homeTeam.abbreviation === e.homeAbbr && g.awayTeam.abbreviation === e.awayAbbr)
  );
}

/**
 * Apply ESPN data to a stored game. Picks keep the spread they were made at
 * (lockedSpread), so following the live line is safe. A commissioner override
 * pins the spread and over/under.
 */
export function mergeEspn(game: Game, e: EspnGame): Game {
  const next: Game = {
    ...game,
    status: e.status,
    homeScore: e.homeScore,
    awayScore: e.awayScore,
    liveClockDetail: e.clockDetail,
    espnId: e.espnId,
    kickoffTime: e.kickoffTime ?? game.kickoffTime,
  };
  if (!game.isManualOverride) {
    if (e.homeSpread != null) {
      next.homeSpread = e.homeSpread;
      next.awaySpread = -e.homeSpread;
    }
    if (e.overUnder != null) next.overUnder = e.overUnder;
  }
  return next;
}

export function newGameFromEspn(season: number, week: number, e: EspnGame): Game {
  return {
    id: `gm_espn_w${week}_${e.espnId}`,
    season,
    week,
    homeTeam: { name: e.homeName, abbreviation: e.homeAbbr, logo: e.homeLogo, record: e.homeRecord },
    awayTeam: { name: e.awayName, abbreviation: e.awayAbbr, logo: e.awayLogo, record: e.awayRecord },
    homeSpread: e.homeSpread,
    awaySpread: e.homeSpread == null ? null : -e.homeSpread,
    overUnder: e.overUnder,
    kickoffTime: e.kickoffTime ?? new Date().toISOString(),
    status: e.status,
    homeScore: e.homeScore,
    awayScore: e.awayScore,
    liveClockDetail: e.clockDetail,
    espnId: e.espnId,
    isManualOverride: false,
    isFeatured: false,
  };
}
