// NFL teams as the league sheet names them, with ESPN's abbreviation, conference
// and division. Shared by the sheet import scripts.
const NFL = Object.fromEntries(
  `Cardinals ARI NFC West|Falcons ATL NFC South|Ravens BAL AFC North|Bills BUF AFC East|Panthers CAR NFC South|Bears CHI NFC North|Bengals CIN AFC North|Browns CLE AFC North|Cowboys DAL NFC East|Broncos DEN AFC West|Lions DET NFC North|Packers GB NFC North|Texans HOU AFC South|Colts IND AFC South|Jaguars JAX AFC South|Chiefs KC AFC West|Raiders LV AFC West|Chargers LAC AFC West|Rams LAR NFC West|Dolphins MIA AFC East|Vikings MIN NFC North|Patriots NE AFC East|Saints NO NFC South|Giants NYG NFC East|Jets NYJ AFC East|Eagles PHI NFC East|Steelers PIT AFC North|49ers SF NFC West|Seahawks SEA NFC West|Buccaneers TB NFC South|Titans TEN AFC South|Commanders WSH NFC East`
    .split('|')
    .map((s) => s.split(' '))
    .map(([nick, abbr, conf, div]) => [nick.toLowerCase(), { abbr, conf, div }]),
);
const TYPOS = { bucanneers: 'buccaneers' };

export function nflTeam(name) {
  const nick = name.trim().split(/\s+/).pop().toLowerCase();
  return NFL[TYPOS[nick] ?? nick] ?? null;
}

/** Both teams are NFL teams ("Boise St Broncos" vs "Texas Longhorns" is not). */
export const isNflGame = (a, b) => !!(nflTeam(a) && nflTeam(b));

export const cleanName = (s) =>
  s.trim().replace(/\s+/g, ' ').replace('Phialdelphia', 'Philadelphia').replace('Balitmore', 'Baltimore').replace('Bucanneers', 'Buccaneers');
