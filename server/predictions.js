import { query } from './db.js';
import { getBucketForRuns } from './cricketEngine.js';

export const ALLOWED_BUCKETS = ['0-5', '6-10', '11+'];

export function scorePrediction(predictedBucket, actualBucket) {
  const predIdx = ALLOWED_BUCKETS.indexOf(predictedBucket);
  const actualIdx = ALLOWED_BUCKETS.indexOf(actualBucket);
  if (predIdx === -1 || actualIdx === -1) return 0;
  const distance = Math.abs(predIdx - actualIdx);
  if (distance === 0) return 10;
  if (distance === 1) return 3;
  return 0;
}

/**
 * Lock all pending predictions for the given over atomically inside the caller's DB transaction.
 * Called when the FIRST delivery of that over occurs (including wides and no-balls).
 */
export async function lockPredictionsForOver(client, matchId, matchCycle, innings, overNumber) {
  const res = await client.query(
    `UPDATE predictions
     SET status = 'locked', locked_at = COALESCE(locked_at, NOW())
     WHERE match_id = $1
       AND match_cycle = $2
       AND innings = $3
       AND over_number = $4
       AND status = 'pending'
     RETURNING id`,
    [matchId, matchCycle, innings, overNumber]
  );
  return res.rowCount || 0;
}

/**
 * Settle all pending/locked predictions for a completed (or partial-at-innings-end) over.
 * Each prediction is settled exactly once because the WHERE clause restricts to ('pending', 'locked').
 */
export async function settlePredictionsForOver(client, matchId, matchCycle, innings, overNumber, actualRuns) {
  const actualBucket = getBucketForRuns(actualRuns);
  const pendingRows = await client.query(
    `SELECT id, bucket
     FROM predictions
     WHERE match_id = $1
       AND match_cycle = $2
       AND innings = $3
       AND over_number = $4
       AND status IN ('pending', 'locked')`,
    [matchId, matchCycle, innings, overNumber]
  );

  if (pendingRows.rows.length === 0) {
    return { settledCount: 0, actualBucket, actualRuns };
  }

  let settledCount = 0;
  for (const row of pendingRows.rows) {
    const points = scorePrediction(row.bucket, actualBucket);
    const updated = await client.query(
      `UPDATE predictions
       SET status = 'settled',
           actual_runs = $1,
           actual_bucket = $2,
           points = $3,
           locked_at = COALESCE(locked_at, NOW()),
           settled_at = NOW()
       WHERE id = $4 AND status IN ('pending', 'locked')`,
      [actualRuns, actualBucket, points, row.id]
    );
    settledCount += updated.rowCount || 0;
  }

  return { settledCount, actualBucket, actualRuns };
}

/**
 * Mark predictions for unbowled future overs in a finished innings as 'void' (0 points).
 */
export async function voidUnbowledOverPredictions(client, matchId, matchCycle, innings, lastBowledOver) {
  const res = await client.query(
    `UPDATE predictions
     SET status = 'void',
         points = 0,
         settled_at = NOW()
     WHERE match_id = $1
       AND match_cycle = $2
       AND innings = $3
       AND over_number > $4
       AND status IN ('pending', 'locked')`,
    [matchId, matchCycle, innings, lastBowledOver]
  );
  return res.rowCount || 0;
}

export async function getLeaderboard(matchId, clientOrPool = null) {
  const run = clientOrPool ? (sql, params) => clientOrPool.query(sql, params) : query;
  const result = await run(
    `SELECT
       u.id AS user_id,
       u.name,
       COALESCE(SUM(p.points), 0)::int AS points,
       COUNT(*) FILTER (WHERE p.status = 'settled' AND p.points = 10)::int AS exact_hits,
       COUNT(*) FILTER (WHERE p.status = 'settled' AND p.points = 3)::int AS adjacent_hits,
       COUNT(*) FILTER (WHERE p.status = 'settled')::int AS settled_count,
       COUNT(*) FILTER (WHERE p.status IN ('pending', 'locked'))::int AS active_count
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.status IN ('settled', 'pending', 'locked')
     GROUP BY u.id, u.name
     ORDER BY points DESC, exact_hits DESC, adjacent_hits DESC, u.name ASC
     LIMIT 50`,
    [matchId]
  );

  let currentRank = 1;
  return result.rows.map((row, idx) => {
    if (idx > 0) {
      const prev = result.rows[idx - 1];
      if (row.points !== prev.points || row.exact_hits !== prev.exact_hits) {
        currentRank = idx + 1;
      }
    }
    return {
      rank: currentRank,
      userId: Number(row.user_id),
      name: row.name,
      points: Number(row.points),
      exactHits: Number(row.exact_hits),
      correctPredictions: Number(row.exact_hits),
      adjacentHits: Number(row.adjacent_hits),
      settledCount: Number(row.settled_count),
      activeCount: Number(row.active_count),
    };
  });
}

export async function getUserPredictions(matchId, userId) {
  const res = await query(
    `SELECT id, match_id, match_cycle, innings, over_number, bucket, status,
            actual_runs, actual_bucket, points, locked_at, settled_at, created_at
     FROM predictions
     WHERE match_id = $1 AND user_id = $2
     ORDER BY match_cycle DESC, innings DESC, over_number DESC
     LIMIT 40`,
    [matchId, userId]
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    matchId: r.match_id,
    matchCycle: Number(r.match_cycle),
    innings: Number(r.innings),
    over: Number(r.over_number),
    bucket: r.bucket,
    status: r.status,
    actualRuns: r.actual_runs !== null ? Number(r.actual_runs) : null,
    actualBucket: r.actual_bucket,
    points: r.points !== null ? Number(r.points) : null,
    lockedAt: r.locked_at,
    settledAt: r.settled_at,
    createdAt: r.created_at,
  }));
}
