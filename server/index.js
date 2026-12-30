import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { getConfig } from './config.js';
import { createPool, closePool, initSchema } from './db.js';
import { createAuthMiddleware, provisionAdminUser, provisionDemoFanUser } from './auth.js';
import { WsHub } from './wsHub.js';
import { AiService } from './ai.js';
import { MatchSimulator } from './simulator.js';
import { createAuthRouter } from './routes/auth.js';
import { createMatchesRouter } from './routes/matches.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');

export async function createAppServer(customConfig = null, options = {}) {
  const config = customConfig || getConfig();
  if (!options.skipPoolInit) {
    createPool(config);
  }
  await initSchema();
  await provisionAdminUser(config);
  await provisionDemoFanUser(config);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  const allowedOrigins = new Set(config.corsOrigins || []);
  app.use((req, res, next) => {
    const origin = req.get('Origin');
    if (!origin) return next();

    res.vary('Origin');
    if (!allowedOrigins.has(origin)) {
      if (req.method === 'OPTIONS') return res.sendStatus(403);
      return next();
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Minimal security headers for the API.
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  const server = http.createServer(app);
  const wsHub = new WsHub(server, {
    heartbeatIntervalMs: options.heartbeatIntervalMs || 25000,
    allowedOrigins,
  });
  const aiService = new AiService(config);
  const simulator = new MatchSimulator({ config, wsHub, aiService });
  await simulator.ensureDemoMatch();

  const requireAuth = createAuthMiddleware(config);

  // Exact mandatory health endpoint
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Public runtime info (safe metadata only — NEVER secrets or keys!)
  app.get('/api/meta', (_req, res) => {
    res.status(200).json({
      brand: 'Krikbuzz Live',
      isSimulated: true,
      aiConfigured: aiService.isConfigured(),
      aiProvider: aiService.isConfigured() ? config.aiProvider : 'fallback',
      connectedFans: wsHub.getConnectionCount('demo'),
      overNumbering: '1-indexed (over 1 = legal balls 1-6)',
    });
  });

  app.use('/api/auth', createAuthRouter(config, requireAuth));
  app.use(
    '/api/matches',
    createMatchesRouter({ config, requireAuth, simulator, wsHub, aiService })
  );

  // Unknown API route handler
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Serve built React frontend on the same origin
  if (fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.status(200).send('Krikbuzz Live API is running. Run "npm run build" to serve the React frontend.');
    });
  }

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    console.error('[server] Unhandled error:', err.message);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  if (options.startSimulator !== false) {
    simulator.start();
  }

  return { app, server, wsHub, simulator, aiService, config };
}

// Run directly when executed via `node server/index.js`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    try {
      const config = getConfig();
      const { server, wsHub, simulator } = await createAppServer(config);
      server.listen(config.port, config.host, () => {
        console.log(
          `[server] Krikbuzz Live listening on http://${config.host}:${config.port} (AI: ${config.aiProvider})`
        );
      });

      const shutdown = async () => {
        console.log('[server] Shutting down gracefully...');
        simulator.stop();
        wsHub.close();
        server.close(async () => {
          await closePool();
          process.exit(0);
        });
        setTimeout(() => process.exit(1), 5000).unref();
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    } catch (err) {
      console.error('[server] Fatal startup error:', err.message);
      process.exit(1);
    }
  })();
}
