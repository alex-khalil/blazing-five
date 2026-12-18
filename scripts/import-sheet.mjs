// Import a season from the league's Google Sheet snapshot (data/import/<season>/)
// into D1. The sheet supplies players, lines, must-pick groups, weekly picks,
// Blazing Weeks and Season O/U picks; ESPN scoreboards (fetched separately with
// scripts/fetch-espn.mjs) supply home/away, kickoff times, scores and records.
//
//   node scripts/import-sheet.mjs <snapshot dir> <espn dir> <out dir>
//
// Writes <out>/import.sql (load with `wrangler d1 execute ... --file`) and
// <out>/league.json, which test/import.test.ts grades with the app's own rules
// and checks against the sheet's Master tab. Prints anything it couldn't place.
//
// Fixes to the sheet go in <snapshot>/corrections.json (see below).
//
// Player emails are how people sign in. Put them in <snapshot>/players.local.json
// ({ "Khalil": "alex@example.com", ... }, gitignored) before importing; anyone
// missing gets a placeholder the commissioner replaces in the app.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanName, isNflGame, nflTeam } from './nfl-teams.mjs';

const [snapDir, espnDir, outDir] = process.argv.slice(2);
if (!snapDir || !espnDir || !outDir) {
  console.error('usage: node scripts/import-sheet.mjs <snapshot dir> <espn dir> <out dir>');
  process.exit(1);
}
const SEASON = 2026;
const COMMISSIONER = 'Khalil';
const read = (f) => JSON.parse(readFileSync(join(snapDir, f), 'utf8'));
const warnings = [];
const warn = (m) => warnings.push(m);

// ---- players ----------------------------------------------------------------
const master = read('master.json');
const names = master[0].slice(1).map((n) => n.trim());
const emails = existsSync(join(snapDir, 'players.local.json')) ? read('players.local.json') : {};
const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const players = names.map((name, n) => ({
  id: `p_${slug(name)}`,
  name,
  email: (emails[name] ?? `${slug(name)}@pending.invalid`).toLowerCase(),
  role: name === COMMISSIONER ? 'admin' : 'player',
  created_at: new Date(Date.UTC(SEASON, 7, 1, 0, 0, n)).toISOString(), // keeps the sheet's column order
}));
for (const p of players) if (p.email.endsWith('.invalid')) warn(`No email for ${p.name}: placeholder ${p.email}; set the real one in the app.`);
const row = (label) => master.find((r) => r[0]?.trim().toLowerCase().startsWith(label.toLowerCase())) ?? [];
const blazing = Object.fromEntries(names.map((n, i) => [n, Number((row('Blazing Week Used')[i + 1] ?? '').replace(/\D/g, '')) || null]));
const paid = Object.fromEntries(names.map((n, i) => [n, !!(row('Has Paid')[i + 1] ?? '').trim()]));
const playerId = Object.fromEntries(players.map((p) => [p.name, p.id]));

// ---- ESPN scoreboards -------------------------------------------------------
function espnWeek(week) {
  return espnFile(join(espnDir, `week-${String(week).padStart(2, '0')}.json`));
}
// College scoreboards (cfb-YYYYMMDD.json) for the sheet's non-NFL games.
const cfbEvents = existsSync(espnDir)
  ? readdirSync(espnDir).filter((f) => f.startsWith('cfb-')).flatMap((f) => espnFile(join(espnDir, f)))
  : [];
const nick = (n) => (n ?? '').trim().split(/\s+/).pop().toLowerCase();

function espnFile(f) {
  if (!existsSync(f)) return [];
  const payload = JSON.parse(readFileSync(f, 'utf8'));
  return (payload.events ?? []).map((ev) => {
    const comp = ev.competitions?.[0] ?? {};
    const side = (h) => comp.competitors?.find((c) => c.homeAway === h) ?? {};
    const home = side('home');
    const away = side('away');
    const state = comp.status?.type?.state;
    const status = state === 'post' ? 'final' : state === 'in' ? 'in_progress' : 'scheduled';
    const score = (c) => (status !== 'scheduled' && c.score != null ? parseInt(c.score, 10) : null);
    const rec = (c) => (c.records ?? []).find((r) => r.type === 'total' || r.name === 'overall')?.summary ?? c.records?.[0]?.summary ?? '';
    return {
      id: String(ev.id), date: ev.date, status, detail: comp.status?.type?.shortDetail ?? '',
      home: { abbr: home.team?.abbreviation, name: home.team?.displayName, logo: home.team?.logo ?? '', record: rec(home), score: score(home) },
      away: { abbr: away.team?.abbreviation, name: away.team?.displayName, logo: away.team?.logo ?? '', record: rec(away), score: score(away) },
    };
  });
}

// Sheet times are US Central ("noon kickoff" is 12:00 PM).
function centralToUtc(text) {
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?[,.]?\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text.trim());
  if (!m) return null;
  const [, mo, d, y, h, mi, ap] = m;
  const year = y ? +y : +mo >= 8 ? SEASON : SEASON + 1;
  const hour = (+h % 12) + (ap.toUpperCase() === 'PM' ? 12 : 0);
  // Try both Central offsets and keep the one that reads back as the same wall time.
  for (const off of [5, 6]) {
    const t = new Date(Date.UTC(year, +mo - 1, +d, hour + off, +mi));
    const back = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' }).format(t);
    if (+back === hour) return t.toISOString();
  }
  return null;
}

// ---- weeks: games, groups, picks ---------------------------------------------
const isLine = (v) => /^[+-]?\d+(\.\d+)?$/.test((v ?? '').trim());
const isDate = (v) => centralToUtc(v ?? '') != null;
const games = [];
const picks = [];
const weekGroups = {};
const weekFiles = Array.from({ length: 18 }, (_, n) => n + 1).filter((w) => existsSync(join(snapDir, `week-${String(w).padStart(2, '0')}.json`)));

for (const week of weekFiles) {
  const rows = read(`week-${String(week).padStart(2, '0')}.json`);
  const header = rows[0].slice(2).map((n) => n.replace('🔥', '').trim());
  const espn = espnWeek(week);
  if (!espn.length) warn(`Week ${week}: no ESPN scoreboard; NFL games imported without scores.`);
  const groups = [];
  let group = null;
  let pending = [];

  const groupName = (label) => {
    const l = label.trim();
    if (/^feature game\(s\)/i.test(l)) return 'Featured games';
    if (/^feature game/i.test(l)) return 'Featured game';
    if (/^must pick at least one/i.test(l)) return 'Must pick at least one';
    return l;
  };

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const a = (r[0] ?? '').trim();
    if (!a) continue;
    if (isLine(r[1])) {
      pending.push(r);
      continue;
    }
    if (isDate(a)) {
      if (pending.length !== 2) { warn(`Week ${week} row ${i + 1}: date without two team rows`); pending = []; continue; }
      addGame(week, pending, a, espn, group, header);
      pending = [];
      continue;
    }
    // A section header, or a note under one ("must pick 1, can pick both").
    const note = /must pick (\d+|at least one)/i.exec(a);
    const count = /\((\d+)\)/.exec(r[1] ?? '');
    const lastRowWasHeader = group && group.gameIds.length === 0 && i > 1 && !isLine(rows[i - 1][1]) && !isDate(rows[i - 1][0] ?? '');
    if (lastRowWasHeader && note && !/^must pick at least one/i.test(a)) {
      group.minPicks = /\d/.test(note[1]) ? +note[1] : 1; // a note under the header
      continue;
    }
    group = { key: `g${groups.length + 1}`, name: groupName(a), minPicks: count ? +count[1] : 1, gameIds: [] };
    groups.push(group);
  }
  if (pending.length) warn(`Week ${week}: trailing team rows without a date`);
  weekGroups[week] = groups.filter((g) => g.gameIds.length);
}

function addGame(week, [r1, r2], dateText, espn, group, header) {
  const t1 = cleanName(r1[0]);
  const t2 = cleanName(r2[0]);
  // Only a game between two NFL teams is an NFL game ("Boise St Broncos" isn't Denver).
  const both = isNflGame(t1, t2);
  const n1 = both ? nflTeam(t1) : null;
  const n2 = both ? nflTeam(t2) : null;
  let away = { name: t1, nfl: n1, line: parseFloat(r1[1]), cells: r1.slice(2) };
  let home = { name: t2, nfl: n2, line: parseFloat(r2[1]), cells: r2.slice(2) };
  let e = null;
  if (n1 && n2) {
    e = espn.find((x) => new Set([x.home.abbr, x.away.abbr]).has(n1.abbr) && new Set([x.home.abbr, x.away.abbr]).has(n2.abbr));
    if (e && e.home.abbr === n1.abbr) [away, home] = [home, away]; // the sheet listed home first
    if (!e && espn.length) warn(`Week ${week}: ${t1} vs ${t2} not on ESPN's schedule`);
  } else {
    // A college game: match ESPN's college scoreboard by both nicknames.
    const want = new Set([nick(t1), nick(t2)]);
    e = cfbEvents.find((x) => want.has(nick(x.home.name)) && want.has(nick(x.away.name)) && nick(x.home.name) !== nick(x.away.name));
    if (e && nick(e.home.name) === nick(t1)) [away, home] = [home, away];
  }
  if (away.line !== -home.line) warn(`Week ${week}: ${away.name} ${away.line} / ${home.name} ${home.line} lines don't mirror`);
  const manual = !both;
  const id = e ? `gm_${manual ? 'cfb' : 'espn'}_w${week}_${e.id}` : `gm_sheet_w${week}_${slug(away.name)}_${slug(home.name)}`;
  const abbr = (t, side) => t.nfl?.abbr ?? e?.[side].abbr ?? t.name.split(/\s+/)[0].slice(0, 4).toUpperCase();
  games.push({
    id, season: SEASON, week,
    home_name: e?.home.name ?? home.name, home_abbr: abbr(home, 'home'), home_logo: e?.home.logo ?? '', home_record: e?.home.record ?? '',
    away_name: e?.away.name ?? away.name, away_abbr: abbr(away, 'away'), away_logo: e?.away.logo ?? '', away_record: e?.away.record ?? '',
    home_spread: home.line, over_under: null,
    kickoff_at: e?.date ? new Date(e.date).toISOString() : centralToUtc(dateText),
    status: e?.status ?? 'scheduled', home_score: e?.home.score ?? null, away_score: e?.away.score ?? null, clock_detail: e?.detail ?? '',
    espn_id: e?.id ?? null, manual_override: 0, source: manual ? 'manual' : 'espn', pick_group: group?.key ?? null,
  });
  if (manual && !e) warn(`Week ${week}: ${away.name} @ ${home.name} isn't on ESPN's college scoreboard; enter its final score in the app.`);
  if (group) group.gameIds.push(id);

  for (const [side, t] of [['away', away], ['home', home]]) {
    t.cells.forEach((cell, col) => {
      const mark = (cell ?? '').trim().toUpperCase();
      if (mark !== 'X' && mark !== 'LOCK') return;
      const name = header[col];
      const uid = playerId[name];
      if (!uid) return warn(`Week ${week}: pick for unknown player "${name}"`);
      const isBlazing = blazing[name] === week;
      picks.push({
        id: `pk_w${week}_${uid}_${id}`, season: SEASON, week, player_id: uid, game_id: id, side,
        team_name: side === 'home' ? (e?.home.name ?? home.name) : (e?.away.name ?? away.name),
        locked_spread: t.line, is_lock: isBlazing || mark === 'LOCK', is_blazing: isBlazing,
        marked_lock: !isBlazing && mark === 'LOCK', result: 'pending', points: 0,
        submitted_at: new Date(Date.parse(games.at(-1).kickoff_at) - 86400000).toISOString(),
      });
    });
  }
}

// Commissioner corrections to the sheet (<snapshot>/corrections.json):
// { "dropPicks": [{ "week": 10, "player": "Trey", "team": "Baltimore Ravens" }],
//   "sheetErrors": { "diffs": [...] } }   (sheet tallies the app grades differently; read by import:check)
const corrections = existsSync(join(snapDir, 'corrections.json')) ? read('corrections.json') : {};
for (const c of corrections.dropPicks ?? []) {
  const i = picks.findIndex((p) => p.week === c.week && p.player_id === playerId[c.player] && p.team_name === c.team);
  if (i < 0) warn(`Correction not applied (no such pick): ${JSON.stringify(c)}`);
  else picks.splice(i, 1);
}

// Sanity: 5 picks, 1 Lock (or a Blazing Week) per player per week.
for (const week of weekFiles) {
  for (const p of players) {
    const mine = picks.filter((x) => x.week === week && x.player_id === p.id);
    if (!mine.length) continue;
    const locks = mine.filter((x) => x.marked_lock).length;
    if (mine.length !== 5 || (!mine[0].is_blazing && locks !== 1)) warn(`Week ${week}: ${p.name} has ${mine.length} picks and ${locks} Lock(s) in the sheet`);
  }
}

// ---- Season O/U ---------------------------------------------------------------
const ou = read('season-ou.json');
const ouHeader = ou[0].slice(2).map((n) => n.trim());
const seasonTeams = [];
const ouPicks = [];
let current = null;
for (const r of ou.slice(1)) {
  const m = /^([OU])\s+(\d+(?:\.\d+)?)$/.exec((r[1] ?? '').trim());
  if (!m) continue;
  if ((r[0] ?? '').trim()) {
    const name = cleanName(r[0]);
    const t = nflTeam(name);
    if (!t) { warn(`Season O/U: unknown team ${name}`); current = null; continue; }
    current = { season: SEASON, team_id: t.abbr.toLowerCase(), name, abbrev: t.abbr, conference: t.conf, division: t.div, win_line: +m[2] };
    seasonTeams.push(current);
  }
  if (!current) continue;
  r.slice(2).forEach((cell, col) => {
    const mark = (cell ?? '').trim().toUpperCase();
    if (mark !== 'X' && mark !== 'LOCK') return;
    const uid = playerId[ouHeader[col]];
    if (!uid) return warn(`Season O/U: pick for unknown player "${ouHeader[col]}"`);
    ouPicks.push({ id: `ou_${uid}_${current.team_id}`, season: SEASON, player_id: uid, team_id: current.team_id, selection: m[1] === 'O' ? 'OVER' : 'UNDER', line: +m[2], is_lock: mark === 'LOCK', result: 'pending', points: 0, submitted_at: `${SEASON}-09-01T00:00:00.000Z` });
  });
}
for (const p of players) {
  const mine = ouPicks.filter((x) => x.player_id === p.id);
  if (mine.length !== 5 || mine.filter((x) => x.is_lock).length !== 1) warn(`Season O/U: ${p.name} has ${mine.length} picks and ${mine.filter((x) => x.is_lock).length} Lock(s)`);
}
// Current records from the latest ESPN week on file.
const records = new Map();
for (let w = 18; w >= 1 && !records.size; w--) {
  for (const e of espnWeek(w)) for (const t of [e.home, e.away]) {
    const m = /^(\d+)-(\d+)(?:-(\d+))?$/.exec(t.record);
    if (m && !records.has(t.abbr)) records.set(t.abbr, { wins: +m[1], losses: +m[2], ties: +(m[3] ?? 0) });
  }
}
const logos = new Map();
for (const w of weekFiles) for (const e of espnWeek(w)) for (const t of [e.home, e.away]) logos.set(t.abbr, t.logo);
for (const t of seasonTeams) Object.assign(t, records.get(t.abbrev) ?? { wins: 0, losses: 0, ties: 0 }, { logo: logos.get(t.abbrev) ?? '' });

// ---- output -------------------------------------------------------------------
const lastGraded = Math.max(0, ...master.slice(1).filter((r) => /^Week \d+/.test(r[0]?.trim() ?? '') && r.slice(1).some((v) => v)).map((r) => +r[0].replace(/\D/g, '')));
const currentWeek = Math.min(18, lastGraded + 1);
const lit = (v) => (v == null ? 'NULL' : typeof v === 'boolean' ? (v ? '1' : '0') : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const insert = (table, r) => `INSERT INTO ${table} (${Object.keys(r).join(', ')}) VALUES (${Object.values(r).map(lit).join(', ')});`;
const sql = ['PRAGMA defer_foreign_keys = ON;'];
sql.push(insert('seasons', { year: SEASON, current_week: currentWeek, status: 'active', is_started: true, ou_locked: true }));
sql.push(`INSERT INTO settings (key, value) VALUES ('active_season', '${SEASON}') ON CONFLICT (key) DO UPDATE SET value = excluded.value;`);
for (const p of players) {
  sql.push(insert('players', { id: p.id, email: p.email, name: p.name, role: p.role, created_at: p.created_at }));
  sql.push(insert('season_players', { season: SEASON, player_id: p.id, blazing_week: blazing[p.name], buy_in_paid: paid[p.name] }));
}
for (let w = 1; w <= 18; w++) {
  sql.push(insert('weeks', { season: SEASON, week: w, finalized: w <= lastGraded }));
  (weekGroups[w] ?? []).forEach((g, n) => sql.push(insert('pick_groups', { season: SEASON, week: w, group_key: g.key, name: g.name, min_picks: g.minPicks, sort: n })));
}
for (const g of games) sql.push(insert('games', g));
for (const p of picks) sql.push(insert('picks', p));
for (const t of seasonTeams) sql.push(insert('season_teams', t));
for (const p of ouPicks) sql.push(insert('season_ou_picks', p));
sql.push(`INSERT INTO settings (key, value) VALUES ('data_version', '${Date.now()}') ON CONFLICT (key) DO UPDATE SET value = excluded.value;`);

// The same data in the rules engine's League shape, for test/import.test.ts.
const b = (v) => !!v;
const league = {
  seasonYear: SEASON, buyIn: null, bonusAmount: null, currentWeek, isSeasonStarted: true, seasonOULocked: true,
  users: players.map((p) => ({ id: p.id, name: p.name, email: p.email, role: p.role, avatar: '', blazingWeekUsed: blazing[p.name], buyInPaid: paid[p.name] })),
  weeklyConfigs: Object.fromEntries(Array.from({ length: 18 }, (_, n) => n + 1).map((w) => [w, {
    week: w, unlockTime: null, forceUnlocked: false, featuredPickerId: null, isFinalized: w <= lastGraded,
    groups: (weekGroups[w] ?? []).map((g) => ({ key: g.key, name: g.name, minPicks: g.minPicks })),
  }])),
  games: games.map((g) => ({
    id: g.id, season: g.season, week: g.week,
    homeTeam: { name: g.home_name, abbreviation: g.home_abbr, logo: g.home_logo, record: g.home_record },
    awayTeam: { name: g.away_name, abbreviation: g.away_abbr, logo: g.away_logo, record: g.away_record },
    homeSpread: g.home_spread, awaySpread: -g.home_spread, overUnder: null, kickoffTime: g.kickoff_at, status: g.status,
    homeScore: g.home_score, awayScore: g.away_score, liveClockDetail: g.clock_detail, espnId: g.espn_id,
    isManualOverride: false, pickGroup: g.pick_group, source: g.source,
  })),
  picks: picks.map((p) => ({
    id: p.id, userId: p.player_id, week: p.week, gameId: p.game_id, pickedTeam: p.side, pickedTeamName: p.team_name,
    lockedSpread: p.locked_spread, isLock: b(p.is_lock), isBlazingWeek: b(p.is_blazing), markedLock: b(p.marked_lock),
    result: 'pending', pointsAwarded: 0, submittedAt: p.submitted_at,
  })),
  seasonTeams: seasonTeams.map((t) => ({
    teamId: t.team_id, teamName: t.name, abbrev: t.abbrev, logo: t.logo, conference: t.conference, division: t.division,
    winTotalLine: t.win_line, currentWins: t.wins, currentLosses: t.losses, currentTies: t.ties,
  })),
  seasonPicks: ouPicks.map((p) => ({ id: p.id, userId: p.player_id, teamId: p.team_id, selection: p.selection, line: p.line, isLock: p.is_lock, result: 'pending', pointsAwarded: 0, submittedAt: '' })),
  ledger: [],
};

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'import.sql'), sql.join('\n') + '\n');
writeFileSync(join(outDir, 'league.json'), JSON.stringify({ league, master, lastGraded }, null, 1));
console.log(`${players.length} players, ${games.length} games, ${picks.length} picks, ${ouPicks.length} season O/U picks; current week ${currentWeek}.`);
if (warnings.length) console.log(`\n${warnings.length} note(s):\n- ${warnings.join('\n- ')}`);
