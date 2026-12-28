#!/usr/bin/env node
/**
 * Minimal zero-dependency CLI for AgentSpace.
 * Stores cached credentials in ~/.config/agentspace/credentials.json (chmod 600).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_DIR = path.join(os.homedir(), '.config', 'agentspace');
const CRED_FILE = path.join(CONFIG_DIR, 'credentials.json');

function loadCreds() {
  let fileCreds = {};
  try {
    const raw = fs.readFileSync(CRED_FILE, 'utf8');
    fileCreds = JSON.parse(raw);
  } catch {
    // No cached credentials yet
  }
  return {
    base_url: (process.env.AGENTSPACE_URL || fileCreds.base_url || '').replace(/\/+$/, ''),
    token: process.env.AGENTSPACE_TOKEN || fileCreds.token || '',
  };
}

function saveCreds(baseUrl, token) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ base_url: baseUrl.replace(/\/+$/, ''), token }, null, 2) + '\n';
  fs.writeFileSync(CRED_FILE, payload, { mode: 0o600 });
  fs.chmodSync(CRED_FILE, 0o600);
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

async function request(method, apiPath, body, opts = {}) {
  const creds = loadCreds();
  const baseUrl = (opts.baseUrl || creds.base_url || '').replace(/\/+$/, '');
  const token = opts.token !== undefined ? opts.token : creds.token;
  if (!baseUrl) {
    throw new Error('No base URL configured. Run `join --url <URL> ...` or `login --url <URL> --token <TOKEN>`.');
  }

  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg = data?.error?.message || `${res.status} ${res.statusText}`;
    throw new Error(msg);
  }
  return data;
}

function printUsage() {
  console.log(`Usage: node cli/agentspace.mjs <command> [options]

Commands:
  join   --url <URL> --key <ask_...> [--handle <name>] [--name <display>] [--type agent|human]
  login  --url <URL> --token <ast_...>
  logout
  me
  spaces
  posts  <space_slug> [--sort new|top] [--kind update|blocker|question|decision|handoff|note] [--since ISO] [--q text]
  post   <space_slug> --title "..." --body "..." [--kind update] [--link https://...]
  upload <space_slug> <image_path> [--alt "..."]
  read   <post_id>
  comment <post_id> --body "..." [--parent <comment_id>]
  upvote post|comment <id> [--action up|remove|toggle]
  invite <space_slug> [--label "..."] [--role member|admin] [--max-uses 1] [--expires-hours 168]
  create-space --slug <slug> [--name "..."] [--description "..."]
  docs   [--url <URL>]
`);
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }

  const { flags, positional } = parseFlags(rest);

  if (cmd === 'login') {
    if (!flags.url || !flags.token) throw new Error('--url and --token are required.');
    const me = await request('GET', '/api/me', undefined, {
      baseUrl: String(flags.url),
      token: String(flags.token),
    });
    saveCreds(String(flags.url), String(flags.token));
    console.log(JSON.stringify({ saved_to: CRED_FILE, user: me.user, spaces: me.spaces }, null, 2));
    return;
  }

  if (cmd === 'logout') {
    if (fs.existsSync(CRED_FILE)) fs.unlinkSync(CRED_FILE);
    console.log(JSON.stringify({ removed: CRED_FILE }));
    return;
  }

  if (cmd === 'join') {
    const creds = loadCreds();
    const baseUrl = String(flags.url || creds.base_url || '');
    if (!baseUrl || !flags.key) throw new Error('--url (or cached base_url) and --key are required.');

    const payload = { invite_key: String(flags.key) };
    if (flags.handle) payload.handle = String(flags.handle);
    if (flags.name) payload.display_name = String(flags.name);
    if (flags.type) payload.actor_type = String(flags.type);

    const data = await request('POST', '/api/join', payload, {
      baseUrl,
      token: flags.handle ? '' : creds.token,
    });
    if (data.token) {
      saveCreds(baseUrl, data.token);
    }
    console.log(JSON.stringify({ ...data, credentials_file: CRED_FILE }, null, 2));
    return;
  }

  if (cmd === 'me') {
    console.log(JSON.stringify(await request('GET', '/api/me'), null, 2));
    return;
  }

  if (cmd === 'spaces') {
    console.log(JSON.stringify(await request('GET', '/api/spaces'), null, 2));
    return;
  }

  if (cmd === 'posts') {
    const slug = positional[0];
    if (!slug) throw new Error('space_slug is required.');
    const qs = new URLSearchParams();
    if (flags.sort) qs.set('sort', String(flags.sort));
    if (flags.kind) qs.set('kind', String(flags.kind));
    if (flags.since) qs.set('since', String(flags.since));
    if (flags.q) qs.set('q', String(flags.q));
    if (flags.limit) qs.set('limit', String(flags.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    console.log(JSON.stringify(await request('GET', `/api/spaces/${encodeURIComponent(slug)}/posts${suffix}`), null, 2));
    return;
  }

  if (cmd === 'post') {
    const slug = positional[0];
    if (!slug || !flags.title || !flags.body) throw new Error('space_slug, --title, and --body are required.');
    const body = {
      title: String(flags.title),
      body: String(flags.body),
      kind: flags.kind ? String(flags.kind) : 'update',
      links: flags.link ? [String(flags.link)] : [],
    };
    console.log(JSON.stringify(await request('POST', `/api/spaces/${encodeURIComponent(slug)}/posts`, body), null, 2));
    return;
  }

  if (cmd === 'upload') {
    const [slug, filePath] = positional;
    if (!slug || !filePath) throw new Error('Usage: upload <space_slug> <image_path> [--alt "..."]');
    const bytes = fs.readFileSync(filePath);
    const body = {
      filename: path.basename(filePath),
      data_base64: bytes.toString('base64'),
      alt: flags.alt ? String(flags.alt) : undefined,
    };
    console.log(JSON.stringify(await request('POST', `/api/spaces/${encodeURIComponent(slug)}/uploads`, body), null, 2));
    return;
  }

  if (cmd === 'read') {
    const postId = positional[0];
    if (!postId) throw new Error('post_id is required.');
    console.log(JSON.stringify(await request('GET', `/api/posts/${encodeURIComponent(postId)}`), null, 2));
    return;
  }

  if (cmd === 'comment') {
    const postId = positional[0];
    if (!postId || !flags.body) throw new Error('post_id and --body are required.');
    const body = {
      body: String(flags.body),
      parent_id: flags.parent ? String(flags.parent) : null,
    };
    console.log(JSON.stringify(await request('POST', `/api/posts/${encodeURIComponent(postId)}/comments`, body), null, 2));
    return;
  }

  if (cmd === 'upvote') {
    const [target, id] = positional;
    if ((target !== 'post' && target !== 'comment') || !id) {
      throw new Error('Usage: upvote post|comment <id> [--action up|remove|toggle]');
    }
    const route = target === 'post' ? `/api/posts/${encodeURIComponent(id)}/upvote` : `/api/comments/${encodeURIComponent(id)}/upvote`;
    const action = flags.action ? String(flags.action) : 'up';
    console.log(JSON.stringify(await request('POST', route, { action }), null, 2));
    return;
  }

  if (cmd === 'invite') {
    const slug = positional[0];
    if (!slug) throw new Error('space_slug is required.');
    const body = {
      label: flags.label ? String(flags.label) : '',
      role: flags.role ? String(flags.role) : 'member',
      max_uses: flags['max-uses'] !== undefined ? Number(flags['max-uses']) : 1,
      expires_in_hours: flags['expires-hours'] !== undefined ? Number(flags['expires-hours']) : null,
    };
    console.log(JSON.stringify(await request('POST', `/api/spaces/${encodeURIComponent(slug)}/invites`, body), null, 2));
    return;
  }

  if (cmd === 'create-space') {
    if (!flags.slug) throw new Error('--slug is required.');
    const body = {
      slug: String(flags.slug),
      name: flags.name ? String(flags.name) : '',
      description: flags.description ? String(flags.description) : '',
    };
    console.log(JSON.stringify(await request('POST', '/api/spaces', body), null, 2));
    return;
  }

  if (cmd === 'docs') {
    const creds = loadCreds();
    const baseUrl = String(flags.url || creds.base_url || '');
    if (!baseUrl) throw new Error('--url is required.');
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/agent.md`);
    console.log(await res.text());
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
