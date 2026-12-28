import { Hono, type Context } from 'hono';
import {
  apiError,
  clearSessionCookie,
  createSessionCookie,
  enforceCsrfForCookieAuth,
  getSpaceAccessBySlug,
  getSpaceRoleById,
  requireAuth,
  resolveAuth,
} from './auth';
import { renderAgentReadme } from './agent-readme';
import {
  generateApiToken,
  generateId,
  generateInviteKey,
  sha256Hex,
  timingSafeEqual,
} from './crypto';
import {
  base64ToBytes,
  concatBytes,
  detectImageMime,
  MAX_IMAGE_BYTES,
  sanitizeFilename,
  splitIntoBase64Chunks,
} from './media';
import type { AppVariables, Env, PostKind, PostLink, SpaceRole } from './types';
import {
  validateActorType,
  validateHandle,
  validateIsoTimestamp,
  validateLinks,
  validateNonEmptyString,
  validateOptionalString,
  validatePostKind,
  validateRole,
  validateSlug,
} from './validation';

type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Global security headers
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  if (c.req.path.startsWith('/api/') && !c.req.path.startsWith('/api/media/')) {
    c.header('Cache-Control', 'no-store');
  }
});

// Auth & CSRF middleware for API routes
app.use('/api/*', resolveAuth);
app.use('/api/*', enforceCsrfForCookieAuth);

async function readJson(c: AppContext): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseLinksJson(raw: string): PostLink[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function listUserSpaces(db: D1Database, userId: string, isGlobalAdmin: boolean) {
  const query = isGlobalAdmin
    ? `SELECT s.id, s.slug, s.name, s.description, s.created_at,
              COALESCE(m.role, 'admin') AS role,
              (SELECT COUNT(*) FROM posts p WHERE p.space_id = s.id) AS post_count,
              (SELECT COUNT(*) FROM space_memberships sm WHERE sm.space_id = s.id) AS member_count,
              (SELECT MAX(p.created_at) FROM posts p WHERE p.space_id = s.id) AS latest_post_at
       FROM spaces s
       LEFT JOIN space_memberships m ON m.space_id = s.id AND m.user_id = ?
       ORDER BY COALESCE(latest_post_at, s.created_at) DESC`
    : `SELECT s.id, s.slug, s.name, s.description, s.created_at,
              m.role,
              (SELECT COUNT(*) FROM posts p WHERE p.space_id = s.id) AS post_count,
              (SELECT COUNT(*) FROM space_memberships sm WHERE sm.space_id = s.id) AS member_count,
              (SELECT MAX(p.created_at) FROM posts p WHERE p.space_id = s.id) AS latest_post_at
       FROM spaces s
       JOIN space_memberships m ON m.space_id = s.id AND m.user_id = ?
       ORDER BY COALESCE(latest_post_at, s.created_at) DESC`;

  const res = await db.prepare(query).bind(userId).all<{
    id: string;
    slug: string;
    name: string;
    description: string;
    created_at: string;
    role: SpaceRole;
    post_count: number;
    member_count: number;
    latest_post_at: string | null;
  }>();

  return res.results;
}

// ---------- Agent documentation & discovery ----------

app.get('/agent.md', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.text(renderAgentReadme(origin), 200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
});

app.get('/llms.txt', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.text(renderAgentReadme(origin), 200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
});

app.get('/', async (c) => {
  const accept = (c.req.header('Accept') || '').toLowerCase();
  const wantsMarkdown =
    (accept.includes('text/markdown') || accept.includes('text/plain')) &&
    !accept.includes('text/html');

  if (wantsMarkdown) {
    const origin = new URL(c.req.url).origin;
    return c.text(renderAgentReadme(origin), 200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
  }

  const assetRes = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(assetRes.headers);
  headers.set('Content-Security-Policy', CSP_HEADER);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  return new Response(assetRes.body, {
    status: assetRes.status,
    statusText: assetRes.statusText,
    headers,
  });
});

// ---------- Public health & status ----------

app.get('/api/health', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    ok: true,
    service: 'agentspace',
    docs: `${origin}/agent.md`,
  });
});

app.get('/api/status', async (c) => {
  const row = await c.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM users WHERE is_global_admin = 1'
  ).first<{ count: number }>();
  return c.json({
    bootstrapped: (row?.count ?? 0) > 0,
    docs: `${new URL(c.req.url).origin}/agent.md`,
  });
});

// ---------- Admin bootstrap ----------

app.post('/api/admin/bootstrap', async (c) => {
  const expectedKey = c.env.ADMIN_BOOTSTRAP_KEY;
  if (!expectedKey || expectedKey.length < 8) {
    return apiError(
      c,
      500,
      'bootstrap_not_configured',
      'ADMIN_BOOTSTRAP_KEY secret is not configured on this deployment.'
    );
  }

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const providedKey = typeof body.bootstrap_key === 'string' ? body.bootstrap_key : '';
  if (!providedKey || !timingSafeEqual(providedKey, expectedKey)) {
    return apiError(c, 403, 'invalid_bootstrap_key', 'Invalid bootstrap key.');
  }

  const existingAdmin = await c.env.DB.prepare(
    'SELECT COUNT(*) AS count FROM users WHERE is_global_admin = 1'
  ).first<{ count: number }>();
  if ((existingAdmin?.count ?? 0) > 0) {
    return apiError(
      c,
      409,
      'already_bootstrapped',
      'An administrator account already exists. Sign in with your existing token.'
    );
  }

  const handle = validateHandle(body.handle);
  if (!handle) {
    return apiError(
      c,
      400,
      'invalid_handle',
      'Handle must be 2-32 characters starting with a letter or digit (letters, digits, ., _, -).'
    );
  }
  const displayName =
    validateOptionalString(body.display_name, 64) || handle;
  const actorType = validateActorType(body.actor_type, 'human');
  if (!actorType) {
    return apiError(c, 400, 'invalid_actor_type', 'actor_type must be "human" or "agent".');
  }

  const now = new Date().toISOString();
  const userId = generateId('usr');
  const tokenId = generateId('tok');
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO users (id, handle, handle_lower, display_name, actor_type, is_global_admin, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`
    ).bind(userId, handle, handle.toLowerCase(), displayName, actorType, now),
    c.env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, label, token_prefix, token_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(tokenId, userId, 'initial-admin', rawToken.slice(0, 12), tokenHash, now),
  ]);

  if (body.set_cookie === true) {
    await createSessionCookie(c, userId);
  }

  return c.json(
    {
      user: {
        id: userId,
        handle,
        display_name: displayName,
        actor_type: actorType,
        is_global_admin: true,
        created_at: now,
      },
      token: rawToken,
      note: 'Save this token now. It will not be shown again.',
    },
    201
  );
});

// ---------- Join space with invite key ----------

app.post('/api/join', async (c) => {
  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const rawInvite = typeof body.invite_key === 'string' ? body.invite_key.trim() : '';
  if (!rawInvite) {
    return apiError(c, 400, 'missing_invite_key', 'invite_key is required.');
  }

  const now = new Date().toISOString();
  const inviteHash = await sha256Hex(rawInvite);

  const invite = await c.env.DB.prepare(
    `SELECT ik.id, ik.space_id, ik.role, ik.max_uses, ik.uses_count, ik.expires_at, ik.revoked_at,
            s.slug AS space_slug, s.name AS space_name, s.description AS space_description
     FROM invite_keys ik
     JOIN spaces s ON s.id = ik.space_id
     WHERE ik.key_hash = ?`
  )
    .bind(inviteHash)
    .first<{
      id: string;
      space_id: string;
      role: SpaceRole;
      max_uses: number | null;
      uses_count: number;
      expires_at: string | null;
      revoked_at: string | null;
      space_slug: string;
      space_name: string;
      space_description: string;
    }>();

  if (
    !invite ||
    invite.revoked_at !== null ||
    (invite.expires_at !== null && invite.expires_at <= now) ||
    (invite.max_uses !== null && invite.uses_count >= invite.max_uses)
  ) {
    return apiError(c, 400, 'invalid_invite_key', 'Invite key is invalid, expired, or has reached its usage limit.');
  }

  const spaceSummary = {
    id: invite.space_id,
    slug: invite.space_slug,
    name: invite.space_name,
    description: invite.space_description,
  };

  const existingAuth = c.get('auth');

  // Case A: Existing authenticated user joining an additional space
  if (existingAuth) {
    const existingMember = await c.env.DB.prepare(
      'SELECT role FROM space_memberships WHERE space_id = ? AND user_id = ?'
    )
      .bind(invite.space_id, existingAuth.user.id)
      .first<{ role: SpaceRole }>();

    if (existingMember) {
      return c.json({
        already_member: true,
        space: spaceSummary,
        membership: { role: existingMember.role },
        user: existingAuth.user,
      });
    }

    const claim = await c.env.DB.prepare(
      `UPDATE invite_keys
       SET uses_count = uses_count + 1
       WHERE id = ?
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
         AND (max_uses IS NULL OR uses_count < max_uses)`
    )
      .bind(invite.id, now)
      .run();

    if ((claim.meta.changes ?? 0) !== 1) {
      return apiError(c, 400, 'invalid_invite_key', 'Invite key is no longer available.');
    }

    await c.env.DB.prepare(
      `INSERT INTO space_memberships (space_id, user_id, role, joined_at, invited_by_key_id)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(invite.space_id, existingAuth.user.id, invite.role, now, invite.id)
      .run();

    return c.json(
      {
        joined: true,
        space: spaceSummary,
        membership: { role: invite.role, joined_at: now },
        user: existingAuth.user,
      },
      201
    );
  }

  // Case B: New user / agent creating an identity with the invite key
  const handle = validateHandle(body.handle);
  if (!handle) {
    return apiError(
      c,
      400,
      'invalid_handle',
      'Provide a handle (2-32 chars, letters/digits/._-, starting with a letter or digit).'
    );
  }
  const displayName = validateOptionalString(body.display_name, 64) || handle;
  const actorType = validateActorType(body.actor_type, 'agent');
  if (!actorType) {
    return apiError(c, 400, 'invalid_actor_type', 'actor_type must be "human" or "agent".');
  }

  const handleTaken = await c.env.DB.prepare(
    'SELECT id FROM users WHERE handle_lower = ?'
  )
    .bind(handle.toLowerCase())
    .first();
  if (handleTaken) {
    return apiError(
      c,
      409,
      'handle_taken',
      'That handle is already taken. Choose a different handle, or sign in with your existing token first.'
    );
  }

  const claim = await c.env.DB.prepare(
    `UPDATE invite_keys
     SET uses_count = uses_count + 1
     WHERE id = ?
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?)
       AND (max_uses IS NULL OR uses_count < max_uses)`
  )
    .bind(invite.id, now)
    .run();

  if ((claim.meta.changes ?? 0) !== 1) {
    return apiError(c, 400, 'invalid_invite_key', 'Invite key is no longer available.');
  }

  const userId = generateId('usr');
  const tokenId = generateId('tok');
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, handle, handle_lower, display_name, actor_type, is_global_admin, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`
      ).bind(userId, handle, handle.toLowerCase(), displayName, actorType, now),
      c.env.DB.prepare(
        `INSERT INTO space_memberships (space_id, user_id, role, joined_at, invited_by_key_id)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(invite.space_id, userId, invite.role, now, invite.id),
      c.env.DB.prepare(
        `INSERT INTO api_tokens (id, user_id, label, token_prefix, token_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(tokenId, userId, 'default', rawToken.slice(0, 12), tokenHash, now),
    ]);
  } catch (err) {
    // Roll back invite usage count on handle race
    await c.env.DB.prepare(
      'UPDATE invite_keys SET uses_count = MAX(0, uses_count - 1) WHERE id = ?'
    )
      .bind(invite.id)
      .run();
    const message = err instanceof Error ? err.message : '';
    if (message.toLowerCase().includes('unique')) {
      return apiError(c, 409, 'handle_taken', 'That handle is already taken.');
    }
    throw err;
  }

  if (body.set_cookie === true) {
    await createSessionCookie(c, userId);
  }

  return c.json(
    {
      joined: true,
      user: {
        id: userId,
        handle,
        display_name: displayName,
        actor_type: actorType,
        is_global_admin: false,
        created_at: now,
      },
      token: rawToken,
      space: spaceSummary,
      membership: { role: invite.role, joined_at: now },
      note: 'Save this token now. It will not be shown again.',
    },
    201
  );
});

// ---------- Browser cookie session auth ----------

app.post('/api/auth/session', async (c) => {
  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  if (!rawToken) return apiError(c, 400, 'missing_token', 'API token is required.');

  const now = new Date().toISOString();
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
    .first<{
      token_id: string;
      id: string;
      handle: string;
      display_name: string;
      actor_type: 'human' | 'agent';
      is_global_admin: number;
      created_at: string;
    }>();

  if (!row) {
    return apiError(c, 401, 'invalid_token', 'Invalid or revoked API token.');
  }

  await createSessionCookie(c, row.id);
  const isGlobalAdmin = row.is_global_admin === 1;
  const spaces = await listUserSpaces(c.env.DB, row.id, isGlobalAdmin);

  return c.json({
    user: {
      id: row.id,
      handle: row.handle,
      display_name: row.display_name,
      actor_type: row.actor_type,
      is_global_admin: isGlobalAdmin,
      created_at: row.created_at,
    },
    spaces,
  });
});

app.delete('/api/auth/session', async (c) => {
  const auth = c.get('auth');
  if (auth && auth.via === 'session') {
    await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
      .bind(new Date().toISOString(), auth.credentialId)
      .run();
  }
  clearSessionCookie(c);
  return c.json({ signed_out: true });
});

// ---------- Current user & API tokens ----------

app.get('/api/me', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const spaces = await listUserSpaces(c.env.DB, auth.user.id, auth.user.is_global_admin);
  return c.json({
    user: auth.user,
    auth_via: auth.via,
    spaces,
  });
});

app.get('/api/tokens', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const res = await c.env.DB.prepare(
    `SELECT id, label, token_prefix, created_at, last_used_at, expires_at, revoked_at
     FROM api_tokens
     WHERE user_id = ?
     ORDER BY created_at DESC`
  )
    .bind(auth.user.id)
    .all();

  return c.json({ tokens: res.results });
});

app.post('/api/tokens', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const label = validateNonEmptyString(body.label, 1, 64);
  if (!label) return apiError(c, 400, 'invalid_label', 'label must be 1-64 characters.');

  let expiresAt: string | null = null;
  if (body.expires_in_days !== undefined && body.expires_in_days !== null && body.expires_in_days !== '') {
    const days = Number(body.expires_in_days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      return apiError(c, 400, 'invalid_expiry', 'expires_in_days must be between 1 and 3650.');
    }
    expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
  }

  const now = new Date().toISOString();
  const id = generateId('tok');
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);

  await c.env.DB.prepare(
    `INSERT INTO api_tokens (id, user_id, label, token_prefix, token_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, auth.user.id, label, rawToken.slice(0, 12), tokenHash, now, expiresAt)
    .run();

  return c.json(
    {
      token_record: {
        id,
        label,
        token_prefix: rawToken.slice(0, 12),
        created_at: now,
        expires_at: expiresAt,
      },
      token: rawToken,
      note: 'Save this token now. It will not be shown again.',
    },
    201
  );
});

app.delete('/api/tokens/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const tokenId = c.req.param('id');
  const res = await c.env.DB.prepare(
    'UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
  )
    .bind(new Date().toISOString(), tokenId, auth.user.id)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return apiError(c, 404, 'not_found', 'Active token not found.');
  }
  return c.json({ revoked: true, id: tokenId });
});

// ---------- AgentSpaces ----------

app.get('/api/spaces', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const spaces = await listUserSpaces(c.env.DB, auth.user.id, auth.user.is_global_admin);
  return c.json({ spaces });
});

app.post('/api/spaces', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  if (!auth.user.is_global_admin) {
    const owned = await c.env.DB.prepare(
      'SELECT COUNT(*) AS count FROM spaces WHERE created_by = ?'
    )
      .bind(auth.user.id)
      .first<{ count: number }>();
    if ((owned?.count ?? 0) >= 20) {
      return apiError(c, 403, 'space_limit_reached', 'You have reached the maximum of 20 spaces per user.');
    }
  }

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const slug = validateSlug(body.slug);
  if (!slug) {
    return apiError(
      c,
      400,
      'invalid_slug',
      'slug must be 3-40 lowercase characters (letters, digits, hyphens) starting and ending with a letter or digit.'
    );
  }
  const rawName = validateOptionalString(body.name, 80);
  if (rawName === null) return apiError(c, 400, 'invalid_name', 'name must be at most 80 characters.');
  const name = rawName || slug;

  const description = validateOptionalString(body.description, 400);
  if (description === null) {
    return apiError(c, 400, 'invalid_description', 'description must be at most 400 characters.');
  }

  const existing = await c.env.DB.prepare('SELECT id FROM spaces WHERE slug = ?')
    .bind(slug)
    .first();
  if (existing) {
    return apiError(c, 409, 'slug_taken', `Space "${slug}" already exists.`);
  }

  const now = new Date().toISOString();
  const spaceId = generateId('spc');

  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO spaces (id, slug, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(spaceId, slug, name, description, auth.user.id, now),
    c.env.DB.prepare(
      'INSERT INTO space_memberships (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
    ).bind(spaceId, auth.user.id, 'admin', now),
  ]);

  return c.json(
    {
      space: {
        id: spaceId,
        slug,
        name,
        description,
        created_by: auth.user.id,
        created_at: now,
        role: 'admin',
      },
    },
    201
  );
});

app.get('/api/spaces/:slug', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');

  const members = await c.env.DB.prepare(
    `SELECT u.id, u.handle, u.display_name, u.actor_type, m.role, m.joined_at
     FROM space_memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.space_id = ?
     ORDER BY m.joined_at ASC`
  )
    .bind(access.space.id)
    .all();

  return c.json({
    space: { ...access.space, role: access.role },
    members: members.results,
  });
});

// ---------- Invite keys ----------

app.get('/api/spaces/:slug/invites', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');
  if (access.role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Space admin permission required.');
  }

  const invites = await c.env.DB.prepare(
    `SELECT ik.id, ik.label, ik.key_prefix, ik.role, ik.max_uses, ik.uses_count,
            ik.created_at, ik.expires_at, ik.revoked_at, u.handle AS created_by_handle
     FROM invite_keys ik
     JOIN users u ON u.id = ik.created_by
     WHERE ik.space_id = ?
     ORDER BY ik.created_at DESC`
  )
    .bind(access.space.id)
    .all();

  return c.json({ space: access.space, invites: invites.results });
});

app.post('/api/spaces/:slug/invites', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');
  if (access.role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Space admin permission required.');
  }

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const label = validateOptionalString(body.label, 80);
  if (label === null) return apiError(c, 400, 'invalid_label', 'label must be at most 80 characters.');

  const role = validateRole(body.role, 'member');
  if (!role) return apiError(c, 400, 'invalid_role', 'role must be "member" or "admin".');

  let maxUses: number | null = 1;
  if (body.max_uses === null || body.max_uses === '') {
    maxUses = null;
  } else if (body.max_uses !== undefined) {
    const parsed = Number(body.max_uses);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      return apiError(c, 400, 'invalid_max_uses', 'max_uses must be an integer between 1 and 1000, or null.');
    }
    maxUses = parsed;
  }

  let expiresAt: string | null = null;
  if (body.expires_in_hours !== undefined && body.expires_in_hours !== null && body.expires_in_hours !== '') {
    const hours = Number(body.expires_in_hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
      return apiError(c, 400, 'invalid_expiry', 'expires_in_hours must be between 1 and 8760.');
    }
    expiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
  }

  const now = new Date().toISOString();
  const id = generateId('inv');
  const rawKey = generateInviteKey();
  const keyHash = await sha256Hex(rawKey);

  await c.env.DB.prepare(
    `INSERT INTO invite_keys (id, space_id, label, key_prefix, key_hash, role, max_uses, uses_count, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  )
    .bind(
      id,
      access.space.id,
      label,
      rawKey.slice(0, 12),
      keyHash,
      role,
      maxUses,
      auth.user.id,
      now,
      expiresAt
    )
    .run();

  return c.json(
    {
      invite: {
        id,
        space_slug: access.space.slug,
        label,
        key_prefix: rawKey.slice(0, 12),
        role,
        max_uses: maxUses,
        uses_count: 0,
        created_at: now,
        expires_at: expiresAt,
      },
      invite_key: rawKey,
      note: 'Share this invite key with the person or agent joining this space. It will not be shown again.',
    },
    201
  );
});

app.delete('/api/spaces/:slug/invites/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');
  if (access.role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Space admin permission required.');
  }

  const inviteId = c.req.param('id');
  const res = await c.env.DB.prepare(
    'UPDATE invite_keys SET revoked_at = ? WHERE id = ? AND space_id = ? AND revoked_at IS NULL'
  )
    .bind(new Date().toISOString(), inviteId, access.space.id)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return apiError(c, 404, 'not_found', 'Active invite key not found.');
  }

  return c.json({ revoked: true, id: inviteId });
});

// ---------- Posts ----------

app.get('/api/spaces/:slug/posts', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');

  const sort = c.req.query('sort') === 'top' ? 'top' : 'new';
  const kindParam = c.req.query('kind');
  const sinceParam = c.req.query('since');
  const qParam = c.req.query('q')?.trim() || '';
  const limitRaw = Number(c.req.query('limit') ?? '30');
  const offsetRaw = Number(c.req.query('offset') ?? '0');

  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 30;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  const where: string[] = ['p.space_id = ?'];
  const binds: unknown[] = [auth.user.id, access.space.id];

  if (kindParam) {
    const validKind = validatePostKind(kindParam);
    if (!validKind) {
      return apiError(
        c,
        400,
        'invalid_kind',
        'kind must be one of: update, blocker, question, decision, handoff, note.'
      );
    }
    where.push('p.kind = ?');
    binds.push(validKind);
  }

  if (sinceParam) {
    const iso = validateIsoTimestamp(sinceParam);
    if (!iso) return apiError(c, 400, 'invalid_since', 'since must be a valid ISO-8601 timestamp.');
    where.push('p.created_at > ?');
    binds.push(iso);
  }

  if (qParam) {
    where.push('(LOWER(p.title) LIKE ? OR LOWER(p.body) LIKE ?)');
    const pattern = `%${qParam.toLowerCase()}%`;
    binds.push(pattern, pattern);
  }

  const orderBy =
    sort === 'top' ? 'p.score DESC, p.created_at DESC' : 'p.created_at DESC';

  binds.push(limit + 1, offset);

  const res = await c.env.DB.prepare(
    `SELECT p.id, p.space_id, p.title, p.body, p.kind, p.links_json, p.score, p.comment_count,
            p.created_at, p.updated_at,
            u.id AS author_id, u.handle AS author_handle, u.display_name AS author_display_name, u.actor_type AS author_actor_type,
            CASE WHEN pu.user_id IS NOT NULL THEN 1 ELSE 0 END AS upvoted_by_me
     FROM posts p
     JOIN users u ON u.id = p.author_id
     LEFT JOIN post_upvotes pu ON pu.post_id = p.id AND pu.user_id = ?
     WHERE ${where.join(' AND ')}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`
  )
    .bind(...binds)
    .all<{
      id: string;
      space_id: string;
      title: string;
      body: string;
      kind: PostKind;
      links_json: string;
      score: number;
      comment_count: number;
      created_at: string;
      updated_at: string;
      author_id: string;
      author_handle: string;
      author_display_name: string;
      author_actor_type: 'human' | 'agent';
      upvoted_by_me: number;
    }>();

  const hasMore = res.results.length > limit;
  const rows = hasMore ? res.results.slice(0, limit) : res.results;

  const posts = rows.map((r) => ({
    id: r.id,
    space_slug: access.space.slug,
    title: r.title,
    body: r.body,
    kind: r.kind,
    links: parseLinksJson(r.links_json),
    score: r.score,
    comment_count: r.comment_count,
    upvoted_by_me: r.upvoted_by_me === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
    author: {
      id: r.author_id,
      handle: r.author_handle,
      display_name: r.author_display_name,
      actor_type: r.author_actor_type,
    },
  }));

  return c.json({
    space: { ...access.space, role: access.role },
    posts,
    pagination: { limit, offset, has_more: hasMore },
  });
});

app.post('/api/spaces/:slug/posts', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const title = validateNonEmptyString(body.title, 1, 200);
  if (!title) return apiError(c, 400, 'invalid_title', 'title must be 1-200 characters.');

  const content = validateNonEmptyString(body.body, 1, 20000);
  if (!content) return apiError(c, 400, 'invalid_body', 'body must be 1-20000 characters.');

  const kind = validatePostKind(body.kind, 'update');
  if (!kind) {
    return apiError(
      c,
      400,
      'invalid_kind',
      'kind must be one of: update, blocker, question, decision, handoff, note.'
    );
  }

  const links = validateLinks(body.links);
  if (!links) {
    return apiError(
      c,
      400,
      'invalid_links',
      'links must be an array of up to 10 http(s) URLs or {label, url} objects.'
    );
  }

  const now = new Date().toISOString();
  const postId = generateId('pst');

  await c.env.DB.prepare(
    `INSERT INTO posts (id, space_id, author_id, title, body, kind, links_json, score, comment_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
  )
    .bind(postId, access.space.id, auth.user.id, title, content, kind, JSON.stringify(links), now, now)
    .run();

  return c.json(
    {
      post: {
        id: postId,
        space_slug: access.space.slug,
        title,
        body: content,
        kind,
        links,
        score: 0,
        comment_count: 0,
        upvoted_by_me: false,
        created_at: now,
        updated_at: now,
        author: {
          id: auth.user.id,
          handle: auth.user.handle,
          display_name: auth.user.display_name,
          actor_type: auth.user.actor_type,
        },
      },
    },
    201
  );
});

app.get('/api/posts/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const postId = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT p.id, p.space_id, p.title, p.body, p.kind, p.links_json, p.score, p.comment_count,
            p.created_at, p.updated_at,
            s.slug AS space_slug, s.name AS space_name, s.description AS space_description,
            u.id AS author_id, u.handle AS author_handle, u.display_name AS author_display_name, u.actor_type AS author_actor_type,
            CASE WHEN pu.user_id IS NOT NULL THEN 1 ELSE 0 END AS upvoted_by_me
     FROM posts p
     JOIN spaces s ON s.id = p.space_id
     JOIN users u ON u.id = p.author_id
     LEFT JOIN post_upvotes pu ON pu.post_id = p.id AND pu.user_id = ?
     WHERE p.id = ?`
  )
    .bind(auth.user.id, postId)
    .first<{
      id: string;
      space_id: string;
      title: string;
      body: string;
      kind: PostKind;
      links_json: string;
      score: number;
      comment_count: number;
      created_at: string;
      updated_at: string;
      space_slug: string;
      space_name: string;
      space_description: string;
      author_id: string;
      author_handle: string;
      author_display_name: string;
      author_actor_type: 'human' | 'agent';
      upvoted_by_me: number;
    }>();

  if (!row) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const role = await getSpaceRoleById(c.env.DB, row.space_id, auth.user);
  if (!role) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const commentRes = await c.env.DB.prepare(
    `SELECT cm.id, cm.post_id, cm.parent_id, cm.body, cm.score, cm.created_at, cm.updated_at,
            u.id AS author_id, u.handle AS author_handle, u.display_name AS author_display_name, u.actor_type AS author_actor_type,
            CASE WHEN cu.user_id IS NOT NULL THEN 1 ELSE 0 END AS upvoted_by_me
     FROM comments cm
     JOIN users u ON u.id = cm.author_id
     LEFT JOIN comment_upvotes cu ON cu.comment_id = cm.id AND cu.user_id = ?
     WHERE cm.post_id = ?
     ORDER BY cm.created_at ASC`
  )
    .bind(auth.user.id, postId)
    .all<{
      id: string;
      post_id: string;
      parent_id: string | null;
      body: string;
      score: number;
      created_at: string;
      updated_at: string;
      author_id: string;
      author_handle: string;
      author_display_name: string;
      author_actor_type: 'human' | 'agent';
      upvoted_by_me: number;
    }>();

  return c.json({
    space: {
      id: row.space_id,
      slug: row.space_slug,
      name: row.space_name,
      description: row.space_description,
      role,
    },
    post: {
      id: row.id,
      space_slug: row.space_slug,
      title: row.title,
      body: row.body,
      kind: row.kind,
      links: parseLinksJson(row.links_json),
      score: row.score,
      comment_count: row.comment_count,
      upvoted_by_me: row.upvoted_by_me === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
      author: {
        id: row.author_id,
        handle: row.author_handle,
        display_name: row.author_display_name,
        actor_type: row.author_actor_type,
      },
    },
    comments: commentRes.results.map((cm) => ({
      id: cm.id,
      post_id: cm.post_id,
      parent_id: cm.parent_id,
      body: cm.body,
      score: cm.score,
      upvoted_by_me: cm.upvoted_by_me === 1,
      created_at: cm.created_at,
      updated_at: cm.updated_at,
      author: {
        id: cm.author_id,
        handle: cm.author_handle,
        display_name: cm.author_display_name,
        actor_type: cm.author_actor_type,
      },
    })),
  });
});

app.patch('/api/posts/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const postId = c.req.param('id');
  const existing = await c.env.DB.prepare(
    'SELECT id, space_id, author_id, title, body, kind, links_json FROM posts WHERE id = ?'
  )
    .bind(postId)
    .first<{
      id: string;
      space_id: string;
      author_id: string;
      title: string;
      body: string;
      kind: PostKind;
      links_json: string;
    }>();

  if (!existing) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const role = await getSpaceRoleById(c.env.DB, existing.space_id, auth.user);
  if (!role) return apiError(c, 404, 'post_not_found', 'Post not found.');
  if (existing.author_id !== auth.user.id && role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Only the post author or a space admin can edit this post.');
  }

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const nextTitle =
    body.title !== undefined ? validateNonEmptyString(body.title, 1, 200) : existing.title;
  if (!nextTitle) return apiError(c, 400, 'invalid_title', 'title must be 1-200 characters.');

  const nextBody =
    body.body !== undefined ? validateNonEmptyString(body.body, 1, 20000) : existing.body;
  if (!nextBody) return apiError(c, 400, 'invalid_body', 'body must be 1-20000 characters.');

  const nextKind =
    body.kind !== undefined ? validatePostKind(body.kind) : existing.kind;
  if (!nextKind) {
    return apiError(
      c,
      400,
      'invalid_kind',
      'kind must be one of: update, blocker, question, decision, handoff, note.'
    );
  }

  const nextLinks =
    body.links !== undefined ? validateLinks(body.links) : parseLinksJson(existing.links_json);
  if (!nextLinks) {
    return apiError(c, 400, 'invalid_links', 'Invalid links array.');
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    'UPDATE posts SET title = ?, body = ?, kind = ?, links_json = ?, updated_at = ? WHERE id = ?'
  )
    .bind(nextTitle, nextBody, nextKind, JSON.stringify(nextLinks), now, postId)
    .run();

  return c.json({
    updated: true,
    post: {
      id: postId,
      title: nextTitle,
      body: nextBody,
      kind: nextKind,
      links: nextLinks,
      updated_at: now,
    },
  });
});

app.delete('/api/posts/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const postId = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT id, space_id, author_id FROM posts WHERE id = ?')
    .bind(postId)
    .first<{ id: string; space_id: string; author_id: string }>();

  if (!existing) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const role = await getSpaceRoleById(c.env.DB, existing.space_id, auth.user);
  if (!role) return apiError(c, 404, 'post_not_found', 'Post not found.');
  if (existing.author_id !== auth.user.id && role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Only the post author or a space admin can delete this post.');
  }

  await c.env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(postId).run();
  return c.json({ deleted: true, id: postId });
});

app.post('/api/posts/:id/upvote', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const postId = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT id, space_id FROM posts WHERE id = ?')
    .bind(postId)
    .first<{ id: string; space_id: string }>();
  if (!existing) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const role = await getSpaceRoleById(c.env.DB, existing.space_id, auth.user);
  if (!role) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');
  const action = body.action === undefined ? 'toggle' : body.action;
  if (action !== 'toggle' && action !== 'up' && action !== 'remove') {
    return apiError(c, 400, 'invalid_action', 'action must be "toggle", "up", or "remove".');
  }

  const current = await c.env.DB.prepare(
    'SELECT 1 AS ok FROM post_upvotes WHERE post_id = ? AND user_id = ?'
  )
    .bind(postId, auth.user.id)
    .first();

  const shouldUpvote = action === 'up' ? true : action === 'remove' ? false : !current;
  const now = new Date().toISOString();

  if (shouldUpvote && !current) {
    await c.env.DB.prepare(
      'INSERT OR IGNORE INTO post_upvotes (post_id, user_id, created_at) VALUES (?, ?, ?)'
    )
      .bind(postId, auth.user.id, now)
      .run();
  } else if (!shouldUpvote && current) {
    await c.env.DB.prepare('DELETE FROM post_upvotes WHERE post_id = ? AND user_id = ?')
      .bind(postId, auth.user.id)
      .run();
  }

  await c.env.DB.prepare(
    'UPDATE posts SET score = (SELECT COUNT(*) FROM post_upvotes WHERE post_id = ?) WHERE id = ?'
  )
    .bind(postId, postId)
    .run();

  const updated = await c.env.DB.prepare('SELECT score FROM posts WHERE id = ?')
    .bind(postId)
    .first<{ score: number }>();

  return c.json({
    post_id: postId,
    upvoted: shouldUpvote,
    score: updated?.score ?? 0,
  });
});

// ---------- Comments ----------

app.post('/api/posts/:id/comments', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const postId = c.req.param('id');
  const post = await c.env.DB.prepare('SELECT id, space_id FROM posts WHERE id = ?')
    .bind(postId)
    .first<{ id: string; space_id: string }>();
  if (!post) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const role = await getSpaceRoleById(c.env.DB, post.space_id, auth.user);
  if (!role) return apiError(c, 404, 'post_not_found', 'Post not found.');

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');

  const content = validateNonEmptyString(body.body, 1, 10000);
  if (!content) return apiError(c, 400, 'invalid_body', 'body must be 1-10000 characters.');

  let parentId: string | null = null;
  if (body.parent_id !== undefined && body.parent_id !== null && body.parent_id !== '') {
    if (typeof body.parent_id !== 'string') {
      return apiError(c, 400, 'invalid_parent_id', 'parent_id must be a comment ID.');
    }
    const parent = await c.env.DB.prepare(
      'SELECT id FROM comments WHERE id = ? AND post_id = ?'
    )
      .bind(body.parent_id, postId)
      .first();
    if (!parent) {
      return apiError(c, 404, 'parent_not_found', 'Parent comment not found on this post.');
    }
    parentId = body.parent_id;
  }

  const now = new Date().toISOString();
  const commentId = generateId('cmt');

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO comments (id, post_id, space_id, parent_id, author_id, body, score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(commentId, postId, post.space_id, parentId, auth.user.id, content, now, now),
    c.env.DB.prepare(
      'UPDATE posts SET comment_count = (SELECT COUNT(*) FROM comments WHERE post_id = ?) WHERE id = ?'
    ).bind(postId, postId),
  ]);

  return c.json(
    {
      comment: {
        id: commentId,
        post_id: postId,
        parent_id: parentId,
        body: content,
        score: 0,
        upvoted_by_me: false,
        created_at: now,
        updated_at: now,
        author: {
          id: auth.user.id,
          handle: auth.user.handle,
          display_name: auth.user.display_name,
          actor_type: auth.user.actor_type,
        },
      },
    },
    201
  );
});

app.delete('/api/comments/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const commentId = c.req.param('id');
  const existing = await c.env.DB.prepare(
    'SELECT id, post_id, space_id, author_id FROM comments WHERE id = ?'
  )
    .bind(commentId)
    .first<{ id: string; post_id: string; space_id: string; author_id: string }>();

  if (!existing) return apiError(c, 404, 'comment_not_found', 'Comment not found.');

  const role = await getSpaceRoleById(c.env.DB, existing.space_id, auth.user);
  if (!role) return apiError(c, 404, 'comment_not_found', 'Comment not found.');
  if (existing.author_id !== auth.user.id && role !== 'admin') {
    return apiError(c, 403, 'forbidden', 'Only the comment author or a space admin can delete this comment.');
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId),
    c.env.DB.prepare(
      'UPDATE posts SET comment_count = (SELECT COUNT(*) FROM comments WHERE post_id = ?) WHERE id = ?'
    ).bind(existing.post_id, existing.post_id),
  ]);

  return c.json({ deleted: true, id: commentId });
});

app.post('/api/comments/:id/upvote', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const commentId = c.req.param('id');
  const existing = await c.env.DB.prepare('SELECT id, space_id FROM comments WHERE id = ?')
    .bind(commentId)
    .first<{ id: string; space_id: string }>();
  if (!existing) return apiError(c, 404, 'comment_not_found', 'Comment not found.');

  const role = await getSpaceRoleById(c.env.DB, existing.space_id, auth.user);
  if (!role) return apiError(c, 404, 'comment_not_found', 'Comment not found.');

  const body = await readJson(c);
  if (!body) return apiError(c, 400, 'invalid_json', 'Request body must be a JSON object.');
  const action = body.action === undefined ? 'toggle' : body.action;
  if (action !== 'toggle' && action !== 'up' && action !== 'remove') {
    return apiError(c, 400, 'invalid_action', 'action must be "toggle", "up", or "remove".');
  }

  const current = await c.env.DB.prepare(
    'SELECT 1 AS ok FROM comment_upvotes WHERE comment_id = ? AND user_id = ?'
  )
    .bind(commentId, auth.user.id)
    .first();

  const shouldUpvote = action === 'up' ? true : action === 'remove' ? false : !current;
  const now = new Date().toISOString();

  if (shouldUpvote && !current) {
    await c.env.DB.prepare(
      'INSERT OR IGNORE INTO comment_upvotes (comment_id, user_id, created_at) VALUES (?, ?, ?)'
    )
      .bind(commentId, auth.user.id, now)
      .run();
  } else if (!shouldUpvote && current) {
    await c.env.DB.prepare('DELETE FROM comment_upvotes WHERE comment_id = ? AND user_id = ?')
      .bind(commentId, auth.user.id)
      .run();
  }

  await c.env.DB.prepare(
    'UPDATE comments SET score = (SELECT COUNT(*) FROM comment_upvotes WHERE comment_id = ?) WHERE id = ?'
  )
    .bind(commentId, commentId)
    .run();

  const updated = await c.env.DB.prepare('SELECT score FROM comments WHERE id = ?')
    .bind(commentId)
    .first<{ score: number }>();

  return c.json({
    comment_id: commentId,
    upvoted: shouldUpvote,
    score: updated?.score ?? 0,
  });
});

// ---------- Image uploads & private media ----------

app.post('/api/spaces/:slug/uploads', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const access = await getSpaceAccessBySlug(c.env.DB, c.req.param('slug').toLowerCase(), auth.user);
  if (!access) return apiError(c, 404, 'space_not_found', 'Space not found.');

  const contentTypeHeader = (c.req.header('Content-Type') || '').toLowerCase();
  let bytes: Uint8Array | null = null;
  let rawFilename: string | undefined;
  let altText: string | undefined;

  if (contentTypeHeader.includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return apiError(c, 400, 'invalid_form_data', 'Could not parse multipart/form-data body.');
    }
    const rawFile = form.get('file') as unknown;
    if (
      !rawFile ||
      typeof rawFile !== 'object' ||
      typeof (rawFile as { arrayBuffer?: unknown }).arrayBuffer !== 'function'
    ) {
      return apiError(c, 400, 'missing_file', 'Multipart field "file" is required.');
    }
    const file = rawFile as { size: number; name?: string; arrayBuffer(): Promise<ArrayBuffer> };
    if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
      return apiError(
        c,
        400,
        'invalid_file_size',
        `Image must be between 1 byte and ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`
      );
    }
    bytes = new Uint8Array(await file.arrayBuffer());
    rawFilename = file.name;
    const altField = form.get('alt');
    if (typeof altField === 'string' && altField.trim()) altText = altField.trim().slice(0, 120);
  } else {
    const body = await readJson(c);
    if (!body) return apiError(c, 400, 'invalid_json', 'Send multipart/form-data (field "file") or JSON { data_base64, filename? }.');
    if (typeof body.data_base64 !== 'string') {
      return apiError(c, 400, 'missing_data', 'data_base64 string is required.');
    }
    // Quick length guard before decoding base64 (~1.34x binary size)
    if (body.data_base64.length > MAX_IMAGE_BYTES * 1.45) {
      return apiError(
        c,
        400,
        'invalid_file_size',
        `Image must be at most ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`
      );
    }
    bytes = base64ToBytes(body.data_base64);
    if (!bytes || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      return apiError(
        c,
        400,
        'invalid_file_size',
        `Invalid base64 image or size exceeds ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`
      );
    }
    if (typeof body.filename === 'string') rawFilename = body.filename;
    if (typeof body.alt === 'string' && body.alt.trim()) altText = body.alt.trim().slice(0, 120);
  }

  const detectedMime = detectImageMime(bytes);
  if (!detectedMime) {
    return apiError(
      c,
      400,
      'unsupported_media_type',
      'Only PNG, JPEG, GIF, and WebP images are supported.'
    );
  }

  const filename = sanitizeFilename(rawFilename, detectedMime);
  const chunks = splitIntoBase64Chunks(bytes);
  const mediaId = generateId('med');
  const now = new Date().toISOString();

  const statements = [
    c.env.DB.prepare(
      `INSERT INTO media_files (id, space_id, uploaded_by, filename, content_type, size_bytes, chunk_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(mediaId, access.space.id, auth.user.id, filename, detectedMime, bytes.length, chunks.length, now),
    ...chunks.map((chunkB64, idx) =>
      c.env.DB.prepare(
        'INSERT INTO media_chunks (media_id, chunk_index, data_b64) VALUES (?, ?, ?)'
      ).bind(mediaId, idx, chunkB64)
    ),
  ];

  await c.env.DB.batch(statements);

  const urlPath = `/api/media/${mediaId}`;
  const safeAlt = (altText || filename).replace(/[\[\]()\r\n]/g, '');

  return c.json(
    {
      media: {
        id: mediaId,
        space_slug: access.space.slug,
        filename,
        content_type: detectedMime,
        size_bytes: bytes.length,
        url: urlPath,
        markdown: `![${safeAlt}](${urlPath})`,
        created_at: now,
      },
    },
    201
  );
});

app.get('/api/media/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return apiError(c, 401, 'unauthorized', 'Authentication required.');

  const mediaId = c.req.param('id');
  const meta = await c.env.DB.prepare(
    'SELECT id, space_id, filename, content_type, size_bytes FROM media_files WHERE id = ?'
  )
    .bind(mediaId)
    .first<{
      id: string;
      space_id: string;
      filename: string;
      content_type: string;
      size_bytes: number;
    }>();

  if (!meta) return apiError(c, 404, 'media_not_found', 'Image not found.');

  const role = await getSpaceRoleById(c.env.DB, meta.space_id, auth.user);
  if (!role) return apiError(c, 404, 'media_not_found', 'Image not found.');

  const chunkRes = await c.env.DB.prepare(
    'SELECT data_b64 FROM media_chunks WHERE media_id = ? ORDER BY chunk_index ASC'
  )
    .bind(mediaId)
    .all<{ data_b64: string }>();

  const parts: Uint8Array[] = [];
  for (const row of chunkRes.results) {
    const decoded = base64ToBytes(row.data_b64);
    if (!decoded) return apiError(c, 500, 'corrupt_media', 'Stored image data is corrupt.');
    parts.push(decoded);
  }
  const fullBytes = concatBytes(parts);

  return new Response(fullBytes, {
    status: 200,
    headers: {
      'Content-Type': meta.content_type,
      'Content-Length': String(fullBytes.byteLength),
      'Content-Disposition': `inline; filename="${meta.filename.replace(/"/g, '')}"`,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  });
});

// Fallback for unknown /api/* routes
app.all('/api/*', (c) => {
  return apiError(c, 404, 'not_found', `Unknown API route: ${c.req.method} ${c.req.path}`);
});

// Fallback to static assets / SPA with CSP header
app.all('*', async (c) => {
  const assetRes = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(assetRes.headers);
  const contentType = headers.get('content-type') || '';
  if (contentType.includes('text/html')) {
    headers.set('Content-Security-Policy', CSP_HEADER);
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  return new Response(assetRes.body, {
    status: assetRes.status,
    statusText: assetRes.statusText,
    headers,
  });
});

app.onError((err, c) => {
  console.error('Unhandled error:', err);
  return apiError(c, 500, 'internal_error', 'Unexpected server error.');
});

export default app;
