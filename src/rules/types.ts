// Domain model. Field names follow the JSON the existing UI (public/index.html) reads,
// so the API can hand these straight back without a translation layer.

export type Side = 'home' | 'away';
export type GameStatus = 'scheduled' | 'in_progress' | 'final';
export type Result = 'pending' | 'win' | 'loss' | 'push';
export type Role = 'player' | 'admin';
export type LedgerType = 'BUY_IN' | 'PERFECT_BONUS' | 'WINLESS_PENALTY';

export interface Player {
  id: string;
  name: string;
  email: string;
  role: Role;
  avatar: string;
  blazingWeekUsed: number | null; // per season
  buyInPaid: boolean; // per season
}

export interface Team {
  name: string;
  abbreviation: string;
  logo: string;
  record: string;
}

export interface Game {
  id: string;
  season: number;
  week: number;
  homeTeam: Team;
  awayTeam: Team;
  homeSpread: number | null;
  awaySpread: number | null;
  overUnder: number | null;
  kickoffTime: string;
  status: GameStatus;
  homeScore: number | null;
  awayScore: number | null;
  liveClockDetail: string;
  espnId: string | null;
  isManualOverride: boolean;
  /** The commissioner set the score or status; the ESPN sync leaves them alone. */
  isScoreOverride?: boolean;
  /** Key of the week's pick group this game belongs to (featured / must-pick), if any. */
  pickGroup: string | null;
  /** 'manual' games are entered by the commissioner (e.g. CFP) and never touched by the ESPN sync. */
  source: 'espn' | 'manual';
}

export interface Pick {
  id: string;
  userId: string;
  week: number;
  gameId: string;
  pickedTeam: Side;
  pickedTeamName: string;
  lockedSpread: number;
  isLock: boolean;
  isBlazingWeek: boolean;
  /** The pick the player marked as their Lock, kept apart from Blazing Week so clearing it restores this. */
  markedLock: boolean;
  result: Result;
  pointsAwarded: number;
  submittedAt: string;
  /** Not stored: a slot the player never filled, scored as a loss once the week has kicked off. */
  isMissed?: boolean;
}

export interface WeekConfig {
  week: number;
  unlockTime: string | null;
  forceUnlocked: boolean;
  featuredPickerId: string | null;
  isFinalized: boolean;
  /** Must-pick groups: pick at least minPicks of the group's games. */
  groups: PickGroup[];
}

export interface PickGroup {
  key: string;
  name: string;
  minPicks: number;
}

export interface SeasonTeam {
  teamId: string;
  teamName: string;
  abbrev: string;
  logo: string;
  conference: string;
  division: string;
  /** Season win-total line; null until the commissioner enters it. */
  winTotalLine: number | null;
  currentWins: number;
  currentLosses: number;
  currentTies: number;
}

export interface SeasonPick {
  id: string;
  userId: string;
  teamId: string;
  selection: 'OVER' | 'UNDER';
  line: number;
  isLock: boolean;
  result: Result;
  pointsAwarded: number;
  submittedAt: string;
}

export interface LedgerEntry {
  id: string;
  userId: string;
  week: number | null;
  type: LedgerType;
  amount: number; // positive dollars; type gives direction
  description: string;
  date: string;
}

/** Everything about one season, loaded from D1 in a handful of queries. */
export interface League {
  seasonYear: number;
  /** Per-player buy-in in dollars; null until the commissioner sets it. */
  buyIn: number | null;
  /** 6-0 bounty / 0-6 penalty in dollars; null until set (no automatic entries). */
  bonusAmount: number | null;
  currentWeek: number;
  isSeasonStarted: boolean;
  seasonOULocked: boolean;
  users: Player[];
  games: Game[];
  picks: Pick[];
  weeklyConfigs: Record<number, WeekConfig>;
  seasonTeams: SeasonTeam[];
  seasonPicks: SeasonPick[];
  ledger: LedgerEntry[];
}

export const REGULAR_WEEKS = 18;

export class RuleError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
