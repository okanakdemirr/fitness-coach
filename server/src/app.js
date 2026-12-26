import { fileURLToPath } from 'node:url';
import express from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAuth, SCOPE } from './auth.js';
import { createMcpServer } from './mcp.js';
import { createApi, cors } from './api.js';
import { createNotifier } from './push.js';
import { createHealth } from './health/health.js';
import { createHealthPage } from './health/page.js';
import { createAutoImport } from './health/workouts.js';
import { createWatch } from './watch.js';

const ICON = fileURLToPath(new URL('../dist/icon.png', import.meta.url));

export function createApp(db, publicUrl, { appOrigins = [], trustProxy = 'loopback', vapid, send, health: healthOptions } = {}) {
  const notifier = createNotifier(db, { vapid, contact: publicUrl.replace(/^http:/, 'https:'), send });
  const health = healthOptions && createHealth(db, healthOptions); // left out: no health data at all
  const importWorkouts = health && createAutoImport(db, health, notifier);
  const issuerUrl = new URL(publicUrl);
  const resourceUrl = new URL('/mcp', issuerUrl);
  const auth = createAuth(db, resourceUrl);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy); // Whose X-Forwarded-For to believe. Tailscale Funnel connects from loopback

  app.use((req, res, next) => {
    const start = Date.now();
    // Path only: query strings and bodies can carry codes and passwords
    const path = req.path;
    res.on('finish', () => console.log(req.method, path, res.statusCode, `${Date.now() - start}ms`));
    next();
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get(['/icon.png', '/favicon.ico'], (_req, res) =>
    res.type('png').set('Cache-Control', 'public, max-age=86400').sendFile(ICON));
  app.use('/api', cors(appOrigins));
  app.use(auth.router);
  if (health) app.use(createHealthPage(db, health, auth.limit));
  const watch = createWatch(db, auth);
  app.use('/watch', watch.router);
  app.use('/api', auth.requireApp, watch.api, createApi(db, notifier, health, publicUrl, importWorkouts));
  // Some clients look for the metadata at the root instead of the /mcp-specific path
  app.get('/.well-known/oauth-protected-resource', (_req, res) => res.redirect(307, '/.well-known/oauth-protected-resource/mcp'));
  app.use(mcpAuthRouter({
    provider: auth.provider, issuerUrl, resourceServerUrl: resourceUrl, scopesSupported: [SCOPE], resourceName: 'FitCoach',
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 }
  }));

  app.use('/mcp', requireBearerAuth({
    verifier: auth.provider, requiredScopes: [SCOPE], expectedResource: resourceUrl,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl)
  }));
  app.post('/mcp', express.json({ limit: '256kb' }), async (req, res) => {
    const server = createMcpServer(db, req.auth.extra.userId, notifier.schedule, publicUrl, health);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => res.status(405).set('Allow', 'POST').end());

  app.use((err, _req, res, _next) => {
    if (!err.status || err.status >= 500) console.error(err);
    if (!res.headersSent) res.status(err.status || 500).json({ error: 'request_failed' });
  });
  return { app, cleanup: () => { auth.cleanup(); health?.cleanup(); }, notifier, health, importWorkouts };
}
