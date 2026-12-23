// OAuth 2.1 provider: dynamic client registration + PKCE + username/password sign-in page.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTargetError, InvalidTokenError }
  from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { checkPassword, linkUser, newToken, setPassword, sha256 } from './db.js';

export const SCOPE = 'training';
const CODE_TTL = 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;
const PENDING_TTL = 10 * 60;
const now = () => Math.floor(Date.now() / 1000);

// Only assistants we know may receive sign-in codes, so nobody can register a lookalike client.
export function redirectAllowed(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === 'http:') return ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' || u.port) return false;
  if (u.hostname === 'chatgpt.com') {
    return u.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[\w-]+$/.test(u.pathname);
  }
  return ['claude.ai', 'claude.com'].includes(u.hostname) && u.pathname === '/api/mcp/auth_callback';
}

export function createAuth(db, resourceUrl) {
  const pending = new Map(); // sign-in pages waiting for a password
  const checkResource = (r) => {
    if (r && r.href.replace(/\/$/, '') !== resourceUrl.href) throw new InvalidTargetError('Unknown resource');
  };

  const put = (kind, ttl, t) => {
    const token = newToken();
    db.prepare(`INSERT INTO oauth_tokens (hash, kind, client_id, user_id, grant_id, scopes, expires_at, challenge, redirect_uri)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(sha256(token), kind, t.client_id, t.user_id, t.grant_id, SCOPE, now() + ttl, t.challenge ?? null, t.redirect_uri ?? null);
    return token;
  };
  const find = (kind, token) =>
    db.prepare('SELECT * FROM oauth_tokens WHERE hash = ? AND kind = ? AND expires_at > ?').get(sha256(token), kind, now());
  // Atomic single use: only one caller can delete the row
  const take = (kind, token, client) => {
    const row = find(kind, token);
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid or expired grant');
    if (!db.prepare('DELETE FROM oauth_tokens WHERE hash = ?').run(row.hash).changes) throw new InvalidGrantError('Grant already used');
    return row;
  };
  const issue = (row) => ({
    access_token: put('access', ACCESS_TTL, row),
    refresh_token: put('refresh', REFRESH_TTL, row),
    token_type: 'Bearer', expires_in: ACCESS_TTL, scope: SCOPE
  });

  const provider = {
    clientsStore: {
      getClient(id) {
        const row = db.prepare('SELECT data FROM oauth_clients WHERE id = ?').get(id);
        return row && JSON.parse(row.data);
      },
      registerClient(client) {
        if (!client.redirect_uris.length || !client.redirect_uris.every(redirectAllowed)) {
          throw new InvalidClientMetadataError('redirect_uri is not allowed');
        }
        db.prepare('INSERT INTO oauth_clients (id, data, created_at) VALUES (?,?,?)').run(client.client_id, JSON.stringify(client), now());
        return client;
      }
    },
    async authorize(client, params, res) {
      checkResource(params.resource);
      if (params.scopes?.some((s) => s !== SCOPE && s !== 'offline_access')) throw new InvalidScopeError('Unknown scope');
      for (const [k, v] of pending) if (v.expires < now()) pending.delete(k);
      if (pending.size > 1000) pending.delete(pending.keys().next().value);
      const id = newToken();
      pending.set(id, { clientId: client.client_id, params, expires: now() + PENDING_TTL });
      sendPage(res, id, params.redirectUri);
    },
    async challengeForAuthorizationCode(client, code) {
      const row = find('code', code);
      if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid or expired code');
      return row.challenge;
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
      checkResource(resource);
      const row = take('code', code, client);
      if (redirectUri !== undefined && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri mismatch');
      return issue(row);
    },
    async exchangeRefreshToken(client, token, _scopes, resource) {
      checkResource(resource);
      return issue(take('refresh', token, client));
    },
    async verifyAccessToken(token) {
      const row = find('access', token);
      if (!row) throw new InvalidTokenError('Invalid or expired token');
      return { token, clientId: row.client_id, scopes: [row.scopes], expiresAt: row.expires_at, resource: resourceUrl, extra: { userId: row.user_id } };
    },
    async revokeToken(client, { token }) {
      const row = db.prepare('SELECT * FROM oauth_tokens WHERE hash = ?').get(sha256(token));
      if (row?.client_id === client.client_id) db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(row.grant_id);
    }
  };

  const router = express.Router();
  const tooMany = (_req, res) => res.status(429).type('text').send('Too many attempts. Try again in 15 minutes. / Çok fazla deneme, 15 dakika sonra tekrar dene.');
  const limit = (max, keyGenerator) => rateLimit({ windowMs: 15 * 60 * 1000, limit: max, skipSuccessfulRequests: true, handler: tooMany, ...(keyGenerator && { keyGenerator }) });
  router.post('/login',
    express.urlencoded({ extended: false, limit: '10kb' }),
    limit(10),
    limit(20, (req) => `user:${String(req.body?.username).toLowerCase()}`),
    (req, res) => {
      const { request, username, password } = req.body ?? {};
      const p = pending.get(request);
      if (!p || p.expires < now()) return res.status(400).type('text').send('This sign-in page expired. Start again from your assistant. / Sayfanın süresi doldu, baştan başla.');
      const user = typeof username === 'string' && typeof password === 'string' && password.length <= 200
        ? checkPassword(db, username.trim(), password) : null;
      if (!user) return sendPage(res.status(401), request, p.params.redirectUri, true);
      pending.delete(request);
      const code = put('code', CODE_TTL, {
        client_id: p.clientId, user_id: user.id, grant_id: randomUUID(), challenge: p.params.codeChallenge, redirect_uri: p.params.redirectUri
      });
      const to = new URL(p.params.redirectUri);
      to.searchParams.set('code', code);
      if (p.params.state) to.searchParams.set('state', p.params.state);
      res.set('Cache-Control', 'no-store').redirect(302, to.href);
    });

  // Sets a new password with a one-time link from `cli.js reset-link`, so a forgotten one is no dead end
  const resetUser = (token) => linkUser(db, 'reset', token);
  const expired = (res) => sendHtml(res.status(400), '<main><h1>FitCoach</h1><p>This link has expired or was already used. / Bu linkin süresi dolmuş ya da kullanılmış.</p></main>');
  router.get('/reset', limit(20), (req, res) => {
    const user = resetUser(req.query.token);
    if (!user) return expired(res);
    sendResetPage(res, req.query.token, user.username);
  });
  router.post('/reset', express.urlencoded({ extended: false, limit: '10kb' }), limit(20), (req, res) => {
    const { token, password, again, everywhere } = req.body ?? {};
    const user = resetUser(token);
    if (!user) return expired(res);
    const problem = typeof password !== 'string' || password.length < 10 || password.length > 200 ? 'Use 10 to 200 characters. / 10 ile 200 karakter arası olmalı.'
      : password !== again ? 'The passwords do not match. / Şifreler aynı değil.' : null;
    if (problem) return sendResetPage(res.status(400), token, user.username, problem);
    db.exec('BEGIN IMMEDIATE');
    try {
      setPassword(db, user.id, password);
      if (everywhere) {
        db.prepare('DELETE FROM oauth_tokens WHERE user_id = ?').run(user.id);
        db.prepare('DELETE FROM push_subs WHERE user_id = ?').run(user.id);
      } else db.prepare("DELETE FROM oauth_tokens WHERE user_id = ? AND kind = 'reset'").run(user.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    sendHtml(res, '<main><h1>FitCoach</h1><p role="status">Your new password is set. You can close this page. / Yeni şifren kaydedildi, bu sayfayı kapatabilirsin.</p></main>');
  });

  // The FitCoach app signs in with a password and keeps one long-lived token per device. The app on a watch
  // gets its own kind, which only opens the plans (watch.js).
  const APP_TTL = 365 * 24 * 60 * 60;
  router.post('/api/login',
    express.json({ limit: '10kb' }),
    limit(10),
    limit(20, (req) => `user:${String(req.body?.username).toLowerCase()}`),
    (req, res) => {
      const { username, password } = req.body ?? {};
      const user = typeof username === 'string' && typeof password === 'string' && password.length <= 200
        ? checkPassword(db, username.trim(), password) : null;
      if (!user) return res.status(401).json({ error: 'wrong_credentials' });
      const token = put('app', APP_TTL, { client_id: 'fitcoach-app', user_id: user.id, grant_id: randomUUID() });
      res.set('Cache-Control', 'no-store').json({ token, user: { id: user.id, username: user.username } });
    });
  const requireToken = (kind) => (req, res, next) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const row = token && find(kind, token);
    if (!row) return res.status(401).json({ error: 'signed_out' });
    // Devices that stay in use never have to sign in again
    if (row.expires_at < now() + APP_TTL - 24 * 60 * 60) {
      db.prepare('UPDATE oauth_tokens SET expires_at = ? WHERE hash = ?').run(now() + APP_TTL, row.hash);
    }
    req.device = { userId: row.user_id, signOut: () => db.prepare('DELETE FROM oauth_tokens WHERE hash = ?').run(row.hash) };
    next();
  };

  const issueWatch = (userId) => put('watch', APP_TTL, { client_id: 'fitcoach-watch', user_id: userId, grant_id: randomUUID() });

  const cleanup = () => db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now());
  return { provider, router, limit, requireApp: requireToken('app'), requireWatch: requireToken('watch'), issueWatch, cleanup };
}

export const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function sendHtml(res, body, { formTarget = '', lang = 'tr' } = {}) {
  res.set({
    'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`
  }).type('html').send(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FitCoach</title><style>
:root{color-scheme:light dark}body{font:16px system-ui;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px}
form,main{width:100%;max-width:340px;display:grid;gap:14px}h1{margin:0;font-size:24px}p{margin:0;opacity:.8}
label{display:grid;gap:6px;font-size:14px}input,button{font:inherit;padding:12px;border-radius:10px;border:1px solid #8886}
label.check{grid-template-columns:auto 1fr;gap:10px;align-items:start}label small{opacity:.75}
fieldset{border:0;margin:0;padding:0;display:grid;gap:12px}legend{padding:0 0 10px;font-weight:600}a{color:inherit}
button{background:#00695c;color:#fff;border:0;font-weight:600}.err{color:#d0452f;opacity:1}</style></head><body>
${body}</body></html>`);
}

function sendPage(res, id, redirectUri, failed = false) {
  const target = new URL(redirectUri);
  sendHtml(res, `<form method="post" action="/login"><h1>FitCoach</h1>
<p><b>${target.hostname}</b> antrenmanlarını görmek ve düzenlemek istiyor.<br><small>wants to view and edit your workouts.</small></p>
${failed ? '<p class="err" role="alert">Kullanıcı adı veya şifre yanlış. / Wrong username or password.</p>' : ''}
<input type="hidden" name="request" value="${id}">
<label>Kullanıcı adı / Username<input name="username" autocomplete="username" autocapitalize="none" required autofocus></label>
<label>Şifre / Password<input name="password" type="password" autocomplete="current-password" required></label>
<button>Giriş yap ve izin ver / Sign in and allow</button></form>`, { formTarget: target.origin });
}

function sendResetPage(res, token, username, problem) {
  sendHtml(res, `<form method="post" action="/reset"><h1>Yeni şifre / New password</h1>
${problem ? `<p class="err" role="alert">${problem}</p>` : ''}
<input type="hidden" name="token" value="${escape(token)}">
<label>Kullanıcı adı / Username<input name="username" autocomplete="username" value="${escape(username)}" readonly></label>
<label>Yeni şifre, en az 10 karakter / New password, at least 10 characters<input name="password" type="password" autocomplete="new-password" minlength="10" maxlength="200" required autofocus></label>
<label>Tekrar / Repeat<input name="again" type="password" autocomplete="new-password" minlength="10" maxlength="200" required></label>
<label class="check"><input type="checkbox" name="everywhere" value="1"><span>Tüm cihazlardan, ChatGPT ve Claude'dan çıkış yap / Sign out all devices, ChatGPT and Claude</span></label>
<button>Kaydet / Save</button></form>`);
}
