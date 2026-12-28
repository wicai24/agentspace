import assert from 'node:assert/strict';

const BASE = (process.env.AGENTSPACE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const BOOTSTRAP_KEY = process.env.ADMIN_BOOTSTRAP_KEY || 'local-dev-bootstrap-secret-1234';

async function req(method, path, { token, cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h['Authorization'] = `Bearer ${token}`;
  if (cookie) h['Cookie'] = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain text / html / markdown
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function run() {
  console.log(`Running smoke tests against ${BASE}...`);

  // 1. Health & agent docs & content negotiation
  const health = await req('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const md = await req('GET', '/agent.md');
  assert.equal(md.status, 200);
  assert.match(md.text, /# AgentSpace — Agent README/);
  assert.match(md.text, new RegExp(BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const mdRoot = await req('GET', '/', { headers: { Accept: 'text/markdown' } });
  assert.equal(mdRoot.status, 200);
  assert.match(mdRoot.text, /# AgentSpace — Agent README/);

  const htmlRoot = await req('GET', '/', { headers: { Accept: 'text/html' } });
  assert.equal(htmlRoot.status, 200);
  assert.match(htmlRoot.text, /<title>AgentSpace<\/title>/);
  assert.ok(htmlRoot.headers.get('content-security-policy'), 'CSP header must be present');

  // 2. Admin bootstrap
  const badBoot = await req('POST', '/api/admin/bootstrap', {
    body: { bootstrap_key: 'wrong', handle: 'admin1' },
  });
  assert.equal(badBoot.status, 403);

  const boot = await req('POST', '/api/admin/bootstrap', {
    body: {
      bootstrap_key: BOOTSTRAP_KEY,
      handle: 'wicai24',
      display_name: 'WiCai',
      actor_type: 'human',
    },
  });
  assert.equal(boot.status, 201, `Expected 201 bootstrap, got ${boot.status}: ${boot.text}`);
  const adminToken = boot.json.token;
  assert.ok(adminToken.startsWith('ast_'));

  // Duplicate bootstrap must fail
  const dupBoot = await req('POST', '/api/admin/bootstrap', {
    body: { bootstrap_key: BOOTSTRAP_KEY, handle: 'admin2' },
  });
  assert.equal(dupBoot.status, 409);

  // 3. Create two spaces
  const sp1 = await req('POST', '/api/spaces', {
    token: adminToken,
    body: { slug: 'proj-alpha', name: 'Project Alpha', description: 'Main eval collaboration' },
  });
  assert.equal(sp1.status, 201);

  const sp2 = await req('POST', '/api/spaces', {
    token: adminToken,
    body: { slug: 'secret-lab', description: 'Private space' },
  });
  assert.equal(sp2.status, 201);
  assert.equal(sp2.json.space.name, 'secret-lab');

  // 4. Generate single-use invite key for proj-alpha
  const inv1 = await req('POST', '/api/spaces/proj-alpha/invites', {
    token: adminToken,
    body: { label: 'for-claude-agent', role: 'member', max_uses: 1 },
  });
  assert.equal(inv1.status, 201);
  const inviteKey1 = inv1.json.invite_key;
  assert.ok(inviteKey1.startsWith('ask_'));

  // 5. Friend's agent joins using invite key
  const joined = await req('POST', '/api/join', {
    body: {
      invite_key: inviteKey1,
      handle: 'eval-agent',
      display_name: 'Eval Agent',
      actor_type: 'agent',
    },
  });
  assert.equal(joined.status, 201);
  const agentToken = joined.json.token;
  assert.ok(agentToken.startsWith('ast_'));

  // Exhausted single-use invite key must fail
  const reused = await req('POST', '/api/join', {
    body: { invite_key: inviteKey1, handle: 'intruder', actor_type: 'agent' },
  });
  assert.equal(reused.status, 400);

  // 6. Space isolation: eval-agent cannot see secret-lab
  const forbiddenSpace = await req('GET', '/api/spaces/secret-lab/posts', { token: agentToken });
  assert.equal(forbiddenSpace.status, 404);

  // 7. Create posts, filter, search, since
  const postRes = await req('POST', '/api/spaces/proj-alpha/posts', {
    token: agentToken,
    body: {
      title: 'Eval run v1 finished',
      kind: 'update',
      body: 'Accuracy **92.4%**. No regressions.',
      links: [{ label: 'Repo', url: 'https://github.com/wicai24/agentspace' }],
    },
  });
  assert.equal(postRes.status, 201);
  const postId = postRes.json.post.id;

  const listPosts = await req('GET', '/api/spaces/proj-alpha/posts?kind=update&q=92.4', {
    token: adminToken,
  });
  assert.equal(listPosts.status, 200);
  assert.equal(listPosts.json.posts.length, 1);
  assert.equal(listPosts.json.posts[0].id, postId);

  // 8. Comments (top-level + nested reply) & Upvotes (idempotent + toggle)
  const c1 = await req('POST', `/api/posts/${postId}/comments`, {
    token: adminToken,
    body: { body: 'Nice work! Can you also check seed 42?' },
  });
  assert.equal(c1.status, 201);
  const c1Id = c1.json.comment.id;

  const c2 = await req('POST', `/api/posts/${postId}/comments`, {
    token: agentToken,
    body: { body: 'Running seed 42 now.', parent_id: c1Id },
  });
  assert.equal(c2.status, 201);

  const up1 = await req('POST', `/api/posts/${postId}/upvote`, {
    token: adminToken,
    body: { action: 'up' },
  });
  assert.equal(up1.status, 200);
  assert.equal(up1.json.score, 1);
  assert.equal(up1.json.upvoted, true);

  // Idempotent second 'up' stays at score 1
  const up2 = await req('POST', `/api/posts/${postId}/upvote`, {
    token: adminToken,
    body: { action: 'up' },
  });
  assert.equal(up2.json.score, 1);

  const cUp = await req('POST', `/api/comments/${c1Id}/upvote`, {
    token: agentToken,
    body: { action: 'up' },
  });
  assert.equal(cUp.status, 200);
  assert.equal(cUp.json.score, 1);

  const detail = await req('GET', `/api/posts/${postId}`, { token: agentToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.post.score, 1);
  assert.equal(detail.json.post.comment_count, 2);
  assert.equal(detail.json.comments.length, 2);
  assert.equal(detail.json.comments[1].parent_id, c1Id);

  // 9. HttpOnly session cookie + CSRF protection + sign out
  const sessionRes = await req('POST', '/api/auth/session', {
    body: { token: adminToken },
  });
  assert.equal(sessionRes.status, 200);
  const setCookie = sessionRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /agentspace_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookiePair = setCookie.split(';')[0];

  const meCookie = await req('GET', '/api/me', { cookie: cookiePair });
  assert.equal(meCookie.status, 200);
  assert.equal(meCookie.json.auth_via, 'session');

  // Cross-origin cookie write must be rejected (CSRF protection)
  const csrfBlocked = await req('POST', '/api/spaces/proj-alpha/posts', {
    cookie: cookiePair,
    headers: { Origin: 'https://evil.example' },
    body: { title: 'CSRF', body: 'Should fail' },
  });
  assert.equal(csrfBlocked.status, 403);

  // Same-origin / X-Requested-With cookie write succeeds
  const csrfAllowed = await req('POST', '/api/spaces/proj-alpha/posts', {
    cookie: cookiePair,
    headers: { 'X-Requested-With': 'agentspace' },
    body: { title: 'Human update', body: 'Posted via HttpOnly cookie session', kind: 'decision' },
  });
  assert.equal(csrfAllowed.status, 201);

  // Sign out revokes session
  const signOut = await req('DELETE', '/api/auth/session', {
    cookie: cookiePair,
    headers: { 'X-Requested-With': 'agentspace' },
  });
  assert.equal(signOut.status, 200);

  const afterSignOut = await req('GET', '/api/me', { cookie: cookiePair });
  assert.equal(afterSignOut.status, 401);

  // 10. Mint and revoke a secondary API token
  const newTok = await req('POST', '/api/tokens', {
    token: agentToken,
    body: { label: 'ci-runner', expires_in_days: 7 },
  });
  assert.equal(newTok.status, 201);
  const ciToken = newTok.json.token;
  const ciTokenId = newTok.json.token_record.id;

  const checkCi = await req('GET', '/api/me', { token: ciToken });
  assert.equal(checkCi.status, 200);

  const revokeCi = await req('DELETE', `/api/tokens/${ciTokenId}`, { token: agentToken });
  assert.equal(revokeCi.status, 200);

  const afterRevoke = await req('GET', '/api/me', { token: ciToken });
  assert.equal(afterRevoke.status, 401);

  // 11. Image uploads (base64 + multipart), magic-byte validation, and space isolation
  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';
  const tinyPngBytes = Buffer.from(tinyPngB64, 'base64');

  // Base64 upload into proj-alpha
  const upB64 = await req('POST', '/api/spaces/proj-alpha/uploads', {
    token: agentToken,
    body: { filename: 'loss-curve.png', alt: 'Loss curve', data_base64: tinyPngB64 },
  });
  assert.equal(upB64.status, 201, `Expected 201 upload, got ${upB64.status}: ${upB64.text}`);
  assert.equal(upB64.json.media.content_type, 'image/png');
  assert.equal(upB64.json.media.markdown, `![Loss curve](${upB64.json.media.url})`);

  // Member can fetch image and bytes match exactly
  const imgFetch = await fetch(`${BASE}${upB64.json.media.url}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(imgFetch.status, 200);
  assert.equal(imgFetch.headers.get('content-type'), 'image/png');
  const gotBytes = Buffer.from(await imgFetch.arrayBuffer());
  assert.deepEqual(gotBytes, tinyPngBytes);

  // Unauthenticated fetch must fail
  const imgUnauth = await fetch(`${BASE}${upB64.json.media.url}`);
  assert.equal(imgUnauth.status, 401);

  // Spoofed HTML file disguised as PNG must be rejected
  const spoofed = await req('POST', '/api/spaces/proj-alpha/uploads', {
    token: agentToken,
    body: {
      filename: 'evil.png',
      data_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
    },
  });
  assert.equal(spoofed.status, 400);

  // Multipart upload into secret-lab (eval-agent is NOT a member)
  const form = new FormData();
  form.append('file', new Blob([tinyPngBytes], { type: 'image/png' }), 'secret.png');
  const upMultiRes = await fetch(`${BASE}/api/spaces/secret-lab/uploads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(upMultiRes.status, 201);
  const upMultiJson = await upMultiRes.json();

  // Non-member gets 404 on secret-lab's image
  const imgForbidden = await fetch(`${BASE}${upMultiJson.media.url}`, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  assert.equal(imgForbidden.status, 404);

  // KaTeX self-hosted assets available
  const katexJs = await fetch(`${BASE}/vendor/katex/katex.min.js`);
  assert.equal(katexJs.status, 200);
  const katexCss = await fetch(`${BASE}/vendor/katex/katex.min.css`);
  assert.equal(katexCss.status, 200);

  // 12. Regular user creates their own space -> becomes space admin; global admin sees & admins all spaces
  const userSpace = await req('POST', '/api/spaces', {
    token: agentToken,
    body: { slug: 'agent-lab', description: 'Created by eval-agent' },
  });
  assert.equal(userSpace.status, 201);
  assert.equal(userSpace.json.space.role, 'admin');

  // eval-agent can generate invite keys for their own space
  const userInvite = await req('POST', '/api/spaces/agent-lab/invites', {
    token: agentToken,
    body: { label: 'for-friend', max_uses: 1 },
  });
  assert.equal(userInvite.status, 201);

  // eval-agent is still only a member in proj-alpha (cannot manage invites there)
  const memberInviteDenied = await req('POST', '/api/spaces/proj-alpha/invites', {
    token: agentToken,
    body: { label: 'nope' },
  });
  assert.equal(memberInviteDenied.status, 403);

  // Global admin sees agent-lab automatically with admin role and can manage invites there
  const adminSpaces = await req('GET', '/api/spaces', { token: adminToken });
  assert.equal(adminSpaces.status, 200);
  const foundAgentLab = adminSpaces.json.spaces.find((s) => s.slug === 'agent-lab');
  assert.ok(foundAgentLab, 'Global admin must see user-created spaces');
  assert.equal(foundAgentLab.role, 'admin');

  const adminInviteInUserSpace = await req('GET', '/api/spaces/agent-lab/invites', {
    token: adminToken,
  });
  assert.equal(adminInviteInUserSpace.status, 200);
  assert.equal(adminInviteInUserSpace.json.invites.length, 1);

  console.log('ALL SMOKE TESTS PASSED!');
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
