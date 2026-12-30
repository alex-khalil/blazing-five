-- Blazing 5 on Cloudflare D1: initial schema.
-- Replaces data/blazing5-league.json. One row per thing instead of one JSON blob,
-- and every table is scoped by season so rollover archives instead of deleting.
--
-- Weeks 1-18 are the regular season; that's all the league plays.

PRAGMA foreign_keys = ON;

-- Key/value settings: active_season, last_sync_at, sync_status.
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE seasons (
  year          INTEGER PRIMARY KEY,
  -- Money is set by the commissioner each season; NULL until set (no defaults).
  buy_in        INTEGER CHECK (buy_in >= 0),          -- whole dollars, per player
  bonus_amount  INTEGER CHECK (bonus_amount >= 0),    -- 6-0 bounty / 0-6 penalty, whole dollars
  current_week  INTEGER NOT NULL DEFAULT 1 CHECK (current_week BETWEEN 1 AND 18),
  is_started    INTEGER NOT NULL DEFAULT 0,
  ou_locked     INTEGER NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archive_json  TEXT,                                 -- frozen standings + champion at rollover
  archived_at   TEXT
);

-- People. Email is the identity Cloudflare Access hands us.
CREATE TABLE players (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
  avatar      TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Per-season enrollment: Blazing Week and buy-in reset every season.
CREATE TABLE season_players (
  season        INTEGER NOT NULL REFERENCES seasons(year),
  player_id     TEXT    NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  blazing_week  INTEGER CHECK (blazing_week BETWEEN 1 AND 18),
  buy_in_paid   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (season, player_id)
);

CREATE TABLE weeks (
  season              INTEGER NOT NULL REFERENCES seasons(year),
  week                INTEGER NOT NULL CHECK (week BETWEEN 1 AND 18),
  unlock_at           TEXT,                           -- optional override; else Thursday 6:00 AM ET
  force_unlocked      INTEGER NOT NULL DEFAULT 0,
  featured_picker_id  TEXT REFERENCES players(id) ON DELETE SET NULL,
  finalized           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (season, week)
);

-- Must-pick groups: "pick at least N of these games". A single featured game is
-- a group of one with N = 1; the sheet's Thanksgiving week is three groups
-- (Entrees 2, Sides 2, Desserts 1). Games point at their group by key.
CREATE TABLE pick_groups (
  season     INTEGER NOT NULL REFERENCES seasons(year),
  week       INTEGER NOT NULL CHECK (week BETWEEN 1 AND 18),
  group_key  TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  min_picks  INTEGER NOT NULL CHECK (min_picks BETWEEN 1 AND 5),
  sort       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (season, week, group_key)
);

CREATE TABLE games (
  id               TEXT PRIMARY KEY,
  season           INTEGER NOT NULL REFERENCES seasons(year),
  week             INTEGER NOT NULL CHECK (week BETWEEN 1 AND 18),
  home_name        TEXT NOT NULL,
  home_abbr        TEXT NOT NULL,
  home_logo        TEXT,
  home_record      TEXT,
  away_name        TEXT NOT NULL,
  away_abbr        TEXT NOT NULL,
  away_logo        TEXT,
  away_record      TEXT,
  home_spread      REAL,                              -- away spread is always -home_spread
  over_under       REAL,
  kickoff_at       TEXT NOT NULL,                     -- ISO 8601 UTC
  status           TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'in_progress', 'final')),
  home_score       INTEGER,
  away_score       INTEGER,
  clock_detail     TEXT,
  espn_id          TEXT,
  manual_override  INTEGER NOT NULL DEFAULT 0,        -- commissioner set the spread; sync won't touch it
  score_override   INTEGER NOT NULL DEFAULT 0,        -- commissioner set the score/status; sync won't touch them
  source           TEXT NOT NULL DEFAULT 'espn' CHECK (source IN ('espn', 'manual')), -- manual: commissioner-entered (e.g. CFP)
  pick_group       TEXT,                              -- key of the week's pick group this game is in, if any
  last_sync_at     TEXT
);
CREATE INDEX games_season_week ON games (season, week);
CREATE UNIQUE INDEX games_espn ON games (season, espn_id) WHERE espn_id IS NOT NULL;

CREATE TABLE picks (
  id             TEXT PRIMARY KEY,
  season         INTEGER NOT NULL REFERENCES seasons(year),
  week           INTEGER NOT NULL,
  player_id      TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  game_id        TEXT NOT NULL REFERENCES games(id),
  side           TEXT NOT NULL CHECK (side IN ('home', 'away')),
  team_name      TEXT NOT NULL,
  locked_spread  REAL NOT NULL,                       -- spread frozen at pick time
  is_lock        INTEGER NOT NULL DEFAULT 0,
  is_blazing     INTEGER NOT NULL DEFAULT 0,
  marked_lock    INTEGER NOT NULL DEFAULT 0,          -- the player's own Lock, restored if Blazing Week is cleared
  result         TEXT NOT NULL DEFAULT 'pending' CHECK (result IN ('pending', 'win', 'loss', 'push')),
  points         INTEGER NOT NULL DEFAULT 0,          -- stored after grading so standings is a cheap read
  submitted_at   TEXT NOT NULL,
  UNIQUE (player_id, game_id)
);
CREATE INDEX picks_season_week ON picks (season, week);
CREATE INDEX picks_game ON picks (game_id);

CREATE TABLE season_teams (
  season       INTEGER NOT NULL REFERENCES seasons(year),
  team_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  abbrev       TEXT NOT NULL,
  logo         TEXT,
  conference   TEXT,
  division     TEXT,
  win_line     REAL,              -- entered by the commissioner; fixed 2 days before the first kickoff
  wins         INTEGER NOT NULL DEFAULT 0,
  losses       INTEGER NOT NULL DEFAULT 0,
  ties         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (season, team_id)
);

CREATE TABLE season_ou_picks (
  id            TEXT PRIMARY KEY,
  season        INTEGER NOT NULL REFERENCES seasons(year),
  player_id     TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  team_id       TEXT NOT NULL,
  selection     TEXT NOT NULL CHECK (selection IN ('OVER', 'UNDER')),
  line          REAL NOT NULL,
  is_lock       INTEGER NOT NULL DEFAULT 0,
  result        TEXT NOT NULL DEFAULT 'pending' CHECK (result IN ('pending', 'win', 'loss', 'push')),
  points        INTEGER NOT NULL DEFAULT 0,
  submitted_at  TEXT NOT NULL,
  UNIQUE (season, player_id, team_id)
);

-- Money. Amounts are positive whole dollars; the type says which way it moves.
--   BUY_IN            player -> pot
--   PERFECT_BONUS     pot -> player   (6-0 week)
--   WINLESS_PENALTY   player -> pot   (0-6 week)
CREATE TABLE ledger (
  id           TEXT PRIMARY KEY,
  season       INTEGER NOT NULL REFERENCES seasons(year),
  player_id    TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  week         INTEGER,
  type         TEXT NOT NULL CHECK (type IN ('BUY_IN', 'PERFECT_BONUS', 'WINLESS_PENALTY')),
  amount       INTEGER NOT NULL CHECK (amount >= 0),
  description  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX ledger_season ON ledger (season);
-- One automatic bonus/penalty per player per week.
CREATE UNIQUE INDEX ledger_weekly_once ON ledger (season, player_id, week, type) WHERE week IS NOT NULL;
