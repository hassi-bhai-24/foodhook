import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import {
  getOrCreateSetting,
  getUserById,
  migrateGuestChatsToUser,
  upsertGoogleUser,
  type DbUser,
} from './db.ts';

const COOKIE_NAME = 'fl_session';
const STATE_COOKIE_NAME = 'fl_oauth_state';
const SESSION_TTL_MS = 30 * 86400_000;

let cachedSessionSecret: string | null = null;

function getSessionSecret(): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret) return envSecret;
  if (cachedSessionSecret) return cachedSessionSecret;
  cachedSessionSecret = getOrCreateSetting('session_secret', () => crypto.randomBytes(32).toString('hex'));
  return cachedSessionSecret;
}

interface SessionPayload {
  uid: string;
  exp: number;
}

interface StatePayload {
  nonce: string;
  sid: string;
  origin: string;
  exp: number;
}

function signData(payloadB64: string): string {
  return crypto.createHmac('sha256', getSessionSecret()).update(payloadB64).digest('base64url');
}

function encodeToken(obj: object): string {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64}.${signData(b64)}`;
}

function decodeToken<T>(token: string | undefined): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [b64, sig] = parts;
  const expected = signData(b64);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as T & { exp?: number };
    if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  const appUrl = process.env.APP_URL || '';
  return (
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    appUrl.startsWith('https://')
  );
}

function setAuthCookie(req: Request, res: Response, name: string, value: string, maxAgeMs: number): void {
  const maxAgeSec = Math.max(0, Math.floor(maxAgeMs / 1000));
  const https = isHttpsRequest(req);
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    attrs.push('Secure', 'Partitioned');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

export function isGoogleAuthConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

export function getAuthenticatedUser(req: Request): DbUser | null {
  const cookies = parseCookies(req);
  const payload = decodeToken<SessionPayload>(cookies[COOKIE_NAME]);
  if (!payload?.uid) return null;
  return getUserById(payload.uid);
}

function getBaseUrl(req: Request): string {
  const envUrl = process.env.APP_URL?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function resolveTrustedOrigin(req: Request): string {
  const fallbackOrigin = new URL(getBaseUrl(req)).origin;
  const candidate = req.headers.origin || req.headers.referer;
  if (!candidate || typeof candidate !== 'string') return fallbackOrigin;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallbackOrigin;
    const reqHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '').split(',')[0].trim();
    if (
      parsed.origin === fallbackOrigin ||
      (reqHost && parsed.host === reqHost) ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'food-hook.ai.studio'
    ) {
      return parsed.origin;
    }
  } catch {
    return fallbackOrigin;
  }
  return fallbackOrigin;
}

export function handleAuthSession(req: Request, res: Response): void {
  const user = getAuthenticatedUser(req);
  if (!user) {
    res.json({ user: null });
    return;
  }
  res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      provider: user.provider,
    },
  });
}

export function handleAuthLogout(req: Request, res: Response): void {
  setAuthCookie(req, res, COOKIE_NAME, '', 0);
  res.json({ ok: true });
}

export function handleAuthLogin(req: Request, res: Response): void {
  if (!isGoogleAuthConfigured()) {
    res.status(503).json({ error: 'Google login is not set up yet.' });
    return;
  }

  const guestSid = typeof req.query.sid === 'string' ? req.query.sid.slice(0, 64) : '';
  const stateObj: StatePayload = {
    nonce: crypto.randomBytes(16).toString('hex'),
    sid: guestSid,
    origin: resolveTrustedOrigin(req),
    exp: Date.now() + 10 * 60_000,
  };
  const stateToken = encodeToken(stateObj);
  setAuthCookie(req, res, STATE_COOKIE_NAME, stateToken, 10 * 60_000);

  const redirectUri = `${getBaseUrl(req)}/api/auth/callback`;
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: stateObj.nonce,
    prompt: 'select_account',
  });
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  if (req.query.format === 'json') {
    res.json({ url: authUrl });
    return;
  }
  res.redirect(authUrl);
}

export async function handleAuthCallback(req: Request, res: Response): Promise<void> {
  if (!isGoogleAuthConfigured()) {
    res.status(503).json({ error: 'Google login is not set up yet.' });
    return;
  }

  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  const cookies = parseCookies(req);
  const statePayload = decodeToken<StatePayload>(cookies[STATE_COOKIE_NAME]);

  if (!code || !statePayload || !stateParam || statePayload.nonce !== stateParam) {
    res.status(400).send(
      '<html><body><p>Sign-in expired or invalid. Please close this window and try again.</p></body></html>'
    );
    return;
  }

  try {
    const redirectUri = `${getBaseUrl(req)}/api/auth/callback`;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      throw new Error('Token exchange failed');
    }
    const tokenData = (await tokenRes.json()) as { access_token?: string };
    if (!tokenData.access_token) {
      throw new Error('Missing access token');
    }

    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userRes.ok) {
      throw new Error('Failed to fetch user info');
    }
    const profile = (await userRes.json()) as { email?: string; name?: string; email_verified?: boolean };
    if (!profile.email) {
      throw new Error('Google account email unavailable');
    }

    const user = upsertGoogleUser(profile.email, profile.name || profile.email);
    if (statePayload.sid) {
      migrateGuestChatsToUser(statePayload.sid, user.id);
    }

    const sessionToken = encodeToken({ uid: user.id, exp: Date.now() + SESSION_TTL_MS });
    setAuthCookie(req, res, COOKIE_NAME, sessionToken, SESSION_TTL_MS);
    setAuthCookie(req, res, STATE_COOKIE_NAME, '', 0);

    const targetOrigin = statePayload.origin || new URL(getBaseUrl(req)).origin;

    res.send(`<!DOCTYPE html>
<html>
<body>
<script>
  if (window.opener) {
    window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS' }, ${JSON.stringify(targetOrigin)});
    window.close();
  } else {
    window.location.href = '/';
  }
</script>
<p>Signed in to Food Hook. You can close this window.</p>
</body>
</html>`);
  } catch {
    res.status(500).send(
      '<html><body><p>Could not finish Google sign-in. Please close this window and try again.</p></body></html>'
    );
  }
}
