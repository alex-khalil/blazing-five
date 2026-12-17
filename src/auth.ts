// Cloudflare Access identity. Access sits in front of the whole site and sends a
// signed JWT in Cf-Access-Jwt-Assertion; we verify it against the team's public
// keys (RS256) and trust only the email inside it. The app never sees passwords.
import type { Env } from './env';

interface Jwk extends JsonWebKey {
  kid: string;
}

let certCache: { teamDomain: string; keys: Jwk[]; fetchedAt: number } | null = null;
const CERT_TTL_MS = 60 * 60 * 1000;

async function accessKeys(teamDomain: string, force = false): Promise<Jwk[]> {
  if (!force && certCache && certCache.teamDomain === teamDomain && Date.now() - certCache.fetchedAt < CERT_TTL_MS) {
    return certCache.keys;
  }
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  certCache = { teamDomain, keys, fetchedAt: Date.now() };
  return keys;
}

const b64urlBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

export async function verifyAccessJwt(token: string, env: Env, now = Date.now()): Promise<string> {
  const [h, p, sig] = token.split('.');
  if (!h || !p || !sig) throw new Error('Malformed Access token');
  const header = b64urlJson(h);
  const payload = b64urlJson(p);
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');

  let keys = await accessKeys(env.ACCESS_TEAM_DOMAIN!);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await accessKeys(env.ACCESS_TEAM_DOMAIN!, true); // keys rotate
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error('Unknown signing key');

  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('Bad token signature');

  const aud: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD!)) throw new Error('Token is for a different Access application');
  if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) throw new Error('Unexpected token issuer');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < now) throw new Error('Token expired');
  if (typeof payload.email !== 'string' || !payload.email) throw new Error('Token has no email');
  return payload.email.toLowerCase();
}

/**
 * Returns the caller's verified email.
 * Local `wrangler dev` has no Access in front of it, so DEV_USER_EMAIL (set only in
 * .dev.vars, never in wrangler.toml) is honoured for localhost requests only.
 */
export async function identify(req: Request, env: Env): Promise<string> {
  const host = new URL(req.url).hostname;
  if (env.DEV_USER_EMAIL && (host === 'localhost' || host === '127.0.0.1')) {
    return env.DEV_USER_EMAIL.toLowerCase();
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    throw new Error('Access is not configured (ACCESS_TEAM_DOMAIN / ACCESS_AUD).');
  }
  const token = req.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) throw new Error('Not signed in through Cloudflare Access');
  return verifyAccessJwt(token, env);
}
