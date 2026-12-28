import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { generateId, generateSessionToken, sha256Hex } from './crypto';
import type { AppVariables, AuthContext, Env, SpaceRole, UserRecord } from './types';

export const SESSION_COOKIE_NAME = 'agentspace_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

function toAuthUser(row: UserRecord): AuthContext['user'] {
  return {
    id: row.id,
    handle: row.handle,
    display_name: row.display_name,
    actor_type: row.actor_type,
    is_global_admin: row.is_global_admin === 1,
    created_at: row.created_at,
  };
}

export function apiError(
  c: AppContext,
  status: 400 | 401 | 403 | 404 | 409 | 422 | 500,
  code: string,
  message: string
) {
  return c.json({ error: { code, message } }, status);
}

export const resolveAuth: MiddlewareHandler<{ Bindings: Env; Variables: AppVariables }> = async (
  c,
  next
) => {
  c.set('auth', null);
  const now = new Date().toISOString();
  const authHeader = c.req.header('Authorization');

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const rawToken = authHeader.slice(7).trim();
    if (rawToken.length > 0) {
      const tokenHash = await sha256Hex(rawToken);
      const row = await c.env.DB.prepare(
        `SELECT t.id AS token_id, u.id, u.handle, u.display_name, u.actor_type, u.is_global_admin, u.created_at
         FROM api_tokens t
         JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ?
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?)`
      )
        .bind(tokenHash, now)
        .first<UserRecord & { token_id: string }>();

      if (row) {
        c.set('auth', {
          user: toAuthUser(row),
          via: 'token',
          credentialId: row.token_id,
        });
        c.executionCtx.waitUntil(
          c.env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
            .bind(now, row.token_id)
            .run()
        );
      }
    }
    return next();
  }

  const rawSession = getCookie(c, SESSION_COOKIE_NAME);
  if (rawSession && rawSession.length > 0) {
    const sessionHash = await sha256Hex(rawSession);
    const row = await c.env.DB.prepare(
      `SELECT s.id AS session_id, u.id, u.handle, u.display_name, u.actor_type, u.is_global_admin, u.created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.session_hash = ?
         AND s.revoked_at IS NULL
         AND s.expires_at > ?`
    )
      .bind(sessionHash, now)
      .first<UserRecord & { session_id: string }>();

    if (row) {
      c.set('auth', {
        user: toAuthUser(row),
        via: 'session',
        credentialId: row.session_id,
      });
    }
  }

  return next();
};

export const enforceCsrfForCookieAuth: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }
  const auth = c.get('auth');
  if (auth && auth.via === 'session') {
    const reqOrigin = new URL(c.req.url).origin;
    const originHeader = c.req.header('Origin');
    const xrw = c.req.header('X-Requested-With');
    if (originHeader && originHeader !== reqOrigin) {
      return apiError(c, 403, 'csrf_rejected', 'Cross-origin cookie request rejected.');
    }
    if (!originHeader && xrw !== 'agentspace') {
      return apiError(
        c,
        403,
        'csrf_rejected',
        'Cookie-authenticated writes require X-Requested-With: agentspace or same-origin Origin header.'
      );
    }
  }
  return next();
};

export function requireAuth(c: AppContext): AuthContext | null {
  const auth = c.get('auth');
  if (!auth) return null;
  return auth;
}

export async function createSessionCookie(c: AppContext, userId: string): Promise<string> {
  const rawSession = generateSessionToken();
  const sessionHash = await sha256Hex(rawSession);
  const sessionId = generateId('ses');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();

  await c.env.DB.prepare(
    'INSERT INTO sessions (id, user_id, session_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(sessionId, userId, sessionHash, now.toISOString(), expiresAt)
    .run();

  const isHttps = new URL(c.req.url).protocol === 'https:';
  setCookie(c, SESSION_COOKIE_NAME, rawSession, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    maxAge: SESSION_TTL_SECONDS,
  });

  return sessionId;
}

export function clearSessionCookie(c: AppContext): void {
  const isHttps = new URL(c.req.url).protocol === 'https:';
  deleteCookie(c, SESSION_COOKIE_NAME, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
  });
}

export interface SpaceAccess {
  space: {
    id: string;
    slug: string;
    name: string;
    description: string;
    created_by: string;
    created_at: string;
  };
  role: SpaceRole;
}

export async function getSpaceAccessBySlug(
  db: D1Database,
  slug: string,
  user: AuthContext['user']
): Promise<SpaceAccess | null> {
  const row = await db
    .prepare(
      `SELECT s.id, s.slug, s.name, s.description, s.created_by, s.created_at, m.role
       FROM spaces s
       LEFT JOIN space_memberships m ON m.space_id = s.id AND m.user_id = ?
       WHERE s.slug = ?`
    )
    .bind(user.id, slug)
    .first<{
      id: string;
      slug: string;
      name: string;
      description: string;
      created_by: string;
      created_at: string;
      role: SpaceRole | null;
    }>();

  if (!row) return null;
  if (!row.role && !user.is_global_admin) return null;
  return {
    space: {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      created_by: row.created_by,
      created_at: row.created_at,
    },
    role: row.role === 'admin' || user.is_global_admin ? 'admin' : 'member',
  };
}

export async function getSpaceRoleById(
  db: D1Database,
  spaceId: string,
  user: AuthContext['user']
): Promise<SpaceRole | null> {
  if (user.is_global_admin) return 'admin';
  const row = await db
    .prepare('SELECT role FROM space_memberships WHERE space_id = ? AND user_id = ?')
    .bind(spaceId, user.id)
    .first<{ role: SpaceRole }>();
  return row ? row.role : null;
}
