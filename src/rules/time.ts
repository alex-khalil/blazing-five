// Pick-window timing: weeks open at Tuesday 00:00 America/New_York.
import type { Game, League } from './types';

const ET = 'America/New_York';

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

/** The UTC instant of 00:00 Eastern on the given Eastern calendar date (DST-aware). */
export function etMidnight(year: number, month: number, day: number): Date {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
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

/** Tuesday 00:00 ET of the week containing the week's earliest kickoff. */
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
    // Same fallback as the prototype: Sept 1 ET plus (week - 1) weeks.
    const base = etMidnight(league.seasonYear, 9, 1);
    return new Date(base.getTime() + (week - 1) * 7 * 86_400_000);
  }

  const p = etParts(earliest);
  const daysBackToTuesday = (p.weekday - 2 + 7) % 7;
  const local = new Date(Date.UTC(p.year, p.month - 1, p.day - daysBackToTuesday));
  return etMidnight(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate());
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

export const formatUnlock = {
  full: (d: Date) => `${longFmt.format(d)} at 12:00 AM ET`,
  short: (d: Date) => `${shortFmt.format(d)}, 12:00 AM ET`,
  game: (d: Date) => `${midFmt.format(d)} at 12:00 AM ET`,
};
