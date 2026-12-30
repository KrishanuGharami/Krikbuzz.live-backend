import { query, withTransaction } from './db.js';
import {
  TEAM_A,
  TEAM_B,
  applyDelivery,
  buildScoreboardSnapshot,
  createInitialMatchState,
  generateRandomDeliveryOutcome,
  transitionToSecondInnings,
} from './cricketEngine.js';
import {
  getLeaderboard,
  lockPredictionsForOver,
  settlePredictionsForOver,
  voidUnbowledOverPredictions,
} from './predictions.js';
import { formatBallMessage } from './wsHub.js';

export const DEMO_MATCH_ID = 'demo';

export class MatchSimulator {
  constructor({ config, wsHub, aiService }) {
    this.config = config;
    this.wsHub = wsHub;
    this.aiService = aiService;
    this.timer = null;
    this.isTicking = false;
    this.isPaused = false;
    this.matchId = DEMO_MATCH_ID;
  }

  async ensureDemoMatch() {
    const existing = await query('SELECT * FROM matches WHERE id = $1', [this.matchId]);
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      // Verify last_seq is at least MAX(seq) from balls for safety across restarts
      const maxRes = await query('SELECT COALESCE(MAX(seq), 0)::bigint AS max_seq FROM balls WHERE match_id = $1', [
        this.matchId,
      ]);
      const maxBallSeq = Number(maxRes.rows[0].max_seq || 0);
      if (maxBallSeq > Number(row.last_seq)) {
        await query('UPDATE matches SET last_seq = $1, updated_at = NOW() WHERE id = $2', [
          maxBallSeq,
          this.matchId,
        ]);
      }
      return row;
    }

    const initialState = createInitialMatchState(1, this.config.matchOvers);
    const inserted = await query(
      `INSERT INTO matches (
         id, title, format, is_simulated, status, overs_per_innings,
         match_cycle, last_seq, team_a, team_b, team_a_short, team_b_short, state_json
       )
       VALUES ($1, $2, $3, TRUE, 'live', $4, 1, 0, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [
        this.matchId,
        `${TEAM_A.name} vs ${TEAM_B.name}`,
        `T${this.config.matchOvers} Simulated`,
        this.config.matchOvers,
        TEAM_A.name,
        TEAM_B.name,
        TEAM_A.short,
        TEAM_B.short,
        JSON.stringify(initialState),
      ]
    );
    if (inserted.rows.length > 0) return inserted.rows[0];
    const retry = await query('SELECT * FROM matches WHERE id = $1', [this.matchId]);
    return retry.rows[0];
  }

  start() {
    if (this.timer) return;
    if (!this.config.simulatorEnabled) {
      console.log('[simulator] Automatic simulator disabled via SIMULATOR_ENABLED=false.');
      return;
    }
    console.log(`[simulator] Starting live demo simulator (interval: ${this.config.simulatorIntervalMs}ms).`);
    this.timer = setInterval(() => {
      if (!this.isPaused && !this.isTicking) {
        this.tick().catch((err) => {
          console.error('[simulator] Tick error:', err.message);
        });
      }
    }, this.config.simulatorIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pause() {
    this.isPaused = true;
  }

  resume() {
    this.isPaused = false;
  }

  async resetCycle() {
    const result = await withTransaction(async (client) => {
      const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [this.matchId]);
      if (matchRes.rows.length === 0) throw new Error('Match not found');
      const match = matchRes.rows[0];
      const nextCycle = Number(match.match_cycle) + 1;
      const newState = createInitialMatchState(nextCycle, Number(match.overs_per_innings));
      // Sequence counter (last_seq) is intentionally NOT reset!
      await client.query(
        `UPDATE matches
         SET match_cycle = $1, status = 'live', state_json = $2::jsonb, updated_at = NOW()
         WHERE id = $3`,
        [nextCycle, JSON.stringify(newState), this.matchId]
      );
      return { matchCycle: nextCycle, scoreboard: buildScoreboardSnapshot(newState) };
    });

    this.wsHub?.broadcastEvent(this.matchId, {
      type: 'match_cycle',
      matchId: this.matchId,
      ...result,
    });
    return result;
  }

  /**
   * Advance the match by one tick (or forced delivery when forcedOutcome is passed by tests/admin).
   * Persists ball, locks/settles predictions atomically, commits DB transaction, THEN broadcasts via WebSocket.
   * AI commentary and innings summaries run asynchronously after the ball is broadcast.
   */
  async tick(forcedOutcome = null) {
    if (this.isTicking) return null;
    this.isTicking = true;

    try {
      const txResult = await withTransaction(async (client) => {
        const matchRes = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [this.matchId]);
        if (matchRes.rows.length === 0) return null;

        const match = matchRes.rows[0];
        const prevState = typeof match.state_json === 'string' ? JSON.parse(match.state_json) : match.state_json;
        const currentCycle = Number(match.match_cycle);

        // Handle short breaks between innings / match cycles cleanly without resetting seq
        if (!forcedOutcome && prevState.status === 'innings_break') {
          if ((prevState.pauseTicksRemaining || 0) > 1) {
            const waiting = structuredClone(prevState);
            waiting.pauseTicksRemaining -= 1;
            await client.query('UPDATE matches SET state_json = $1::jsonb, updated_at = NOW() WHERE id = $2', [
              JSON.stringify(waiting),
              this.matchId,
            ]);
            return { type: 'break_wait' };
          }
          const inn2State = transitionToSecondInnings(prevState);
          await client.query(
            `UPDATE matches SET status = 'live', state_json = $1::jsonb, updated_at = NOW() WHERE id = $2`,
            [JSON.stringify(inn2State), this.matchId]
          );
          return {
            type: 'innings_start',
            innings: 2,
            scoreboard: buildScoreboardSnapshot(inn2State),
          };
        }

        if (!forcedOutcome && prevState.status === 'completed') {
          if ((prevState.pauseTicksRemaining || 0) > 1) {
            const waiting = structuredClone(prevState);
            waiting.pauseTicksRemaining -= 1;
            await client.query('UPDATE matches SET state_json = $1::jsonb, updated_at = NOW() WHERE id = $2', [
              JSON.stringify(waiting),
              this.matchId,
            ]);
            return { type: 'post_match_wait' };
          }
          const nextCycle = currentCycle + 1;
          const freshState = createInitialMatchState(nextCycle, Number(match.overs_per_innings));
          // Keep last_seq untouched so seq is globally monotonic across cycles!
          await client.query(
            `UPDATE matches SET match_cycle = $1, status = 'live', state_json = $2::jsonb, updated_at = NOW() WHERE id = $3`,
            [nextCycle, JSON.stringify(freshState), this.matchId]
          );
          return {
            type: 'new_cycle',
            matchCycle: nextCycle,
            scoreboard: buildScoreboardSnapshot(freshState),
          };
        }

        // If admin forces a step during break/completed, advance cleanly first
        let activePrevState = prevState;
        let activeCycle = currentCycle;
        if (forcedOutcome && prevState.status === 'innings_break') {
          activePrevState = transitionToSecondInnings(prevState);
        } else if (forcedOutcome && prevState.status === 'completed') {
          activeCycle = currentCycle + 1;
          activePrevState = createInitialMatchState(activeCycle, Number(match.overs_per_innings));
        }

        const nextSeq = Number(match.last_seq) + 1;
        const outcome = forcedOutcome || generateRandomDeliveryOutcome();

        const applied = applyDelivery(activePrevState, outcome, {
          seq: nextSeq,
          inningsBreakTicks: 2,
          postMatchTicks: 3,
        });

        const d = applied.delivery;

        // 1. Persist delivery BEFORE broadcasting
        const insertRes = await client.query(
          `INSERT INTO balls (
             match_id, match_cycle, seq, innings, over_number, ball_in_over,
             legal_ball_count, over_display, batting_team, bowling_team,
             batter, non_striker, bowler, batting_runs, extras, total_runs,
             is_wicket, wicket_type, dismissed_batter, delivery_type, is_legal_ball,
             commentary, commentary_source, scoreboard_snapshot
           )
           VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10,
             $11, $12, $13, $14, $15, $16,
             $17, $18, $19, $20, $21,
             $22, 'pending', $23::jsonb
           )
           RETURNING *`,
          [
            this.matchId,
            activeCycle,
            nextSeq,
            d.innings,
            d.overNumber,
            d.ballInOver,
            d.legalBallCount,
            d.overDisplay,
            d.battingTeam,
            d.bowlingTeam,
            d.batter,
            d.nonStriker,
            d.bowler,
            d.battingRuns,
            d.extras,
            d.totalRuns,
            d.isWicket,
            d.wicketType,
            d.dismissedBatter,
            d.deliveryType,
            d.isLegalBall,
            d.commentary,
            JSON.stringify(applied.scoreboardSnapshot),
          ]
        );

        // 2. Persist updated match state & monotonic last_seq
        await client.query(
          `UPDATE matches
           SET match_cycle = $1,
               last_seq = $2,
               status = $3,
               state_json = $4::jsonb,
               updated_at = NOW()
           WHERE id = $5`,
          [
            activeCycle,
            nextSeq,
            applied.nextState.status,
            JSON.stringify(applied.nextState),
            this.matchId,
          ]
        );

        // 3. Atomically lock predictions for the target over on its very first delivery (including wides/no-balls)
        const lockedCount = await lockPredictionsForOver(
          client,
          this.matchId,
          activeCycle,
          applied.lockedOver.innings,
          applied.lockedOver.overNumber
        );

        // 4. Settle predictions if over completed OR innings ended during a partial over
        let settlement = null;
        if (applied.completedOver) {
          settlement = await settlePredictionsForOver(
            client,
            this.matchId,
            activeCycle,
            applied.completedOver.innings,
            applied.completedOver.overNumber,
            applied.completedOver.runs
          );
        } else if (applied.partialOverAtEnd) {
          settlement = await settlePredictionsForOver(
            client,
            this.matchId,
            activeCycle,
            applied.partialOverAtEnd.innings,
            applied.partialOverAtEnd.overNumber,
            applied.partialOverAtEnd.runs
          );
        }

        if (applied.inningsEnded) {
          await voidUnbowledOverPredictions(
            client,
            this.matchId,
            activeCycle,
            d.innings,
            d.overNumber
          );
        }

        const updatedLeaderboard =
          settlement && settlement.settledCount > 0 ? await getLeaderboard(this.matchId, client) : null;

        return {
          type: 'ball',
          ballRow: insertRes.rows[0],
          delivery: d,
          matchCycle: activeCycle,
          scoreboardSnapshot: applied.scoreboardSnapshot,
          lockedOver: applied.lockedOver,
          lockedCount,
          settlement,
          updatedLeaderboard,
          inningsEnded: applied.inningsEnded,
          inningsNumberEnded: applied.inningsNumberEnded,
          matchEnded: applied.matchEnded,
        };
      });

      if (!txResult) return null;

      if (txResult.type === 'innings_start') {
        this.wsHub?.broadcastEvent(this.matchId, {
          type: 'match_status',
          matchId: this.matchId,
          status: 'live',
          currentInnings: txResult.innings,
          scoreboard: txResult.scoreboard,
        });
        return txResult;
      }

      if (txResult.type === 'new_cycle') {
        this.wsHub?.broadcastEvent(this.matchId, {
          type: 'match_cycle',
          matchId: this.matchId,
          matchCycle: txResult.matchCycle,
          scoreboard: txResult.scoreboard,
        });
        return txResult;
      }

      if (txResult.type !== 'ball') return txResult;

      // Broadcast persisted ball IMMEDIATELY without waiting for AI commentary!
      const ballMessage = formatBallMessage(txResult.ballRow);
      this.wsHub?.broadcastBall(this.matchId, ballMessage);

      // Broadcast prediction lock notification if any predictions locked
      if (txResult.lockedCount > 0) {
        this.wsHub?.broadcastEvent(this.matchId, {
          type: 'prediction_locked',
          matchId: this.matchId,
          matchCycle: txResult.matchCycle,
          innings: txResult.lockedOver.innings,
          over: txResult.lockedOver.overNumber,
        });
      }

      // Broadcast updated leaderboard after settling predictions
      if (txResult.updatedLeaderboard) {
        this.wsHub?.broadcastEvent(this.matchId, {
          type: 'leaderboard',
          matchId: this.matchId,
          leaderboard: txResult.updatedLeaderboard,
          settledOver: txResult.delivery.overNumber,
          settledInnings: txResult.delivery.innings,
        });
      }

      // Fire-and-forget async AI commentary (never blocks ball broadcast)
      if (this.aiService) {
        this.generateAndBroadcastCommentary(ballMessage, txResult.scoreboardSnapshot).catch((err) => {
          console.error('[simulator] Async commentary error:', err.message);
        });
      }

      // Fire-and-forget G2 AI Innings Summary when an innings finishes
      if (txResult.inningsEnded && this.aiService) {
        this.generateAndBroadcastInningsSummary(
          txResult.matchCycle,
          txResult.inningsNumberEnded,
          txResult.scoreboardSnapshot
        ).catch((err) => {
          console.error('[simulator] Async innings summary error:', err.message);
        });
      }

      return ballMessage;
    } finally {
      this.isTicking = false;
    }
  }

  async generateAndBroadcastCommentary(ballMessage, scoreboardSnapshot) {
    const aiResult = await this.aiService.generateBallCommentary({
      ...ballMessage,
      scoreboardSnapshot,
    });

    await query(
      `UPDATE balls
       SET commentary = $1, commentary_source = $2, commentary_model = $3
       WHERE match_id = $4 AND seq = $5`,
      [aiResult.commentary, aiResult.source, aiResult.model, this.matchId, ballMessage.seq]
    );

    this.wsHub?.broadcastEvent(this.matchId, {
      type: 'commentary',
      matchId: this.matchId,
      seq: ballMessage.seq,
      commentary: aiResult.commentary,
      commentarySource: aiResult.source,
      commentaryModel: aiResult.model,
    });
  }

  async generateAndBroadcastInningsSummary(matchCycle, inningsNumber, scoreboardSnapshot) {
    const inn = inningsNumber === 1 ? scoreboardSnapshot.innings1 : scoreboardSnapshot.innings2;
    const totalFours = inn.battingCard.reduce((sum, p) => sum + (p.fours || 0), 0);
    const totalSixes = inn.battingCard.reduce((sum, p) => sum + (p.sixes || 0), 0);
    const topBatters = [...inn.battingCard].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const topBowlers = [...inn.bowlingCard].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded);

    const summary = await this.aiService.generateInningsSummary(
      inn,
      topBatters,
      topBowlers,
      totalSixes,
      totalFours
    );

    await query(
      `INSERT INTO innings_summaries (
         match_id, match_cycle, innings, batting_team, total_runs, wickets,
         overs_display, run_rate, highlights, source, model
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
       ON CONFLICT (match_id, match_cycle, innings) DO UPDATE
       SET highlights = EXCLUDED.highlights, source = EXCLUDED.source, model = EXCLUDED.model`,
      [
        this.matchId,
        matchCycle,
        inningsNumber,
        inn.battingTeam,
        inn.runs,
        inn.wickets,
        inn.oversDisplay,
        inn.runRate,
        JSON.stringify(summary.highlights),
        summary.source,
        summary.model,
      ]
    );

    this.wsHub?.broadcastEvent(this.matchId, {
      type: 'innings_summary',
      matchId: this.matchId,
      matchCycle,
      innings: inningsNumber,
      battingTeam: inn.battingTeam,
      totalRuns: inn.runs,
      wickets: inn.wickets,
      oversDisplay: inn.oversDisplay,
      runRate: inn.runRate,
      highlights: summary.highlights,
      source: summary.source,
      model: summary.model,
    });
  }
}
