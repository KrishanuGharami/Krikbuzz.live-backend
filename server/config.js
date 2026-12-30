import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// Load .env.local first (takes precedence over .env, matching Vite's convention),
// then .env as fallback. Never override already-set process.env variables (e.g. hosting env vars).
const envLocalPath = path.join(PROJECT_ROOT, '.env.local');
const envPath = path.join(PROJECT_ROOT, '.env');
if (fs.existsSync(envLocalPath)) {
  dotenv.config({ path: envLocalPath, override: false });
}
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath, override: false });
}

const isProduction = process.env.NODE_ENV === 'production';

// Generate an ephemeral fallback ONLY for non-production local runs if JWT_SECRET is omitted.
// Production should always configure JWT_SECRET explicitly.
let cachedDevJwtSecret = null;
function resolveJwtSecret() {
  const configuredSecret = process.env.JWT_SECRET?.trim() || '';
  const isPlaceholder = configuredSecret.toLowerCase().includes('replace-with');
  if (isProduction && (configuredSecret.length < 32 || isPlaceholder)) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters in production.');
  }
  if (configuredSecret.length >= 16 && !isPlaceholder) {
    return configuredSecret;
  }
  if (!cachedDevJwtSecret) {
    cachedDevJwtSecret = crypto.randomBytes(32).toString('hex');
  }
  return cachedDevJwtSecret;
}

function resolveAiProvider() {
  const explicit = (process.env.AI_PROVIDER || 'auto').toLowerCase().trim();
  if (explicit === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';
  if (explicit === 'groq' && process.env.GROQ_API_KEY) return 'groq';
  if (explicit === 'auto') {
    if (process.env.GEMINI_API_KEY) return 'gemini';
    if (process.env.GROQ_API_KEY) return 'groq';
  }
  return 'none';
}

export function getConfig() {
  const aiProvider = resolveAiProvider();
  const corsOrigins = (process.env.CORS_ORIGINS ||
    (isProduction ? '' : 'http://localhost:5173,http://127.0.0.1:5173'))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (isProduction && corsOrigins.length === 0) {
    throw new Error('CORS_ORIGINS must include the deployed frontend origin in production.');
  }
  return {
    port: Number.parseInt(process.env.PORT || '3000', 10),
    host: '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    isProduction,
    corsOrigins,
    databaseUrl: process.env.DATABASE_URL || '',
    databaseSsl: (process.env.DATABASE_SSL || 'auto').toLowerCase(),
    jwtSecret: resolveJwtSecret(),
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
    adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
    adminPassword: process.env.ADMIN_PASSWORD || '',
    adminName: (process.env.ADMIN_NAME || 'Match Admin').trim(),
    demoFanEmail: (process.env.DEMO_FAN_EMAIL || '').trim().toLowerCase(),
    demoFanPassword: process.env.DEMO_FAN_PASSWORD || '',
    demoFanName: (process.env.DEMO_FAN_NAME || 'Evaluator Fan').trim(),
    simulatorEnabled: (process.env.SIMULATOR_ENABLED ?? 'true').toLowerCase() !== 'false',
    simulatorIntervalMs: Math.min(
      3000,
      Math.max(500, Number.parseInt(process.env.SIMULATOR_INTERVAL_MS || '3000', 10) || 3000)
    ),
    matchOvers: Math.min(20, Math.max(2, Number.parseInt(process.env.MATCH_OVERS || '5', 10) || 5)),
    aiProvider,
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    groqApiKey: process.env.GROQ_API_KEY || '',
    groqModel: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
    aiTimeoutMs: Math.max(1500, Number.parseInt(process.env.AI_TIMEOUT_MS || '6000', 10) || 6000),
    aiMaxConcurrency: Math.max(1, Number.parseInt(process.env.AI_MAX_CONCURRENCY || '2', 10) || 2),
    allowLocalModerationFallback:
      (process.env.ALLOW_LOCAL_MODERATION_FALLBACK || 'false').toLowerCase() === 'true',
  };
}
