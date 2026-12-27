// HTTP API. Same paths and response shapes the prototype UI already calls, with
// two changes: identity comes from Cloudflare Access (never from userId/viewerId
// in the request), and commissioner routes require the admin role.
import { identify } from './auth';
import {
  bumpVersionStmt, findPlayerByEmail, gradePickStmt, gradeSeasonPickStmt, insertLedgerStmt, insertPickStmt,
  loadCurrentLeague, loadLeague, rowToPlayer, upsertGameStmt, setPickGroupsStmts, upsertWeekStmt,
} from './db';
import { MAX_PLAYERS, type Env } from './env';
import { diffWeeklyBonuses, expectedBonuses, regradeLeague } from './rules/grading';
import { checkBlazingWeekChange, checkWinTotals, pickGroups, planSeasonPicks, planWeeklyPicks, seasonOUWindow, winTotalsEditable } from './rules/picks';
import { cleanAvatar, cleanName } from './rules/profile';
import { commissionerFinances, computeStandings, potTotal, skoldierOfTheYear } from './rules/standings';
import { formatUnlock, isGameStarted, isWeekUnlocked, weekUnlockTime } from './rules/time';
import { REGULAR_WEEKS, RuleError, type Game, type League, type PickGroup, type Player } from './rules/types';
import { LAST_WEEK, syncScores } from './sync';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Ctx {
  env: Env;
  db: D1Database;
  league: League;
  me: Player;
  now: Date;
  url: URL;
  body: Json;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (error: string, status = 400) => json({ success: false, error }, status);
const newId = (prefix: string) => () => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

function requireAdmin(c: Ctx) {
  if (c.me.role !== 'admin') throw new RuleError('Commissioner only.', 403);
}

/** Players act for themselves; the commissioner may act for anyone (e.g. phoned-in picks). */
function actingFor(c: Ctx): Player {
  const id = c.body.userId;
  if (!id || id === c.me.id) return c.me;
  requireAdmin(c);
  return player(c, id);
}

function player(c: Ctx, id: string): Player {
  const p = c.league.users.find((u) => u.id === id);
  if (!p) throw new RuleError('Player not found.', 404);
  return p;
}

const intParam = (v: unknown, fallback: number) => {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
};

/** Re-grade, store changed grades, and reconcile automatic 6-0 / 0-6 ledger rows. */
export async function regradeAndSettle(db: D1Database, league: League, now: Date) {
  const changed = regradeLeague(league);
  const { add, remove } = diffWeeklyBonuses(league.ledger, expectedBonuses(league, now));
  const stmts = [
    ...changed.picks.map((p) => gradePickStmt(db, p)),
    ...changed.seasonPicks.map((p) => gradeSeasonPickStmt(db, p)),
    // Deletes first: an amount change removes and re-adds the same id.
    ...remove.map((l) => db.prepare(`DELETE FROM ledger WHERE id = ?1`).bind(l.id)),
    ...add.map((l) => insertLedgerStmt(db, league.seasonYear, l)),
  ];
  if (stmts.length) await db.batch([...stmts, bumpVersionStmt(db)]);
  league.ledger = [...league.ledger.filter((l) => !remove.includes(l)), ...add];
}

// ---- read models -------------------------------------------------------------

function hidePick<T extends Json>(p: T): T {
  return { ...p, gameId: null, pickedTeam: null, pickedTeamName: '🔒 Hidden until kickoff', lockedSpread: null, isLock: null, markedLock: null, result: 'hidden', pointsAwarded: 0 };
}

async function stateView(c: Ctx, viewer: Player) {
  const { league, now } = c;
  const games = new Map(league.games.map((g) => [g.id, g]));
  const weekStatuses: Record<number, Json> = {};
  for (let w = 1; w <= LAST_WEEK; w++) {
    const ut = weekUnlockTime(league, w);
    weekStatuses[w] = {
      week: w,
      isUnlocked: isWeekUnlocked(league, w, now),
      unlockTime: ut.toISOString(),
      unlockFormatted: formatUnlock.short(ut),
      fullFormatted: formatUnlock.full(ut),
    };
  }
  const sync = await c.db.prepare(`SELECT key, value FROM settings WHERE key IN ('last_sync_at','sync_status')`).all<{ key: string; value: string }>();
  const syncMap = Object.fromEntries(sync.results.map((r) => [r.key, r.value]));
  const past = await c.db.prepare(`SELECT archive_json FROM seasons WHERE status = 'archived' ORDER BY year DESC`).all<{ archive_json: string }>();

  return {
    seasonYear: league.seasonYear,
    buyIn: league.buyIn,
    bonusAmount: league.bonusAmount,
    pot: potTotal(league),
    currentWeek: league.currentWeek,
    isSeasonStarted: league.isSeasonStarted,
    seasonOULocked: league.seasonOULocked,
    seasonOU: { ...seasonOUWindow(league), closed: ouClosed(league, now), linesEditable: winTotalsEditable(league, now), linesFixed: !winTotalsEditable(league, now) },
    viewerId: viewer.id,
    users: league.users.map((u) => (c.me.role === 'admin' || u.id === c.me.id ? u : { ...u, email: '' })),
    weeklyConfigs: league.weeklyConfigs,
    games: league.games.map((g) => {
      const unlocked = weekStatuses[g.week].isUnlocked;
      return {
        ...g,
        hasStarted: isGameStarted(g, now),
        isWeekUnlocked: unlocked,
        weekUnlockTime: weekStatuses[g.week].unlockTime,
        weekUnlockFormatted: formatUnlock.game(new Date(weekStatuses[g.week].unlockTime)),
        homeSpread: unlocked ? g.homeSpread : null,
        awaySpread: unlocked ? g.awaySpread : null,
      };
    }),
    picks: league.picks.map((p) => {
      const started = isGameStarted(games.get(p.gameId), now);
      const isRevealed = started || p.userId === viewer.id;
      const out = { ...p, hasStarted: started, isRevealed };
      return isRevealed ? out : hidePick(out);
    }),
    seasonTeams: league.seasonTeams,
    seasonPicks: league.seasonPicks.filter((p) => ouClosed(league, now) || p.userId === viewer.id),
    ledger: league.ledger,
    pastSeasons: past.results.map((r) => JSON.parse(r.archive_json)),
    weekStatuses,
    liveSync: { lastSync: syncMap.last_sync_at ?? null, status: syncMap.sync_status ?? 'Ready', isLive: true },
  };
}

function leaguePicksView(c: Ctx, week: number, viewer: Player) {
  const games = new Map(c.league.games.map((g) => [g.id, g]));
  const users = new Map(c.league.users.map((u) => [u.id, u]));
  return c.league.picks
    .filter((p) => p.week === week && games.has(p.gameId) && users.has(p.userId))
    .map((p) => {
      const g = games.get(p.gameId)!;
      const u = users.get(p.userId)!;
      const started = isGameStarted(g, c.now);
      const isOwn = p.userId === viewer.id;
      const r = started || isOwn;
      const hidden = '🔒 Hidden until kickoff';
      return {
        id: p.id, userId: u.id, userName: u.name, userAvatar: u.avatar,
        gameId: r ? g.id : null,
        awayTeam: r ? g.awayTeam.name : hidden, awayLogo: r ? g.awayTeam.logo : '',
        homeTeam: r ? g.homeTeam.name : hidden, homeLogo: r ? g.homeTeam.logo : '',
        // Kickoff time and status would give away which game a hidden pick is on.
        kickoffTime: r ? g.kickoffTime : null, gameStatus: r ? g.status : null,
        homeScore: r ? g.homeScore : null, awayScore: r ? g.awayScore : null,
        gameStarted: started, isRevealed: r, isOwnPick: isOwn,
        isLock: r ? p.isLock : null, isBlazingWeek: r ? p.isBlazingWeek : null,
        pickedTeam: r ? p.pickedTeam : null, pickedTeamName: r ? p.pickedTeamName : hidden,
        lockedSpread: r ? p.lockedSpread : null,
        result: r ? p.result : 'hidden', pointsAwarded: r ? p.pointsAwarded : 0,
      };
    });
}

function seasonOuSummary(c: Ctx) {
  const { league } = c;
  const teams = new Map(league.seasonTeams.map((t) => [t.teamId, t]));
  return {
    success: true,
    seasonYear: league.seasonYear,
    isLocked: ouClosed(league, c.now),
    teams: league.seasonTeams,
    users: league.users.map((u) => {
      const mine = league.seasonPicks.filter((p) => p.userId === u.id);
      const visible = ouClosed(league, c.now) || u.id === c.me.id;
      const picks = visible
        ? mine.map((p) => {
            const t = teams.get(p.teamId);
            const wins = t?.currentWins ?? 0;
            return {
              id: p.id, teamId: p.teamId, teamName: t?.teamName ?? p.teamId.toUpperCase(), teamLogo: t?.logo ?? '',
              selection: p.selection, line: p.line, isLock: p.isLock,
              currentWins: wins, currentLosses: t?.currentLosses ?? 0,
              result: p.result, pointsAwarded: p.pointsAwarded,
              targetWinsNeeded: p.selection === 'OVER' ? Math.max(0, Math.floor(p.line + 0.5) - wins) : null,
            };
          })
        : [];
      return {
        userId: u.id, userName: u.name, userAvatar: u.avatar,
        hasSubmitted: mine.length >= 5, picksCount: mine.length, picks,
        wins: picks.filter((p) => p.result === 'win').length,
        losses: picks.filter((p) => p.result === 'loss').length,
        pending: picks.filter((p) => p.result === 'pending').length,
        points: picks.reduce((n, p) => n + (p.pointsAwarded ?? 0), 0),
      };
    }),
  };
}

// ---- routes ------------------------------------------------------------------

type Handler = (c: Ctx) => Promise<Response> | Response;

const GET: Record<string, Handler> = {
  '/api/me': (c) => json({ success: true, user: c.me }),

  '/api/state': async (c) => {
    // Only the commissioner may view the app as someone else.
    const asId = c.url.searchParams.get('viewerId');
    const viewer = asId && c.me.role === 'admin' && asId !== c.me.id ? player(c, asId) : c.me;
    return json({
      success: true,
      state: await stateView(c, viewer),
      standings: computeStandings(c.league, c.now),
      skoldier: ouClosed(c.league, c.now) ? skoldierOfTheYear(c.league) : null,
    });
  },

  '/api/picks/league': (c) => {
    const week = intParam(c.url.searchParams.get('week'), c.league.currentWeek);
    const asId = c.url.searchParams.get('viewerId');
    const viewer = asId && c.me.role === 'admin' ? player(c, asId) : c.me;
    return json({ success: true, week, picks: leaguePicksView(c, week, viewer) });
  },

  '/api/standings': (c) =>
    json({
      success: true,
      standings: computeStandings(c.league, c.now),
      skoldier: ouClosed(c.league, c.now) ? skoldierOfTheYear(c.league) : null,
    }),

  '/api/finances': (c) => {
    requireAdmin(c);
    return json(commissionerFinances(c.league, c.now));
  },

  '/api/season-ou/summary': (c) => json(seasonOuSummary(c)),
};

const POST: Record<string, Handler> = {
  '/api/picks/submit': async (c) => {
    const user = actingFor(c);
    const week = intParam(c.body.week, c.league.currentWeek);
    const plan = planWeeklyPicks(c.league, user, week, c.body.picks, !!c.body.isBlazingWeek, c.now, newId('pick'));
    const s = c.league.seasonYear;
    await c.db.batch([
      c.db.prepare(`DELETE FROM picks WHERE season = ?1 AND week = ?2 AND player_id = ?3`).bind(s, week, user.id),
      ...plan.picks.map((p) => insertPickStmt(c.db, s, p)),
      ...(plan.claimBlazingWeek
        ? [c.db.prepare(`UPDATE season_players SET blazing_week = ?3 WHERE season = ?1 AND player_id = ?2`).bind(s, user.id, plan.claimBlazingWeek)]
        : []),
    ]);
    return json({
      success: true,
      picks: plan.picks,
      message: plan.isBlazing ? '🔥 Blazing 5 picks locked in! All 5 are Locks (±2 each).' : 'Picks locked in! 4 regular picks (±1) and 1 Lock (±2).',
    });
  },

  '/api/season-picks/submit': async (c) => {
    const user = actingFor(c);
    const picks = planSeasonPicks(c.league, user, c.body.picks, c.now, newId('sp'));
    const s = c.league.seasonYear;
    await c.db.batch([
      c.db.prepare(`DELETE FROM season_ou_picks WHERE season = ?1 AND player_id = ?2`).bind(s, user.id),
      ...picks.map((p) =>
        c.db
          .prepare(`INSERT INTO season_ou_picks (id, season, player_id, team_id, selection, line, is_lock, submitted_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`)
          .bind(p.id, s, p.userId, p.teamId, p.selection, p.line, p.isLock ? 1 : 0, p.submittedAt),
      ),
    ]);
    return json({ success: true, message: 'Season over/under picks submitted with 1 Lock!' });
  },

  '/api/users/blazing-week': (c) => setBlazingWeek(c),
  '/api/admin/user-blazing-week': (c) => {
    requireAdmin(c);
    return setBlazingWeek(c);
  },

  '/api/finances/toggle-buyin': async (c) => {
    requireAdmin(c);
    const u = player(c, c.body.userId);
    const paid = c.body.paid == null ? !u.buyInPaid : !!c.body.paid;
    await c.db.prepare(`UPDATE season_players SET buy_in_paid = ?3 WHERE season = ?1 AND player_id = ?2`).bind(c.league.seasonYear, u.id, paid ? 1 : 0).run();
    return json({ success: true, userId: u.id, buyInPaid: paid });
  },

  '/api/admin/toggle-week-unlock': async (c) => {
    requireAdmin(c);
    const week = intParam(c.body.week, NaN);
    if (!Number.isInteger(week) || week < 1 || week > LAST_WEEK) throw new RuleError(`Week must be between 1 and ${LAST_WEEK}.`);
    const force = c.body.forceUnlock == null ? !c.league.weeklyConfigs[week]?.forceUnlocked : !!c.body.forceUnlock;
    await upsertWeekStmt(c.db, c.league.seasonYear, week, { force_unlocked: force ? 1 : 0 }).run();
    if (c.league.weeklyConfigs[week]) c.league.weeklyConfigs[week].forceUnlocked = force;
    return json({
      success: true, week, forceUnlocked: force, isUnlocked: isWeekUnlocked(c.league, week, c.now),
      message: `Week ${week} ${force ? 'unlocked early' : 'reset to automatic schedule'}.`,
    });
  },

  '/api/users/invite': async (c) => {
    requireAdmin(c);
    const name = cleanName(c.body.name);
    const email = cleanEmail(c.body.email);
    if (c.league.users.length >= MAX_PLAYERS) throw new RuleError(`The league is capped at ${MAX_PLAYERS} players (Cloudflare Access free limit).`);
    const role = c.body.role === 'admin' ? 'admin' : 'player';
    const existing = await c.db.prepare(`SELECT id FROM players WHERE email = ?1`).bind(email).first<{ id: string }>();
    const id = existing?.id ?? newId('usr')();
    const s = c.league.seasonYear;
    await c.db.batch([
      c.db.prepare(`INSERT INTO players (id, email, name, role) VALUES (?1,?2,?3,?4) ON CONFLICT (email) DO UPDATE SET active = 1, name = excluded.name, role = excluded.role`).bind(id, email, name, role),
      c.db.prepare(`INSERT OR IGNORE INTO season_players (season, player_id) VALUES (?1, ?2)`).bind(s, id),
    ]);
    return json({
      success: true,
      user: { id, name, email, role, avatar: '', blazingWeekUsed: null, buyInPaid: false },
      message: `${name} added. Remember to add ${email} to the Access allow policy.`,
    });
  },

  // The week's chooser (or the commissioner) picks one featured game. This
  // replaces the week's must-pick groups with that one game.
  '/api/featured-game': async (c) => {
    const week = intParam(c.body.week, c.league.currentWeek);
    const picker = c.league.weeklyConfigs[week]?.featuredPickerId;
    if (c.me.role !== 'admin' && picker !== c.me.id) throw new RuleError(`Only this week’s chooser or the commissioner can set the must-pick game.`, 403);
    const game = c.league.games.find((g) => g.id === c.body.gameId && g.week === week);
    if (!game) throw new RuleError(`That is not a week ${week} game.`);
    if (isGameStarted(game, c.now)) throw new RuleError('That game has already kicked off.');
    const current = pickGroups(c.league, week);
    if (c.me.role !== 'admin') {
      if (current.length > 1 || current.some((g) => g.games.length > 1)) throw new RuleError('The commissioner has set this week’s must-pick games; ask them to change it.');
      if (current.some((g) => g.games.some((x) => isGameStarted(x, c.now)))) throw new RuleError('The featured game has already kicked off.');
    }
    await c.db.batch(setPickGroupsStmts(c.db, c.league.seasonYear, week, [{ key: 'featured', name: 'Featured game', minPicks: 1, gameIds: [game.id] }]));
    return json({ success: true, message: `Featured game chosen for week ${week}!` });
  },

  // Commissioner: set any must-pick groups for a week ("pick at least N of these").
  '/api/admin/pick-groups': async (c) => {
    requireAdmin(c);
    const week = intParam(c.body.week, c.league.currentWeek);
    const groups = parsePickGroups(c.league, week, c.body.groups);
    await c.db.batch(setPickGroupsStmts(c.db, c.league.seasonYear, week, groups));
    return json({ success: true, message: groups.length ? `Week ${week} must-pick games saved.` : `Week ${week} has no must-pick games now.` });
  },

  '/api/admin/featured-picker': async (c) => {
    requireAdmin(c);
    const week = intParam(c.body.week, 1);
    const pickerId = c.body.pickerId ? player(c, c.body.pickerId).id : null;
    await upsertWeekStmt(c.db, c.league.seasonYear, week, { featured_picker_id: pickerId }).run();
    return json({ success: true, message: `Featured picker updated for week ${week}!` });
  },

  '/api/admin/override-game': async (c) => {
    requireAdmin(c);
    const game = c.league.games.find((g) => g.id === c.body.gameId);
    if (!game) throw new RuleError(`Game ${c.body.gameId} not found.`, 404);
    const u: Json = c.body.updates ?? {};
    if ('homeSpread' in u) {
      game.homeSpread = u.homeSpread == null || u.homeSpread === '' ? null : halfPointSpread(u.homeSpread);
      game.awaySpread = game.homeSpread == null ? null : -game.homeSpread;
      game.isManualOverride = true;
    }
    const score = (v: unknown, side: string) => {
      if (v == null || v === '') return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 200) throw new RuleError(`The ${side} score must be a whole number.`);
      return n;
    };
    if ('status' in u) {
      if (!['scheduled', 'in_progress', 'final'].includes(u.status)) throw new RuleError('Status must be scheduled, in_progress or final.');
      game.status = u.status;
      game.isScoreOverride = true;
    }
    if ('homeScore' in u) { game.homeScore = score(u.homeScore, 'home'); game.isScoreOverride = true; }
    if ('awayScore' in u) { game.awayScore = score(u.awayScore, 'away'); game.isScoreOverride = true; }
    if (game.status === 'final' && (game.homeScore == null || game.awayScore == null)) throw new RuleError('A final game needs both scores.');
    if ('kickoffTime' in u) {
      const k = new Date(String(u.kickoffTime ?? ''));
      if (Number.isNaN(k.getTime())) throw new RuleError('A valid kickoff time is required.');
      game.kickoffTime = k.toISOString();
    }
    // Hand an ESPN game back to the sync: lines and scores follow ESPN again.
    if (u.followEspn === true && game.source === 'espn') {
      game.isManualOverride = false;
      game.isScoreOverride = false;
    }
    await upsertGameStmt(c.db, game).run();
    await regradeAndSettle(c.db, c.league, c.now);
    return json({ success: true, game, message: `Game ${game.id} updated.` });
  },

  '/api/admin/settle-week': async (c) => {
    requireAdmin(c);
    const week = intParam(c.body.week, 1);
    const before = new Set(c.league.ledger.map((l) => l.id));
    await regradeAndSettle(c.db, c.league, c.now);
    await upsertWeekStmt(c.db, c.league.seasonYear, week, { finalized: 1 }).run();
    const names = new Map(c.league.users.map((u) => [u.id, u.name]));
    const bonuses = c.league.ledger
      .filter((l) => l.week === week && l.type !== 'BUY_IN')
      .map((l) => `${names.get(l.userId)} (${l.type === 'PERFECT_BONUS' ? '+' : '-'}$${l.amount}${before.has(l.id) ? '' : ', new'})`);
    return json({ success: true, bonuses, message: `Week ${week} settled!` });
  },

  '/api/admin/set-week': async (c) => {
    requireAdmin(c);
    const week = intParam(c.body.week, 1);
    if (week < 1 || week > LAST_WEEK) throw new RuleError(`Week must be between 1 and ${LAST_WEEK}.`);
    await c.db.prepare(`UPDATE seasons SET current_week = ?2 WHERE year = ?1`).bind(c.league.seasonYear, week).run();
    return json({ success: true, message: `Active week set to week ${week}.` });
  },

  '/api/nfl/sync': async (c) => {
    requireAdmin(c);
    const week = c.body.week ? intParam(c.body.week, c.league.currentWeek) : c.league.currentWeek;
    return json(await syncScores(c.env, c.league, [week], c.now));
  },

  '/api/admin/set-ou-lock': async (c) => {
    requireAdmin(c);
    const locked = c.body.locked !== false;
    await c.db.prepare(`UPDATE seasons SET ou_locked = ?2 WHERE year = ?1`).bind(c.league.seasonYear, locked ? 1 : 0).run();
    return json({ success: true, seasonOULocked: locked, message: locked ? 'Season O/U submissions locked.' : 'Season O/U submissions unlocked.' });
  },

  // Win-total lines: entered by the commissioner (ESPN's API has no win-total market), fixed when O/U picks open.
  '/api/admin/win-totals': async (c) => {
    requireAdmin(c);
    const lines = checkWinTotals(c.league, c.body.lines, c.now);
    await c.db.batch([...lines].map(([teamId, line]) =>
      c.db.prepare(`UPDATE season_teams SET win_line = ?3 WHERE season = ?1 AND team_id = ?2`).bind(c.league.seasonYear, teamId, line)));
    return json({ success: true, message: `Saved ${lines.size} win-total line${lines.size === 1 ? '' : 's'}.` });
  },

  '/api/admin/season-settings': async (c) => {
    requireAdmin(c);
    const dollars = (key: string, current: number | null) => {
      if (!(key in c.body)) return current;
      if (c.body[key] == null || c.body[key] === '') return null;
      const n = Number(c.body[key]);
      if (!Number.isInteger(n) || n < 0) throw new RuleError(`${key} must be a whole dollar amount.`);
      return n;
    };
    const buyIn = dollars('buyIn', c.league.buyIn);
    const bonusAmount = dollars('bonusAmount', c.league.bonusAmount);
    await c.db.prepare(`UPDATE seasons SET buy_in = ?2, bonus_amount = ?3 WHERE year = ?1`).bind(c.league.seasonYear, buyIn, bonusAmount).run();
    c.league.bonusAmount = bonusAmount;
    await regradeAndSettle(c.db, c.league, c.now); // add or clear automatic bounties to match
    return json({ success: true, buyIn, bonusAmount });
  },

  '/api/admin/rollover-season': async (c) => {
    requireAdmin(c);
    const { league, db } = c;
    // The request names the season it means to close, so a double click or retry can't roll over twice.
    if (Number(c.body.seasonYear) !== league.seasonYear) {
      throw new RuleError(`Send seasonYear: ${league.seasonYear} to confirm rolling over the ${league.seasonYear} season.`, 409);
    }
    const standings = computeStandings(league, c.now);
    const champ = standings[0];
    const pot = potTotal(league);
    const archive = {
      seasonYear: league.seasonYear,
      champion: champ
        ? { userId: champ.userId, userName: champ.userName, avatar: champ.avatar, totalPoints: champ.points, record: `${champ.wins}-${champ.losses}`, payout: champ.projectedPayout }
        : null,
      standings,
      totalPot: pot,
      archivedAt: c.now.toISOString(),
    };
    const next = league.seasonYear + 1;
    // Picks, games and ledger stay in D1 under their season; nothing is deleted.
    await db.batch([
      db.prepare(`UPDATE seasons SET status = 'archived', archive_json = ?2, archived_at = ?3 WHERE year = ?1`).bind(league.seasonYear, JSON.stringify(archive), c.now.toISOString()),
      // Carry the commissioner's amounts forward; they can be changed before week 1.
      db.prepare(`INSERT INTO seasons (year, buy_in, bonus_amount) VALUES (?1, ?2, ?3)`).bind(next, league.buyIn, league.bonusAmount),
      db.prepare(`INSERT INTO season_players (season, player_id) SELECT ?2, player_id FROM season_players sp JOIN players p ON p.id = sp.player_id WHERE sp.season = ?1 AND p.active = 1`).bind(league.seasonYear, next),
      db.prepare(`INSERT INTO season_teams (season, team_id, name, abbrev, logo, conference, division, win_line) SELECT ?2, team_id, name, abbrev, logo, conference, division, NULL FROM season_teams WHERE season = ?1`).bind(league.seasonYear, next),
      db.prepare(`UPDATE settings SET value = ?1 WHERE key = 'active_season'`).bind(String(next)),
    ]);
    return json({ success: true, message: `Rolled over to the ${next} season. Enter the new win-total lines before O/U picks open, 2 days before the first kickoff.`, newSeasonYear: next });
  },
};

async function setBlazingWeek(c: Ctx) {
  const target = c.body.userId ? player(c, c.body.userId) : c.me;
  const week = c.body.week == null || c.body.week === '' ? null : intParam(c.body.week, NaN);
  checkBlazingWeekChange(c.league, c.me, target, week, c.now);
  const s = c.league.seasonYear;
  const prev = target.blazingWeekUsed;
  const stmts = [c.db.prepare(`UPDATE season_players SET blazing_week = ?3 WHERE season = ?1 AND player_id = ?2`).bind(s, target.id, week)];
  if (prev != null && prev !== week) {
    stmts.push(c.db.prepare(`UPDATE picks SET is_blazing = 0, is_lock = marked_lock WHERE season = ?1 AND player_id = ?2 AND week = ?3`).bind(s, target.id, prev));
  }
  if (week != null) {
    stmts.push(c.db.prepare(`UPDATE picks SET is_blazing = 1, is_lock = 1 WHERE season = ?1 AND player_id = ?2 AND week = ?3`).bind(s, target.id, week));
  }
  await c.db.batch(stmts);
  // Lock flags changed, so grades may have too.
  const fresh = await loadLeague(c.db, s);
  await regradeAndSettle(c.db, fresh, c.now);
  return json({
    success: true,
    user: { ...target, blazingWeekUsed: week },
    message: `Blazing Week for ${target.name} set to ${week ? `week ${week}` : 'undeclared (week 18 default)'}.`,
  });
}

/** Validate the commissioner's must-pick groups for a week. */
function parsePickGroups(league: League, week: number, input: unknown): (PickGroup & { gameIds: string[] })[] {
  if (!Array.isArray(input)) throw new RuleError('groups must be a list.');
  const seen = new Set<string>();
  const out = input.map((g: Json, n: number) => {
    const name = String(g?.name ?? '').trim() || (input.length === 1 ? 'Featured game' : `Group ${n + 1}`);
    const gameIds: string[] = Array.isArray(g?.gameIds) ? g.gameIds.map(String) : [];
    if (!gameIds.length) throw new RuleError(`${name} has no games.`);
    for (const id of gameIds) {
      if (!league.games.some((x) => x.id === id && x.week === week)) throw new RuleError(`Game ${id} is not a week ${week} game.`);
      if (seen.has(id)) throw new RuleError('A game can only be in one must-pick group.');
      seen.add(id);
    }
    const minPicks = Number(g?.minPicks ?? 1);
    if (!Number.isInteger(minPicks) || minPicks < 1 || minPicks > gameIds.length) throw new RuleError(`${name}: pick-at-least must be between 1 and ${gameIds.length}.`);
    return { key: `g${n + 1}`, name, minPicks, gameIds };
  });
  if (out.reduce((s, g) => s + g.minPicks, 0) > 5) throw new RuleError('The must-pick minimums add up to more than 5 picks.');
  return out;
}

/** League spreads always end in .5, so there are no pushes. */
function halfPointSpread(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.abs(n % 1) !== 0.5) throw new RuleError('Spreads must end in .5 (e.g. -3.5) so there are no pushes.');
  return n;
}

/** O/U picks are revealed once they close: commissioner lock or the season's first kickoff. */
const ouClosed = (league: League, now: Date) =>
  league.seasonOULocked || league.games.some((g) => g.week <= REGULAR_WEEKS && isGameStarted(g, now));

/** Commissioner: add a game by hand to any week (e.g. a CFP game). The ESPN sync never touches it. */
async function addManualGame(c: Ctx) {
  requireAdmin(c);
  const b = c.body;
  const week = intParam(b.week, NaN);
  if (!Number.isInteger(week) || week < 1 || week > LAST_WEEK) throw new RuleError(`Week must be between 1 and ${LAST_WEEK}.`);
  const str = (v: unknown) => String(v ?? '').trim();
  if (!str(b.homeName) || !str(b.awayName)) throw new RuleError('Home and away team names are required.');
  const homeName = cleanName(b.homeName);
  const awayName = cleanName(b.awayName);
  const kickoff = new Date(str(b.kickoffTime));
  if (Number.isNaN(kickoff.getTime())) throw new RuleError('A valid kickoff time is required.');
  const spread = b.homeSpread == null || b.homeSpread === '' ? null : halfPointSpread(b.homeSpread);
  const abbr = (v: unknown, name: string) => (str(v) || name.split(/\s+/).pop()!.slice(0, 4)).toUpperCase();

  const game: Game = {
    id: newId('gm_manual')(),
    season: c.league.seasonYear,
    week,
    homeTeam: { name: homeName, abbreviation: abbr(b.homeAbbr, homeName), logo: str(b.homeLogo), record: '' },
    awayTeam: { name: awayName, abbreviation: abbr(b.awayAbbr, awayName), logo: str(b.awayLogo), record: '' },
    homeSpread: spread,
    awaySpread: spread == null ? null : -spread,
    overUnder: null,
    kickoffTime: kickoff.toISOString(),
    status: 'scheduled',
    homeScore: null,
    awayScore: null,
    liveClockDetail: '',
    espnId: null,
    isManualOverride: true,
    pickGroup: null,
    source: 'manual',
  };
  await upsertGameStmt(c.db, game).run();
  return json({ success: true, game, message: `${awayName} @ ${homeName} added to week ${week}.` });
}

/** Commissioner: remove a hand-entered game. Picks on it are deleted, so those players re-pick. */
async function removeManualGame(c: Ctx, id: string) {
  requireAdmin(c);
  const game = c.league.games.find((g) => g.id === id);
  if (!game) throw new RuleError('Game not found.', 404);
  if (game.source !== 'manual') throw new RuleError('Only hand-entered games can be removed; ESPN games come back on the next sync.');
  const affected = c.league.picks.filter((p) => p.gameId === id).length;
  const s = c.league.seasonYear;
  // If it was a must-pick game, shrink its group (or drop it once empty).
  const groups = pickGroups(c.league, game.week)
    .map((g) => ({ ...g, gameIds: g.games.filter((x) => x.id !== id).map((x) => x.id) }))
    .filter((g) => g.gameIds.length)
    .map((g) => ({ ...g, minPicks: Math.min(g.minPicks, g.gameIds.length) }));
  await c.db.batch([
    c.db.prepare(`DELETE FROM picks WHERE game_id = ?1`).bind(id),
    c.db.prepare(`DELETE FROM games WHERE id = ?1`).bind(id),
    ...(game.pickGroup ? setPickGroupsStmts(c.db, s, game.week, groups) : []),
  ]);
  return json({
    success: true,
    removedPicks: affected,
    message: `Removed ${game.awayTeam.name} @ ${game.homeTeam.name}.${affected ? ` ${affected} pick(s) on it were cleared; those players need to re-pick.` : ''}`,
  });
}

const PATCH_USER = /^\/api\/users\/([^/]+)$/;
const ADMIN_GAME = /^\/api\/admin\/games\/([^/]+)$/;

export async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === '/api/health') return json({ status: 'ok', runtime: 'cloudflare-workers', time: new Date().toISOString() });

  try {
    let email: string;
    try {
      email = await identify(req, env);
    } catch (e) {
      return fail((e as Error).message, 401);
    }
    const row = await findPlayerByEmail(env.DB, email);
    if (!row) return fail(`${email} is not a member of this league. Ask the commissioner to add you.`, 403);

    // GET handlers only read, so they share the cached season instead of copying it.
    const league = await loadCurrentLeague(env.DB, req.method !== 'GET');
    // Grades are stored so reads stay cheap, but re-check them in memory: this
    // writes only if something is stale (e.g. right after an import).
    await regradeAndSettle(env.DB, league, new Date());
    const me = league.users.find((u) => u.id === row.id) ?? rowToPlayer(row);

    let body: Json = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      try {
        body = (await req.json()) ?? {};
      } catch {
        return fail('Invalid JSON body.');
      }
    }
    const c: Ctx = { env, db: env.DB, league, me, now: new Date(), url, body };

    if (req.method === 'GET') {
      if (GET[url.pathname]) return await GET[url.pathname](c);
      return fail(`Unknown endpoint ${req.method} ${url.pathname}`, 404);
    }

    const g = url.pathname.match(ADMIN_GAME);
    const m = url.pathname.match(PATCH_USER);
    const handler: Handler | undefined =
      req.method === 'POST' && POST[url.pathname] ? POST[url.pathname]
      : req.method === 'POST' && url.pathname === '/api/admin/games' ? addManualGame
      : g && req.method === 'DELETE' ? (c) => removeManualGame(c, decodeURIComponent(g[1]))
      : m && req.method === 'PATCH' ? (c) => updateUser(c, m[1])
      : m && req.method === 'DELETE' ? (c) => removeUser(c, m[1])
      : undefined;
    if (!handler) return fail(`Unknown endpoint ${req.method} ${url.pathname}`, 404);

    const res = await handler(c);
    // Any successful write invalidates every isolate's cached season.
    if (res.ok) await bumpVersionStmt(env.DB).run();
    return res;
  } catch (e) {
    if (e instanceof RuleError) return fail(e.message, e.status);
    console.error(e);
    return fail('Something went wrong.', 500);
  }
}

/** Emails decide who can sign in: trimmed, lower-case and shaped like an address. */
function cleanEmail(v: unknown): string {
  const email = String(v ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new RuleError('A real email is required: it is how the player signs in.');
  return email;
}

async function updateUser(c: Ctx, id: string) {
  const target = player(c, id);
  if (c.me.role !== 'admin' && c.me.id !== target.id) throw new RuleError('You can only edit your own profile.', 403);
  const name = c.body.name == null ? target.name : cleanName(c.body.name);
  const avatar = c.body.avatar == null ? target.avatar : cleanAvatar(c.body.avatar);
  // Email and role decide who can sign in and what they can do: commissioner only.
  const email = c.me.role === 'admin' && c.body.email ? cleanEmail(c.body.email) : target.email;
  if (email !== target.email) {
    const taken = await c.db.prepare(`SELECT id FROM players WHERE email = ?1 AND id <> ?2`).bind(email, id).first();
    if (taken) throw new RuleError(`${email} already belongs to another player.`);
  }
  const role = c.me.role === 'admin' && (c.body.role === 'admin' || c.body.role === 'player') ? c.body.role : target.role;
  if (target.role === 'admin' && role !== 'admin' && !c.league.users.some((u) => u.id !== target.id && u.role === 'admin')) {
    throw new RuleError('The league needs a commissioner: make someone else commissioner first.');
  }
  await c.db.prepare(`UPDATE players SET name = ?2, avatar = ?3, email = ?4, role = ?5 WHERE id = ?1`).bind(id, name, avatar, email, role).run();
  return json({ success: true, user: { ...target, name, avatar, email, role } });
}

async function removeUser(c: Ctx, id: string) {
  requireAdmin(c);
  const target = player(c, id);
  if (target.id === c.me.id) throw new RuleError('You can’t remove yourself.');
  const s = c.league.seasonYear;
  // Drop them from this season only; past seasons keep their history.
  await c.db.batch([
    c.db.prepare(`DELETE FROM picks WHERE season = ?1 AND player_id = ?2`).bind(s, id),
    c.db.prepare(`DELETE FROM season_ou_picks WHERE season = ?1 AND player_id = ?2`).bind(s, id),
    c.db.prepare(`DELETE FROM ledger WHERE season = ?1 AND player_id = ?2`).bind(s, id),
    c.db.prepare(`DELETE FROM season_players WHERE season = ?1 AND player_id = ?2`).bind(s, id),
    c.db.prepare(`UPDATE players SET active = 0 WHERE id = ?1`).bind(id),
  ]);
  return json({ success: true, message: `${target.name} was removed from the league. Remove their email from the Access policy too.` });
}
