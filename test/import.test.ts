// Checks a season imported from the league sheet (scripts/import-sheet.mjs)
// against the sheet's own Master tab: every player's weekly record, Season O/U
// record, overall record and Lock record, graded by the app's rules.
// Opt-in: `npm run import:check` after `npm run import:build`.
import { existsSync, readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { regradeLeague, scoredPicks } from '../src/rules/grading';
import { computeStandings } from '../src/rules/standings';
import type { League } from '../src/rules/types';

const FILE = new URL('../.wrangler/import/league.json', import.meta.url);
// Known sheet tally errors (the app's grading is right): data/import/<season>/corrections.json sheetErrors.diffs
const CORRECTIONS = new URL('../data/import/2026-27/corrections.json', import.meta.url);
const known: string[] = existsSync(CORRECTIONS) ? (JSON.parse(readFileSync(CORRECTIONS, 'utf8')).sheetErrors?.diffs ?? []) : [];
/** Unexpected differences, plus any listed sheet error that no longer shows up (so the list stays current). */
const unexplained = (diffs: string[], scope: (d: string) => boolean) => [
  ...diffs.filter((d) => !known.includes(d)),
  ...known.filter(scope).filter((k) => !diffs.includes(k)).map((k) => `listed sheet error not seen: ${k}`),
];
const run = !!process.env.IMPORT_CHECK && existsSync(FILE);

if (!run) describe.skip('imported season matches the sheet (run npm run import:check)', () => it.skip('not run', () => {}));
else describe('imported season matches the sheet', () => {
  const { league, master, lastGraded } = JSON.parse(readFileSync(FILE, 'utf8')) as { league: League; master: string[][]; lastGraded: number };
  // Just after the last graded week, so its missed picks count.
  const now = new Date(Math.max(...league.games.filter((g) => g.week === lastGraded).map((g) => Date.parse(g.kickoffTime))) + 6 * 3600e3);
  regradeLeague(league);
  const scored = scoredPicks(league, now);
  const names = master[0].slice(1).map((n) => n.trim());
  const sheetRow = (label: string) => master.find((r) => r[0]?.trim().toLowerCase().startsWith(label.toLowerCase())) ?? [];
  const units = (xs: { pointsAwarded: number }[]) =>
    `${xs.reduce((s, p) => s + Math.max(0, p.pointsAwarded), 0)}-${xs.reduce((s, p) => s + Math.max(0, -p.pointsAwarded), 0)}`;
  const userId = (name: string) => league.users.find((u) => u.name === name)!.id;

  it('weekly records', () => {
    const diffs: string[] = [];
    for (let w = 1; w <= lastGraded; w++) {
      const r = sheetRow(`Week ${w}`);
      names.forEach((name, i) => {
        const mine = scored.filter((p) => p.userId === userId(name) && p.week === w);
        const pending = mine.filter((p) => p.result === 'pending').length;
        const got = units(mine) + (pending ? ` (+${pending} ungraded)` : '');
        if ((r[i + 1] ?? '').trim() !== got) diffs.push(`week ${w} ${name}: sheet ${r[i + 1]} app ${got}`);
      });
    }
    expect(unexplained(diffs, (k) => k.startsWith('week '))).toEqual([]);
  });

  it('Season O/U records', () => {
    const r = sheetRow('Over/Unders');
    const diffs = names.flatMap((name, i) => {
      const got = units(league.seasonPicks.filter((p) => p.userId === userId(name)));
      return (r[i + 1] ?? '').trim() === got ? [] : [`${name}: sheet ${r[i + 1]} app ${got}`];
    });
    expect(diffs).toEqual([]);
  });

  it('overall, plus/minus and Lock records', () => {
    const standings = computeStandings(league, now);
    const [overall, pm, lock] = [sheetRow('Overall Record'), sheetRow('Plus/Minus'), sheetRow('LOCK Record')];
    const diffs = names.flatMap((name, i) => {
      const s = standings.find((x) => x.userName === name)!;
      const out: string[] = [];
      if (overall[i + 1]?.trim() !== `${s.wins}-${s.losses}`) out.push(`${name} overall: sheet ${overall[i + 1]} app ${s.wins}-${s.losses}`);
      if (Number(pm[i + 1]) !== s.points) out.push(`${name} +/-: sheet ${pm[i + 1]} app ${s.points}`);
      if (lock[i + 1]?.trim() !== `${s.lockWins}-${s.lockLosses}`) out.push(`${name} Lock: sheet ${lock[i + 1]} app ${s.lockWins}-${s.lockLosses}`);
      return out;
    });
    expect(unexplained(diffs, (k) => / (overall|\+\/-|Lock): /.test(k))).toEqual([]);
  });
});
