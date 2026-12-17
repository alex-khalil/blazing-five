#!/usr/bin/env node
// Convert the prototype's single JSON file into SQL inserts for D1.
//   node scripts/fixture-to-sql.mjs data/blazing5-league.json > seed.sql
//   npx wrangler d1 execute blazing5 --local --file seed.sql
// For a dev database only: the users in the fixture are placeholders.
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'data/blazing5-league.json';
const s = JSON.parse(readFileSync(file, 'utf8'));
const year = s.seasonYear;

const lit = (v) =>
  v === null || v === undefined ? 'NULL'
  : typeof v === 'boolean' ? (v ? '1' : '0')
  : typeof v === 'number' ? String(v)
  : `'${String(v).replace(/'/g, "''")}'`;
const insert = (table, row) =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(lit).join(', ')});`;

const out = ['PRAGMA defer_foreign_keys = ON;'];
const LEDGER_TYPES = { BUY_IN: 'BUY_IN', PERFECT_6_0_BONUS: 'PERFECT_BONUS', AWFUL_0_6_PENALTY: 'WINLESS_PENALTY' };

// The prototype hard-codes a $25 buy-in; keep it for this season so the fixture
// reproduces its numbers. New seasons default to $20 (seasons.buy_in).
out.push(insert('seasons', { year, buy_in: 25, current_week: Math.min(18, s.currentWeek ?? 1), is_started: !!s.isSeasonStarted, ou_locked: !!s.seasonOULocked }));
out.push(insert('settings', { key: 'active_season', value: String(year) }));

for (const past of s.pastSeasons ?? []) {
  out.push(insert('seasons', { year: past.seasonYear, buy_in: 25, status: 'archived', archive_json: JSON.stringify(past), archived_at: past.archivedAt }));
}

for (const u of s.users) {
  out.push(insert('players', { id: u.id, email: u.email.toLowerCase(), name: u.name, role: u.role, avatar: u.avatar ?? null, created_at: u.createdAt }));
  out.push(insert('season_players', { season: year, player_id: u.id, blazing_week: u.blazingWeekUsed ?? null, buy_in_paid: u.buyInPaid !== false }));
}

for (const [w, c] of Object.entries(s.weeklyConfigs ?? {})) {
  out.push(insert('weeks', {
    season: year, week: Number(w), unlock_at: c.unlockTime ?? null, force_unlocked: !!c.forceUnlocked,
    featured_picker_id: c.featuredPickerId ?? null, featured_game_id: c.featuredGameId ?? null, finalized: !!c.isFinalized,
  }));
}

const gameIds = new Set();
for (const g of s.games) {
  gameIds.add(g.id);
  out.push(insert('games', {
    id: g.id, season: g.season ?? year, week: g.week,
    home_name: g.homeTeam.name, home_abbr: g.homeTeam.abbreviation, home_logo: g.homeTeam.logo ?? null, home_record: g.homeTeam.record ?? null,
    away_name: g.awayTeam.name, away_abbr: g.awayTeam.abbreviation, away_logo: g.awayTeam.logo ?? null, away_record: g.awayTeam.record ?? null,
    home_spread: g.homeSpread ?? null, over_under: g.overUnder ?? null, kickoff_at: new Date(g.kickoffTime).toISOString(),
    status: g.status, home_score: g.homeScore ?? null, away_score: g.awayScore ?? null, clock_detail: g.liveClockDetail ?? null,
    espn_id: g.espnId ?? null, manual_override: !!g.isManualOverride, last_sync_at: g.lastLiveSync ?? null,
  }));
}

let skipped = 0;
for (const p of s.picks) {
  if (!gameIds.has(p.gameId)) { skipped++; continue; }
  out.push(insert('picks', {
    id: p.id, season: year, week: p.week, player_id: p.userId, game_id: p.gameId, side: p.pickedTeam,
    team_name: p.pickedTeamName, locked_spread: p.lockedSpread, is_lock: !!p.isLock, is_blazing: !!p.isBlazingWeek,
    result: p.result ?? 'pending', points: p.pointsAwarded ?? 0, submitted_at: new Date(p.submittedAt).toISOString(),
  }));
}

for (const t of s.seasonTeams ?? []) {
  out.push(insert('season_teams', {
    season: year, team_id: t.teamId, name: t.teamName, abbrev: t.abbrev, logo: t.logo ?? null, conference: t.conference ?? null,
    division: t.division ?? null, win_line: t.winTotalLine, wins: t.currentWins ?? 0, losses: t.currentLosses ?? 0, ties: t.currentTies ?? 0,
  }));
}

for (const p of s.seasonPicks ?? []) {
  out.push(insert('season_ou_picks', {
    id: p.id, season: year, player_id: p.userId, team_id: p.teamId, selection: p.selection, line: p.line,
    is_lock: !!p.isLock, result: p.result ?? 'pending', points: p.pointsAwarded ?? 0, submitted_at: p.submittedAt,
  }));
}

for (const l of s.ledger ?? []) {
  const type = LEDGER_TYPES[l.type];
  if (!type) { skipped++; continue; }
  // Prototype stored bonuses as negative amounts; D1 stores positive and lets the type carry direction.
  // Auto entries are renamed to the Worker's id scheme so re-grading recognizes them.
  const m = /^ledg_auto_(60|06)_(.+)_w(\d+)$/.exec(l.id);
  const id = m ? `auto_${m[1] === '60' ? '50' : '05'}_${year}_${m[2]}_w${m[3]}` : l.id;
  out.push(insert('ledger', {
    id, season: year, player_id: l.userId, week: l.week ?? null, type, amount: Math.abs(l.amount),
    description: l.description ?? null, created_at: new Date(l.date).toISOString(),
  }));
}

console.log(out.join('\n'));
if (skipped) console.error(`fixture-to-sql: skipped ${skipped} rows with unknown games or ledger types`);
