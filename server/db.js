import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let activePool = null;

function shouldUseSsl(connectionString, sslSetting) {
  if (sslSetting === 'false' || sslSetting === '0' || sslSetting === 'disable') return false;
  if (sslSetting === 'true' || sslSetting === '1' || sslSetting === 'require') {
    return { rejectUnauthorized: false };
  }
  const lower = (connectionString || '').toLowerCase();
  if (lower.includes('localhost') || lower.includes('127.0.0.1') || lower.includes('sslmode=disable')) {
    return false;
  }
  if (
    lower.includes('neon.tech') ||
    lower.includes('supabase.co') ||
    lower.includes('supabase.com') ||
    lower.includes('sslmode=require') ||
    lower.includes('render.com') ||
    lower.includes('railway')
  ) {
    return { rejectUnauthorized: false };
  }
  return false;
}

export function createPool(config) {
  if (!config.databaseUrl) {
    throw new Error(
      'DATABASE_URL environment variable is required. Provide a PostgreSQL connection string (e.g., Neon, Supabase, or local Postgres).'
    );
  }
  const ssl = shouldUseSsl(config.databaseUrl, config.databaseSsl);
  activePool = new Pool({
    connectionString: config.databaseUrl,
    ssl,
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  activePool.on('error', (err) => {
    console.error('[db] Unexpected idle client error:', err.message);
  });
  return activePool;
}

export function setPool(pool) {
  activePool = pool;
}

export function getPool() {
  if (!activePool) {
    throw new Error('Database pool not initialized.');
  }
  return activePool;
}

export async function query(text, params) {
  return getPool().query(text, params);
}

export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('[db] Rollback failed:', rollbackErr.message);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function initSchema(pool = getPool()) {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(sql);
}

export async function closePool() {
  if (activePool) {
    await activePool.end();
    activePool = null;
  }
}
