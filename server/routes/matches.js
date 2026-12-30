import express from 'express';
import { query, withTransaction } from '../db.js';
import { requireAdmin } from '../auth.js';
import { buildScoreboardSnapshot } from '../cricketEngine.js';
import { ALLOWED_BUCKETS, getLeaderboard, getUserPredictions } from '../predictions.js';
import {
  checkChatRateLimit,
  moderateMessage,
  rollbackChatRateLimit,
  validateChatText,
} from '../chat.js';
import { formatBallMessage } from '../wsHub.js';

function formatMatchRow(row) {
  const state = typeof row.state_json === 'string' ? JSON.parse(row.state_json) : row.state_json;
  const scoreboard = buildScoreboardSnapshot(state);
  return {
    id: row.id,
    title: row.title,
    format: row.format,
    isSimulated: Boolean(row.is_simulated),
    status: row.status,
    oversPerInnings: Number(row.overs_per_innings),
    matchCycle: Number(row.match_cycle),
    lastSeq: Number(row.last_seq),
    teamA: row.team_a,
    teamB: row.team_b,
    teamAShort: row.team_a_short,
    teamBShort: row.team_b_short,
    overNumbering: '1-indexed (over 1 = legal balls 1-6)',
    scoreboard,
    updatedAt: row.updated_at,
  };
}

export function createMatchesRouter({ config, requireAuth, simulator, wsHub, aiService }) {
  const router = express.Router();

  // GET /api/matches — returns available matches including always-live "demo"
  router.get('/', async (_req, res) => {
    try {
      const result = await query('SELECT * FROM matches ORDER BY id = $1 DESC, created_at ASC', ['demo']);
      const matches = result.rows.map(formatMatchRow);
      return res.status(200).json({ matches });
    } catch (err) {
      console.error('[matches] GET / error:', err.message);
      return res.status(500).json({ error: 'Failed to load matches.' });
    }
  });

  // GET /api/matches/:id — full match metadata, scoreboard snapshot, recent balls, summaries
  router.get('/:id', async (req, res) => {
    try {
      const matchId = req.params.id;
      const result = await query('SELECT * FROM matches WHERE id = $1', [matchId]);
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }
      const match = formatMatchRow(result.rows[0]);
      const summariesRes = await query(
        `SELECT match_cycle, innings, batting_team, total_runs, wickets, overs_display,
                run_rate, highlights, source, model, created_at
         FROM innings_summaries
         WHERE match_id = $1 AND match_cycle = $2
         ORDER BY innings ASC`,
        [matchId, match.matchCycle]
      );
      const summaries = summariesRes.rows.map((s) => ({
        matchCycle: Number(s.match_cycle),
        innings: Number(s.innings),
        battingTeam: s.batting_team,
        totalRuns: Number(s.total_runs),
        wickets: Number(s.wickets),
        oversDisplay: s.overs_display,
        runRate: Number(s.run_rate),
        highlights: typeof s.highlights === 'string' ? JSON.parse(s.highlights) : s.highlights,
        source: s.source,
        model: s.model,
        createdAt: s.created_at,
      }));
      return res.status(200).json({ match, summaries });
    } catch (err) {
      console.error('[matches] GET /:id error:', err.message);
      return res.status(500).json({ error: 'Failed to load match.' });
    }
  });

  // GET /api/matches/:id/balls?since=SEQ — exact mandatory contract
  router.get('/:id/balls', async (req, res) => {
    try {
      const matchId = req.params.id;
      const rawSince = req.query.since;
      const sinceText = rawSince === undefined ? '0' : String(rawSince);
      const since = Number(sinceText);
      if (!/^\d+$/.test(sinceText) || !Number.isSafeInteger(since) || since < 0) {
        return res.status(400).json({ error: 'Query parameter "since" must be a non-negative integer.' });
      }

      const exists = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }

      const result = await query(
        `SELECT * FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, since]
      );

      return res.status(200).json({ balls: result.rows.map(formatBallMessage) });
    } catch (err) {
      console.error('[matches] GET /:id/balls error:', err.message);
      return res.status(500).json({ error: 'Failed to load balls.' });
    }
  });

  // POST /api/matches/:id/predictions — exact mandatory contract
  // Body: {"innings":1,"over":2,"bucket":"6-10"}
  // Over numbering convention: 1-indexed (over 1 = legal balls 1..6).
  router.post('/:id/predictions', requireAuth, async (req, res) => {
    try {
      const matchId = req.params.id;
      const innings = Number(req.body?.innings);
      const over = Number(req.body?.over);
      const bucket = String(req.body?.bucket || '').trim();

      if (![1, 2].includes(innings)) {
        return res.status(400).json({ error: 'Innings must be 1 or 2.' });
      }
      if (!Number.isInteger(over) || over < 1) {
        return res.status(400).json({ error: 'Over must be a 1-indexed positive integer (1, 2, ...).' });
      }
      if (!ALLOWED_BUCKETS.includes(bucket)) {
        return res.status(400).json({ error: `Bucket must be one of: ${ALLOWED_BUCKETS.join(', ')}.` });
      }

      const outcome = await withTransaction(async (client) => {
        const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        if (matchRes.rows.length === 0) {
          return { status: 404, error: 'Match not found.' };
        }
        const match = matchRes.rows[0];
        const state = typeof match.state_json === 'string' ? JSON.parse(match.state_json) : match.state_json;
        const matchCycle = Number(match.match_cycle);
        const maxOvers = Number(match.overs_per_innings);

        if (over > maxOvers) {
          return {
            status: 400,
            error: `Over must be between 1 and ${maxOvers} for this T${maxOvers} match.`,
          };
        }

        if (state.status === 'completed') {
          return { status: 409, error: 'Current match cycle has ended. Predictions open when the next cycle starts.' };
        }

        if (innings < state.currentInnings) {
          return { status: 409, error: `Predictions for Innings ${innings} are closed.` };
        }

        // Server-side atomic lock check: reject if ANY delivery (including wide/no-ball) has occurred in target over!
        const startedRes = await client.query(
          `SELECT id FROM balls
           WHERE match_id = $1 AND match_cycle = $2 AND innings = $3 AND over_number = $4
           LIMIT 1`,
          [matchId, matchCycle, innings, over]
        );
        if (startedRes.rows.length > 0) {
          return {
            status: 409,
            error: `Predictions for Innings ${innings}, Over ${over} are locked because the over has already started.`,
          };
        }

        // Prevent duplicate prediction for same user + matchCycle + innings + over
        const dupRes = await client.query(
          `SELECT id FROM predictions
           WHERE match_id = $1 AND user_id = $2 AND match_cycle = $3 AND innings = $4 AND over_number = $5`,
          [matchId, req.user.id, matchCycle, innings, over]
        );
        if (dupRes.rows.length > 0) {
          return {
            status: 409,
            error: `You have already submitted a prediction for Innings ${innings}, Over ${over}.`,
          };
        }

        const inserted = await client.query(
          `INSERT INTO predictions (match_id, user_id, match_cycle, innings, over_number, bucket, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending')
           RETURNING id, match_id, match_cycle, innings, over_number, bucket, status, created_at`,
          [matchId, req.user.id, matchCycle, innings, over, bucket]
        );

        const row = inserted.rows[0];
        return {
          status: 201,
          prediction: {
            id: Number(row.id),
            matchId: row.match_id,
            matchCycle: Number(row.match_cycle),
            innings: Number(row.innings),
            over: Number(row.over_number),
            bucket: row.bucket,
            status: row.status,
            createdAt: row.created_at,
          },
        };
      });

      if (outcome.error) {
        return res.status(outcome.status).json({ error: outcome.error });
      }
      return res.status(201).json({ prediction: outcome.prediction });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Duplicate prediction for this over is not allowed.' });
      }
      console.error('[matches] POST /:id/predictions error:', err.message);
      return res.status(500).json({ error: 'Failed to submit prediction.' });
    }
  });

  // GET /api/matches/:id/predictions/me — current authenticated user's predictions
  router.get('/:id/predictions/me', requireAuth, async (req, res) => {
    try {
      const exists = await query('SELECT id FROM matches WHERE id = $1', [req.params.id]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }
      const predictions = await getUserPredictions(req.params.id, req.user.id);
      return res.status(200).json({ predictions });
    } catch (err) {
      console.error('[matches] GET /:id/predictions/me error:', err.message);
      return res.status(500).json({ error: 'Failed to load your predictions.' });
    }
  });

  // GET /api/matches/:id/leaderboard — exact mandatory contract
  router.get('/:id/leaderboard', async (req, res) => {
    try {
      const matchId = req.params.id;
      const exists = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }
      const leaderboard = await getLeaderboard(matchId);
      return res.status(200).json({ matchId, leaderboard });
    } catch (err) {
      console.error('[matches] GET /:id/leaderboard error:', err.message);
      return res.status(500).json({ error: 'Failed to load leaderboard.' });
    }
  });

  // GET /api/matches/:id/chat — recent approved chat messages
  router.get('/:id/chat', async (req, res) => {
    try {
      const matchId = req.params.id;
      const exists = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }
      const result = await query(
        `SELECT id, match_id, user_id, user_name, text, moderation_mode, created_at
         FROM chat_messages
         WHERE match_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT 60`,
        [matchId]
      );
      const messages = result.rows.reverse().map((r) => ({
        id: Number(r.id),
        matchId: r.match_id,
        userId: Number(r.user_id),
        userName: r.user_name,
        text: r.text,
        moderationMode: r.moderation_mode,
        timestamp: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      }));
      return res.status(200).json({ messages });
    } catch (err) {
      console.error('[matches] GET /:id/chat error:', err.message);
      return res.status(500).json({ error: 'Failed to load chat messages.' });
    }
  });

  // POST /api/matches/:id/chat — exact mandatory contract
  // Request: {"text":"Great shot!"}
  // Returns 429 when rate-limited (5 per rolling 10s), 422 for abusive content.
  router.post('/:id/chat', requireAuth, async (req, res) => {
    try {
      const matchId = req.params.id;
      const exists = await query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found.' });
      }

      const validated = validateChatText(req.body?.text);
      if (!validated.valid) {
        return res.status(400).json({ error: validated.error });
      }

      const limit = checkChatRateLimit(req.user.id);
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfterSec));
        return res.status(429).json({
          error: `Rate limit exceeded. Maximum 5 messages per 10 seconds. Try again in ${limit.retryAfterSec}s.`,
          retryAfterSec: limit.retryAfterSec,
        });
      }

      const mod = await moderateMessage(validated.text, aiService, config);
      if (!mod.allowed) {
        // Note: Rejected abusive attempts STILL count toward the rolling 5/10s submission limit;
        // only roll back on 503 infrastructure outage.
        if (mod.status === 503) {
          rollbackChatRateLimit(req.user.id);
        }
        return res.status(mod.status).json({
          error: mod.reason,
          moderationMode: mod.mode,
        });
      }

      const inserted = await query(
        `INSERT INTO chat_messages (match_id, user_id, user_name, text, moderation_status, moderation_mode)
         VALUES ($1, $2, $3, $4, 'approved', $5)
         RETURNING id, match_id, user_id, user_name, text, moderation_mode, created_at`,
        [matchId, req.user.id, req.user.name, validated.text, mod.mode]
      );

      const row = inserted.rows[0];
      const message = {
        id: Number(row.id),
        matchId: row.match_id,
        userId: Number(row.user_id),
        userName: row.user_name,
        text: row.text,
        moderationMode: row.moderation_mode,
        timestamp: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      };

      wsHub?.broadcastEvent(matchId, { type: 'chat', ...message });
      return res.status(201).json({ message });
    } catch (err) {
      console.error('[matches] POST /:id/chat error:', err.message);
      return res.status(500).json({ error: 'Failed to submit chat message.' });
    }
  });

  // POST /api/matches/:id/ask — exact mandatory contract
  // Request: {"question":"Who is the top scorer?"}
  // Response: {"answer":"Grounded answer from stored match data"}
  router.post('/:id/ask', async (req, res) => {
    try {
      const matchId = req.params.id;
      const result = await aiService.askMatch(matchId, req.body?.question);
      if (result.error) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      return res.status(200).json({
        answer: result.answer,
        source: result.source,
        ...(result.model ? { model: result.model } : {}),
      });
    } catch (err) {
      console.error('[matches] POST /:id/ask error:', err.message);
      return res.status(500).json({ error: 'Failed to answer match question.' });
    }
  });

  // POST /api/matches/:id/simulate — admin-only simulator control
  router.post('/:id/simulate', requireAuth, requireAdmin, async (req, res) => {
    try {
      const matchId = req.params.id;
      if (matchId !== simulator.matchId) {
        return res.status(404).json({ error: 'Simulated match not found.' });
      }

      const action = String(req.body?.action || 'step').toLowerCase();
      if (action === 'pause') {
        simulator.pause();
        return res.status(200).json({ status: 'paused', matchId });
      }
      if (action === 'resume') {
        simulator.resume();
        return res.status(200).json({ status: 'running', matchId });
      }
      if (action === 'reset_cycle') {
        const result = await simulator.resetCycle();
        return res.status(200).json({ status: 'cycle_reset', matchId, ...result });
      }
      if (action === 'step') {
        const forcedOutcome = req.body?.outcome || null;
        const result = await simulator.tick(forcedOutcome);
        if (!result) {
          return res.status(409).json({ error: 'A simulator delivery is already in progress.' });
        }
        return res.status(200).json({ status: 'stepped', matchId, result });
      }
      return res.status(400).json({ error: 'Invalid action. Use step, pause, resume, or reset_cycle.' });
    } catch (err) {
      console.error('[matches] POST /:id/simulate error:', err.message);
      return res.status(500).json({ error: 'Simulator action failed.' });
    }
  });

  return router;
}
