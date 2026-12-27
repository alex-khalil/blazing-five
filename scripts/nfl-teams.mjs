// NFL teams as the league sheet names them, with ESPN's abbreviation, conference
// and division. Shared by the sheet import scripts.
const NFL = Object.fromEntries(
  `Arizona Cardinals ARI NFC West|Atlanta Falcons ATL NFC South|Baltimore Ravens BAL AFC North|Buffalo Bills BUF AFC East|Carolina Panthers CAR NFC South|Chicago Bears CHI NFC North|Cincinnati Bengals CIN AFC North|Cleveland Browns CLE AFC North|Dallas Cowboys DAL NFC East|Denver Broncos DEN AFC West|Detroit Lions DET NFC North|Green Bay Packers GB NFC North|Houston Texans HOU AFC South|Indianapolis Colts IND AFC South|Jacksonville Jaguars JAX AFC South|Kansas City Chiefs KC AFC West|Las Vegas Raiders LV AFC West|Los Angeles Chargers LAC AFC West|Los Angeles Rams LAR NFC West|Miami Dolphins MIA AFC East|Minnesota Vikings MIN NFC North|New England Patriots NE AFC East|New Orleans Saints NO NFC South|New York Giants NYG NFC East|New York Jets NYJ AFC East|Philadelphia Eagles PHI NFC East|Pittsburgh Steelers PIT AFC North|San Francisco 49ers SF NFC West|Seattle Seahawks SEA NFC West|Tampa Bay Buccaneers TB NFC South|Tennessee Titans TEN AFC South|Washington Commanders WSH NFC East`
    .split('|')
    .map((s) => s.split(' '))
    .map((w) => [w.slice(0, -3).join(' ').toLowerCase(), { abbr: w.at(-3), conf: w.at(-2), div: w.at(-1) }]),
);

/**
 * An NFL team by its full name ("Arizona Cardinals"). Matching the city too keeps
 * college teams that share a nickname ("Louisville Cardinals") out.
 */
export function nflTeam(name) {
  return NFL[cleanName(name).toLowerCase()] ?? null;
}

/** Both teams are NFL teams ("Boise St Broncos" vs "Texas Longhorns" is not). */
export const isNflGame = (a, b) => !!(nflTeam(a) && nflTeam(b));

export const cleanName = (s) =>
  s.trim().replace(/\s+/g, ' ').replace('Phialdelphia', 'Philadelphia').replace('Balitmore', 'Baltimore').replace('Bucanneers', 'Buccaneers');
