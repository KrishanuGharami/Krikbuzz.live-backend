// Safe environment & connectivity verifier for Krikbuzz Live.
// Loads .env.local (priority) and .env (fallback) via server/config.js.
// NEVER prints API keys, passwords, JWT secrets, or connection strings.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { getConfig } from '../server/config.js';
import { createPool, closePool } from '../server/db.js';
import { AiService } from '../server/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const SECRET_LIKE_FRONTEND_VARIABLE =
  /(SECRET|PASSWORD|KEY|DATABASE|TOKEN|CREDENTIAL|PRIVATE|JWT|AUTH|CONNECTION)/i;

function checkNoViteSecrets() {
  const leaked = [];
  const envFiles = fs.readdirSync(rootDir).filter(
    (name) => name === '.env' || (name.startsWith('.env.') && name !== '.env.example')
  );
  for (const name of envFiles) {
    const file = path.join(rootDir, name);
    const parsed = dotenv.parse(fs.readFileSync(file));
    for (const key of Object.keys(parsed)) {
      if (key.startsWith('VITE_') && SECRET_LIKE_FRONTEND_VARIABLE.test(key)) {
        leaked.push(`${name}:${key}`);
      }
    }
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VITE_') && SECRET_LIKE_FRONTEND_VARIABLE.test(key)) {
      leaked.push(`process environment:${key}`);
    }
  }
  return leaked;
}

async function main() {
  console.log('\n=== Krikbuzz Live Environment & Connectivity Check ===');
  console.log(`.env.local exists: ${fs.existsSync(path.join(rootDir, '.env.local'))}`);
  console.log(`.env exists:       ${fs.existsSync(path.join(rootDir, '.env'))}`);

  const leaked = checkNoViteSecrets();
  if (leaked.length > 0) {
    console.error(`[FAIL] Backend secret exposed via VITE_ prefix: ${leaked.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('[OK]   No backend secrets prefixed with VITE_');
  }

  let config;
  try {
    config = getConfig();
  } catch (err) {
    console.error(`[FAIL] Config validation error: ${err.message}`);
    process.exit(1);
  }

  const jwtRaw = process.env.JWT_SECRET || '';
  if (!jwtRaw || jwtRaw.includes('replace-with') || jwtRaw.length < 32) {
    if (config.isProduction) {
      console.error('[FAIL] Production requires a non-placeholder JWT_SECRET of at least 32 characters.');
      process.exitCode = 1;
    } else {
      console.warn('[WARN] JWT_SECRET is not set; a process-local development secret will be used.');
    }
  } else {
    console.log('[OK]   JWT_SECRET configured');
  }

  const adminPass = process.env.ADMIN_PASSWORD || '';
  if (config.adminEmail && (!adminPass || adminPass.includes('replace-with') || adminPass.length < 8)) {
    console.warn('[WARN] ADMIN_EMAIL is set but ADMIN_PASSWORD is missing, short (<8 chars), or a placeholder.');
    process.exitCode = 1;
  } else if (config.adminEmail) {
    console.log('[OK]   ADMIN_EMAIL and ADMIN_PASSWORD configured');
  } else {
    console.log('[INFO] ADMIN_EMAIL not set (optional)');
  }

  // Database connectivity check
  if (!config.databaseUrl) {
    console.error('[FAIL] DATABASE_URL is not set.');
    process.exitCode = 1;
  } else {
    console.log('[INFO] Testing PostgreSQL connectivity ...');
    try {
      const pool = createPool(config);
      await pool.query('SELECT 1');
      console.log('[OK]   PostgreSQL connection successful');
    } catch (err) {
      console.error(`[FAIL] PostgreSQL connection failed (${err.code || err.name || 'unknown error'})`);
      process.exitCode = 1;
    } finally {
      await closePool().catch(() => {});
    }
  }

  // AI provider connectivity check
  const ai = new AiService(config);
  if (!ai.isConfigured()) {
    console.warn('[WARN] No AI API key configured (set GEMINI_API_KEY or GROQ_API_KEY).');
    process.exitCode = 1;
  } else {
    console.log(`[INFO] Testing AI provider "${config.aiProvider}" (model=${ai.getActiveModelName()}) ...`);
    try {
      const reply = await ai.callLlm({
        systemPrompt: 'Reply with the single word OK.',
        userPrompt: 'Ping',
        temperature: 0,
        maxTokens: 10,
      });
      console.log(`[OK]   AI provider "${reply.provider}" responded (${reply.model})`);
    } catch (err) {
      console.error(`[FAIL] AI provider check failed (${err.status || err.name || 'unknown error'})`);
      process.exitCode = 1;
    }
  }

  console.log('======================================================\n');
}

main();
