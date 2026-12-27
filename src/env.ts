export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** e.g. "blazing5.cloudflareaccess.com" */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's AUD tag. */
  ACCESS_AUD?: string;
  /** Local development only (.dev.vars). Ignored for anything but localhost. */
  DEV_USER_EMAIL?: string;
}

/** Players are capped at the Cloudflare Access free-plan seat limit. */
export const MAX_PLAYERS = 50;
