// D1 access. A season is small (≈300 games, ≤1,800 picks for 20 players), so each
// request loads it in one batch of 8 queries and the rules run in memory.
// Writes are targeted statements, never "rewrite the whole state".
import type { Game, League, LedgerEntry, Pick, Player, SeasonPick, SeasonTeam, WeekConfig } from './rules/types';

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const b = (v: unknown) => v === 1 || v === true;
const i = (v: boolean) => (v ? 1 : 0);

export async function activeSeason(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = 'active_season'`).first<{ value: string }>();
  if (!row) throw new Error('No active season. Run the migrations and seed a season first.');
  return Number(row.value);
}

export async function loadLeague(db: D1Database, season: number): Promise<League> {
  const q = (sql: string) => db.prepare(sql).bind(season);
  const [seasonRes, playersRes, weeksRes, gamesRes, picksRes, teamsRes, ouRes, ledgerRes] = await db.batch<Row>([
    q(`SELECT * FROM seasons WHERE year = ?1`),
    q(`SELECT p.*, sp.blazing_week, sp.buy_in_paid FROM season_players sp
       JOIN players p ON p.id = sp.player_id WHERE sp.season = ?1 AND p.active = 1 ORDER BY p.created_at, p.id`),
    q(`SELECT * FROM weeks WHERE season = ?1`),
    q(`SELECT * FROM games WHERE season = ?1 ORDER BY week, kickoff_at, id`),
    q(`SELECT * FROM picks WHERE season = ?1 ORDER BY week, player_id, submitted_at`),
    q(`SELECT * FROM season_teams WHERE season = ?1 ORDER BY name`),
    q(`SELECT * FROM season_ou_picks WHERE season = ?1`),
    q(`SELECT * FROM ledger WHERE season = ?1 ORDER BY created_at, id`),
  ]);
  const s = seasonRes.results[0];
  if (!s) throw new Error(`Season ${season} not found.`);

  const weeklyConfigs: Record<number, WeekConfig> = {};
  for (let w = 1; w <= 18; w++) {
    weeklyConfigs[w] = { week: w, unlockTime: null, forceUnlocked: false, featuredPickerId: null, featuredGameId: null, isFinalized: false };
  }
  for (const r of weeksRes.results) {
    weeklyConfigs[r.week] = {
      week: r.week,
      unlockTime: r.unlock_at,
      forceUnlocked: b(r.force_unlocked),
      featuredPickerId: r.featured_picker_id,
      featuredGameId: r.featured_game_id,
      isFinalized: b(r.finalized),
    };
  }
  const featured = new Set(Object.values(weeklyConfigs).map((c) => c.featuredGameId));

  return {
    seasonYear: s.year,
    buyIn: s.buy_in,
    currentWeek: s.current_week,
    isSeasonStarted: b(s.is_started),
    seasonOULocked: b(s.ou_locked),
    users: playersRes.results.map(rowToPlayer),
    weeklyConfigs,
    games: gamesRes.results.map((r) => ({ ...rowToGame(r), isFeatured: featured.has(r.id) })),
    picks: picksRes.results.map(rowToPick),
    seasonTeams: teamsRes.results.map(rowToTeam),
    seasonPicks: ouRes.results.map(rowToSeasonPick),
    ledger: ledgerRes.results.map(rowToLedger),
  };
}

export async function findPlayerByEmail(db: D1Database, email: string) {
  return db.prepare(`SELECT * FROM players WHERE email = ?1 AND active = 1`).bind(email).first<Row>();
}

export const rowToPlayer = (r: Row): Player => ({
  id: r.id,
  name: r.name,
  email: r.email,
  role: r.role,
  avatar: r.avatar ?? '',
  blazingWeekUsed: r.blazing_week ?? null,
  buyInPaid: b(r.buy_in_paid),
});

const rowToGame = (r: Row): Game => ({
  id: r.id,
  season: r.season,
  week: r.week,
  homeTeam: { name: r.home_name, abbreviation: r.home_abbr, logo: r.home_logo ?? '', record: r.home_record ?? '' },
  awayTeam: { name: r.away_name, abbreviation: r.away_abbr, logo: r.away_logo ?? '', record: r.away_record ?? '' },
  homeSpread: r.home_spread,
  awaySpread: r.home_spread == null ? null : -r.home_spread,
  overUnder: r.over_under,
  kickoffTime: r.kickoff_at,
  status: r.status,
  homeScore: r.home_score,
  awayScore: r.away_score,
  liveClockDetail: r.clock_detail ?? '',
  espnId: r.espn_id,
  isManualOverride: b(r.manual_override),
  isFeatured: false,
});

const rowToPick = (r: Row): Pick => ({
  id: r.id,
  userId: r.player_id,
  week: r.week,
  gameId: r.game_id,
  pickedTeam: r.side,
  pickedTeamName: r.team_name,
  lockedSpread: r.locked_spread,
  isLock: b(r.is_lock),
  isBlazingWeek: b(r.is_blazing),
  result: r.result,
  pointsAwarded: r.points,
  submittedAt: r.submitted_at,
});

const rowToTeam = (r: Row): SeasonTeam => ({
  teamId: r.team_id,
  teamName: r.name,
  abbrev: r.abbrev,
  logo: r.logo ?? '',
  conference: r.conference ?? '',
  division: r.division ?? '',
  winTotalLine: r.win_line,
  currentWins: r.wins,
  currentLosses: r.losses,
  currentTies: r.ties,
});

const rowToSeasonPick = (r: Row): SeasonPick => ({
  id: r.id,
  userId: r.player_id,
  teamId: r.team_id,
  selection: r.selection,
  line: r.line,
  isLock: b(r.is_lock),
  result: r.result,
  pointsAwarded: r.points,
  submittedAt: r.submitted_at,
});

const rowToLedger = (r: Row): LedgerEntry => ({
  id: r.id,
  userId: r.player_id,
  week: r.week,
  type: r.type,
  amount: r.amount,
  description: r.description ?? '',
  date: String(r.created_at).slice(0, 10),
});

// ---- write statements -------------------------------------------------------

export function upsertGameStmt(db: D1Database, g: Game) {
  return db
    .prepare(
      `INSERT INTO games (id, season, week, home_name, home_abbr, home_logo, home_record, away_name, away_abbr, away_logo, away_record,
         home_spread, over_under, kickoff_at, status, home_score, away_score, clock_detail, espn_id, manual_override, last_sync_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT (id) DO UPDATE SET
         home_record = excluded.home_record, away_record = excluded.away_record,
         home_spread = excluded.home_spread, over_under = excluded.over_under, kickoff_at = excluded.kickoff_at,
         status = excluded.status, home_score = excluded.home_score, away_score = excluded.away_score,
         clock_detail = excluded.clock_detail, espn_id = excluded.espn_id, manual_override = excluded.manual_override,
         last_sync_at = excluded.last_sync_at`,
    )
    .bind(
      g.id, g.season, g.week,
      g.homeTeam.name, g.homeTeam.abbreviation, g.homeTeam.logo, g.homeTeam.record,
      g.awayTeam.name, g.awayTeam.abbreviation, g.awayTeam.logo, g.awayTeam.record,
      g.homeSpread, g.overUnder, g.kickoffTime, g.status, g.homeScore, g.awayScore,
      g.liveClockDetail, g.espnId, i(g.isManualOverride),
    );
}

export function insertPickStmt(db: D1Database, season: number, p: Pick) {
  return db
    .prepare(
      `INSERT INTO picks (id, season, week, player_id, game_id, side, team_name, locked_spread, is_lock, is_blazing, result, points, submitted_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`,
    )
    .bind(p.id, season, p.week, p.userId, p.gameId, p.pickedTeam, p.pickedTeamName, p.lockedSpread,
      i(p.isLock), i(p.isBlazingWeek), p.result, p.pointsAwarded, p.submittedAt);
}

export function gradePickStmt(db: D1Database, p: Pick) {
  return db.prepare(`UPDATE picks SET result = ?2, points = ?3 WHERE id = ?1`).bind(p.id, p.result, p.pointsAwarded);
}

export function gradeSeasonPickStmt(db: D1Database, p: SeasonPick) {
  return db.prepare(`UPDATE season_ou_picks SET result = ?2, points = ?3 WHERE id = ?1`).bind(p.id, p.result, p.pointsAwarded);
}

export function insertLedgerStmt(db: D1Database, season: number, l: LedgerEntry) {
  return db
    .prepare(`INSERT OR IGNORE INTO ledger (id, season, player_id, week, type, amount, description) VALUES (?1,?2,?3,?4,?5,?6,?7)`)
    .bind(l.id, season, l.userId, l.week, l.type, l.amount, l.description);
}

export function upsertWeekStmt(db: D1Database, season: number, week: number, set: Partial<Record<'force_unlocked' | 'featured_picker_id' | 'featured_game_id' | 'finalized' | 'unlock_at', unknown>>) {
  const cols = Object.keys(set);
  const vals = Object.values(set);
  const placeholders = cols.map((_, n) => `?${n + 3}`);
  return db
    .prepare(
      `INSERT INTO weeks (season, week${cols.map((c) => `, ${c}`).join('')}) VALUES (?1, ?2${placeholders.map((p) => `, ${p}`).join('')})
       ON CONFLICT (season, week) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}`,
    )
    .bind(season, week, ...vals);
}
