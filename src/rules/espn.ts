// ESPN scoreboard parsing and merge. Pure: the cron handler does the one fetch.
import type { Game, GameStatus } from './types';

// ESPN's payload is loosely typed; read it defensively.
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const ESPN_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

/** Scoreboard query for a regular-season week (1-18). */
export function scoreboardUrl(season: number, week: number): string {
  return `${ESPN_SCOREBOARD}?seasontype=2&week=${week}&dates=${season}`;
}

export const ESPN_CFB_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard';

/** College scoreboard for one day (ESPN's days are US Eastern), for hand-entered college games. */
export function cfbScoreboardUrl(kickoff: string): string {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(kickoff));
  return `${ESPN_CFB_SCOREBOARD}?dates=${day.replace(/-/g, '')}&groups=80&limit=300`;
}

/** Scores and status only: a hand-entered game keeps the commissioner's line. */
export function mergeScoreOnly(game: Game, e: EspnGame): Game {
  const flip = e.homeAbbr !== game.homeTeam.abbreviation && e.awayAbbr === game.homeTeam.abbreviation;
  if (game.isScoreOverride) return { ...game, kickoffTime: e.kickoffTime ?? game.kickoffTime };
  return {
    ...game,
    status: e.status,
    homeScore: flip ? e.awayScore : e.homeScore,
    awayScore: flip ? e.homeScore : e.awayScore,
    liveClockDetail: e.clockDetail,
    kickoffTime: e.kickoffTime ?? game.kickoffTime,
  };
}

export interface TeamRecord {
  abbr: string;
  wins: number;
  losses: number;
  ties: number;
}

/** Regular-season records ("9-4" or "9-4-1") from a regular-season scoreboard, for O/U grading. */
export function parseTeamRecords(payload: Json): TeamRecord[] {
  const out = new Map<string, TeamRecord>();
  for (const ev of payload?.events ?? []) {
    for (const c of ev?.competitions?.[0]?.competitors ?? []) {
      const abbr = c.team?.abbreviation;
      const rec = (c.records ?? []).find((r: Json) => r.type === 'total' || r.name === 'overall') ?? c.records?.[0];
      const m = /^(\d+)-(\d+)(?:-(\d+))?$/.exec(rec?.summary ?? '');
      if (abbr && m) out.set(abbr, { abbr, wins: +m[1], losses: +m[2], ties: +(m[3] ?? 0) });
    }
  }
  return [...out.values()];
}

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

/**
 * Match by ESPN id anywhere in the season first: a postponed game that ESPN lists
 * under a later week keeps its row (and its week and picks) instead of becoming a
 * duplicate. Then by both team abbreviations within the week. Manual games are
 * never matched.
 */
export function findMatch(games: Game[], week: number, e: EspnGame): Game | undefined {
  const espn = games.filter((g) => g.source === 'espn');
  return (
    espn.find((g) => g.espnId != null && g.espnId === e.espnId) ??
    espn.find((g) => g.week === week && g.homeTeam.abbreviation === e.homeAbbr && g.awayTeam.abbreviation === e.awayAbbr)
  );
}

/** A game's line stops following ESPN this long before kickoff. */
export const LINE_FREEZE_MS = 2 * 60 * 60 * 1000;

export function isLineFrozen(game: Pick<Game, 'kickoffTime'>, now: Date): boolean {
  const kickoff = Date.parse(game.kickoffTime);
  return Number.isFinite(kickoff) && now.getTime() >= kickoff - LINE_FREEZE_MS;
}

/**
 * Apply ESPN data to a stored game. Lines follow ESPN live until 2 hours
 * before kickoff, then freeze. Picks keep the spread they were made at
 * (lockedSpread), so a moving line never changes a pick already made. A
 * commissioner override pins the spread and over/under; a score override pins
 * the status and scores.
 */
export function mergeEspn(game: Game, e: EspnGame, now: Date = new Date()): Game {
  const next: Game = {
    ...game,
    espnId: e.espnId,
    kickoffTime: e.kickoffTime ?? game.kickoffTime,
  };
  if (!game.isScoreOverride) {
    next.status = e.status;
    next.homeScore = e.homeScore;
    next.awayScore = e.awayScore;
    next.liveClockDetail = e.clockDetail;
  }
  if (!game.isManualOverride && !isLineFrozen(game, now)) {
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
    isScoreOverride: false,
    pickGroup: null,
    source: 'espn',
  };
}
