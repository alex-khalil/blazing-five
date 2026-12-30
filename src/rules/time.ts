// Pick-window timing: a week's picks open Thursday morning, Eastern time.
import type { Game, League } from './types';

const ET = 'America/New_York';

/** Picks open on this weekday (0 = Sunday, 4 = Thursday) at this hour, Eastern. */
export const UNLOCK_WEEKDAY = 4;
export const UNLOCK_HOUR_ET = 6;

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: ET,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  weekday: 'short',
});
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function etParts(d: Date): ZonedParts {
  const p: Record<string, string> = {};
  for (const { type, value } of partsFmt.formatToParts(d)) p[type] = value;
  return {
    year: +p.year,
    month: +p.month,
    day: +p.day,
    hour: +p.hour,
    minute: +p.minute,
    second: +p.second,
    weekday: WEEKDAYS.indexOf(p.weekday),
  };
}

/** The UTC instant of hour:00 Eastern on the given Eastern calendar date (DST-aware). */
export function etMidnight(year: number, month: number, day: number, hour = 0): Date {
  const guess = Date.UTC(year, month - 1, day, hour, 0, 0);
  // Offset of ET from UTC at roughly that moment, then correct once for DST edges.
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const p = etParts(new Date(ts));
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    ts = guess - (asUtc - ts);
  }
  return new Date(ts);
}

export function parseIso(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Thursday 6:00 AM ET on or before the week's earliest kickoff. */
export function weekUnlockTime(league: League, week: number): Date {
  const override = parseIso(league.weeklyConfigs[week]?.unlockTime);
  if (override) return override;

  let earliest: Date | null = null;
  for (const g of league.games) {
    if (g.week !== week) continue;
    const k = parseIso(g.kickoffTime);
    if (k && (!earliest || k < earliest)) earliest = k;
  }

  if (!earliest) {
    // No games loaded yet: stay closed until the schedule exists.
    return new Date(8.64e15);
  }

  const p = etParts(earliest);
  let daysBack = (p.weekday - UNLOCK_WEEKDAY + 7) % 7;
  // A Thursday game before the unlock hour (rare) opens the previous Thursday.
  if (daysBack === 0 && p.hour < UNLOCK_HOUR_ET) daysBack = 7;
  const local = new Date(Date.UTC(p.year, p.month - 1, p.day - daysBack));
  return etMidnight(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate(), UNLOCK_HOUR_ET);
}

export function isWeekUnlocked(league: League, week: number, now: Date): boolean {
  if (league.weeklyConfigs[week]?.forceUnlocked) return true;
  return now >= weekUnlockTime(league, week);
}

export function isGameStarted(game: Game | undefined, now: Date): boolean {
  if (!game) return false;
  if (game.status === 'in_progress' || game.status === 'final') return true;
  const k = parseIso(game.kickoffTime);
  return !!k && now >= k;
}

const longFmt = new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'long', month: 'long', day: 'numeric' });
const shortFmt = new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'short', month: 'short', day: 'numeric' });
const midFmt = new Intl.DateTimeFormat('en-US', { timeZone: ET, weekday: 'long', month: 'short', day: 'numeric' });

const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: ET, hour: 'numeric', minute: '2-digit' });
export const formatUnlock = {
  full: (d: Date) => `${longFmt.format(d)} at ${hourFmt.format(d)} ET`,
  short: (d: Date) => `${shortFmt.format(d)}, ${hourFmt.format(d)} ET`,
  game: (d: Date) => `${midFmt.format(d)} at ${hourFmt.format(d)} ET`,
};
