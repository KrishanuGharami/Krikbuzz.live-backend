// Test database helper:
// - If TEST_DATABASE_URL is explicitly set, runs tests against that dedicated PostgreSQL database using `pg`.
// - Otherwise, runs tests against PGlite (an embedded real PostgreSQL WASM engine)
//   wrapped in a minimal pg.Pool-compatible adapter so tests NEVER touch or pollute
//   a live DATABASE_URL configured in .env.local!

import { PGlite } from '@electric-sql/pglite';
import { createPool, setPool, closePool } from '../../server/db.js';

class PGlitePoolAdapter {
  constructor() {
    this.db = new PGlite();
    this.txChain = Promise.resolve();
  }

  async query(text, params = []) {
    // Support multi-statement schema init when no params are passed
    if (!params || params.length === 0) {
      if (text.includes(';') && text.trim().split(';').filter((s) => s.trim()).length > 1) {
        await this.db.exec(text);
        return { rows: [], rowCount: 0 };
      }
    }
    const res = await this.db.query(text, params);
    return {
      rows: res.rows || [],
      rowCount: typeof res.affectedRows === 'number' ? res.affectedRows : (res.rows?.length || 0),
    };
  }

  async connect() {
    // Serialize transactions on the single PGlite connection so concurrent HTTP/WS requests
    // never interleave BEGIN/COMMIT blocks.
    let releaseQueue;
    const prev = this.txChain;
    this.txChain = new Promise((resolve) => {
      releaseQueue = resolve;
    });
    await prev;

    const db = this.db;
    let released = false;
    return {
      query: async (text, params = []) => {
        const upper = text.trim().toUpperCase();
        if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
          await db.exec(upper);
          return { rows: [], rowCount: 0 };
        }
        const res = await db.query(text, params);
        return {
          rows: res.rows || [],
          rowCount: typeof res.affectedRows === 'number' ? res.affectedRows : (res.rows?.length || 0),
        };
      },
      release: () => {
        if (!released) {
          released = true;
          releaseQueue();
        }
      },
    };
  }

  async end() {
    await this.db.close();
  }
}

export async function setupTestDb() {
  if (process.env.TEST_DATABASE_URL) {
    const pool = createPool({ databaseUrl: process.env.TEST_DATABASE_URL, databaseSsl: 'auto' });
    return { mode: 'pg', pool, cleanup: async () => closePool() };
  }
  const adapter = new PGlitePoolAdapter();
  await adapter.db.waitReady;
  setPool(adapter);
  return { mode: 'pglite', pool: adapter, cleanup: async () => closePool() };
}
