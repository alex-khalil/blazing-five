// Download ESPN data for the sheet import (scripts/import-sheet.mjs): the NFL
// regular-season scoreboards, plus ESPN's college scoreboard for each day the
// sheet has a college game (the day before and after too, as sheet dates slip).
//   node scripts/fetch-espn.mjs <season year> <snapshot dir> <out dir>
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNflGame } from './nfl-teams.mjs';

const [season, snapDir, outDir] = process.argv.slice(2);
if (!season || !snapDir || !outDir) {
  console.error('usage: node scripts/fetch-espn.mjs <season year> <snapshot dir> <out dir>');
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
async function save(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(join(outDir, file), await res.text());
  console.log(file);
}

for (let week = 1; week <= 18; week++) {
  await save(
    `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=2&week=${week}&dates=${season}`,
    `week-${String(week).padStart(2, '0')}.json`,
  );
}

const days = new Set();
for (const f of readdirSync(snapDir).filter((f) => /^week-\d+\.json$/.test(f))) {
  const rows = JSON.parse(readFileSync(join(snapDir, f), 'utf8'));
  rows.forEach((r, i) => {
    const m = /^(\d{1,2})\/(\d{1,2})/.exec(r[0] ?? '');
    const [a, b] = [rows[i - 2]?.[0], rows[i - 1]?.[0]];
    if (!m || !a || !b || isNflGame(a, b)) return;
    const year = +m[1] >= 8 ? +season : +season + 1;
    for (const d of [-1, 0, 1]) days.add(new Date(Date.UTC(year, +m[1] - 1, +m[2] + d)).toISOString().slice(0, 10).replace(/-/g, ''));
  });
}
for (const day of [...days].sort()) {
  await save(`https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?dates=${day}&groups=80&limit=300`, `cfb-${day}.json`);
}
