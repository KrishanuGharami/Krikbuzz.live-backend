import { WebSocketServer, WebSocket } from 'ws';
import { query } from './db.js';

export function formatBallMessage(row) {
  const snapshot = typeof row.scoreboard_snapshot === 'string'
    ? JSON.parse(row.scoreboard_snapshot)
    : row.scoreboard_snapshot;

  return {
    type: 'ball',
    matchId: row.match_id,
    matchCycle: Number(row.match_cycle),
    seq: Number(row.seq),
    innings: Number(row.innings),
    overNumber: Number(row.over_number),
    ballInOver: Number(row.ball_in_over),
    legalBallCount: Number(row.legal_ball_count),
    overDisplay: row.over_display,
    battingTeam: row.batting_team,
    bowlingTeam: row.bowling_team,
    batter: row.batter,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    battingRuns: Number(row.batting_runs),
    extras: Number(row.extras),
    totalRuns: Number(row.total_runs),
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type,
    dismissedBatter: row.dismissed_batter,
    deliveryType: row.delivery_type,
    isLegalBall: Boolean(row.is_legal_ball),
    label: row.is_wicket
      ? 'W'
      : row.delivery_type === 'wide'
        ? Number(row.extras) > 1
          ? `${row.extras}Wd`
          : 'Wd'
        : row.delivery_type === 'no_ball'
          ? Number(row.total_runs) > 1
            ? `${row.total_runs}Nb`
            : 'Nb'
          : String(row.batting_runs),
    commentary: row.commentary,
    commentarySource: row.commentary_source || 'fallback',
    commentaryModel: row.commentary_model || null,
    scoreboard: snapshot,
    timestamp: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

export class WsHub {
  constructor(server, options = {}) {
    const allowedOrigins = options.allowedOrigins || new Set();
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      verifyClient: ({ origin }, callback) => callback(!origin || allowedOrigins.has(origin)),
    });
    this.rooms = new Map(); // matchId -> Set<ClientState>
    this.heartbeatIntervalMs = options.heartbeatIntervalMs || 25000;
    this.heartbeatTimer = null;

    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
    this.startHeartbeat();
  }

  getRoom(matchId) {
    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    return room;
  }

  getConnectionCount(matchId) {
    if (matchId) return this.rooms.get(matchId)?.size || 0;
    let total = 0;
    for (const room of this.rooms.values()) total += room.size;
    return total;
  }

  safeSend(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
      } catch (err) {
        console.error('[ws] send error:', err.message);
      }
    }
  }

  async handleConnection(ws, req) {
    const reqUrl = new URL(req.url || '/ws', 'http://localhost');
    const matchId = (reqUrl.searchParams.get('matchId') || 'demo').trim() || 'demo';
    const rawSince = reqUrl.searchParams.get('since');
    const parsedSince = rawSince === null ? 0 : Number(rawSince);
    const since =
      rawSince === null || (/^\d+$/.test(rawSince) && Number.isSafeInteger(parsedSince) && parsedSince >= 0)
        ? parsedSince
        : 0;

    const client = {
      ws,
      matchId,
      isAlive: true,
      replaying: true,
      lastSentSeq: since,
      liveBuffer: [],
      pendingOtherEvents: [],
    };

    // Join the room IMMEDIATELY before async DB replay so no concurrent broadcasts are missed.
    const room = this.getRoom(matchId);
    room.add(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('close', () => {
      room.delete(client);
      if (room.size === 0) this.rooms.delete(matchId);
    });

    ws.on('error', () => {
      room.delete(client);
      if (room.size === 0) this.rooms.delete(matchId);
    });

    ws.on('message', (data) => {
      // Optional lightweight client ping message for browsers/tests
      try {
        const msg = JSON.parse(String(data));
        if (msg && msg.type === 'ping') {
          this.safeSend(ws, { type: 'pong', ts: Date.now() });
        }
      } catch {
        // Ignore non-JSON control messages
      }
    });

    try {
      // Page replay so reconnecting clients do not load unbounded history into memory.
      let replayCursor = since;
      let replayedCount = 0;
      while (ws.readyState === WebSocket.OPEN) {
        const res = await query(
          `SELECT * FROM balls
           WHERE match_id = $1 AND seq > $2
           ORDER BY seq ASC
           LIMIT 500`,
          [matchId, replayCursor]
        );
        if (res.rows.length === 0) break;

        for (const row of res.rows) {
          const msg = formatBallMessage(row);
          if (msg.seq > client.lastSentSeq) {
            this.safeSend(ws, msg);
            client.lastSentSeq = msg.seq;
          }
          replayCursor = msg.seq;
          replayedCount += 1;
        }
        if (res.rows.length < 500) break;
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      // Synchronous drain (NO await inside!) so live buffer flushes atomically in exact seq order.
      client.liveBuffer.sort((a, b) => a.seq - b.seq);
      for (const liveBall of client.liveBuffer) {
        if (liveBall.seq > client.lastSentSeq) {
          this.safeSend(ws, liveBall);
          client.lastSentSeq = liveBall.seq;
        }
      }
      client.liveBuffer.length = 0;

      // Flush non-ball events (commentary updates, chat, leaderboard, innings summaries) received during replay.
      for (const evt of client.pendingOtherEvents) {
        this.safeSend(ws, evt);
      }
      client.pendingOtherEvents.length = 0;

      client.replaying = false;

      this.safeSend(ws, {
        type: 'sync',
        matchId,
        lastSeq: client.lastSentSeq,
        replayedCount,
        serverTime: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[ws] Replay failed:', err.message);
      client.replaying = false;
      client.liveBuffer.length = 0;
      client.pendingOtherEvents.length = 0;
      this.safeSend(ws, { type: 'error', message: 'Failed to replay missed balls.' });
    }
  }

  broadcastBall(matchId, ballMessage) {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;
    const serialized = JSON.stringify(ballMessage);
    let sent = 0;
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (client.replaying) {
        client.liveBuffer.push(ballMessage);
      } else if (ballMessage.seq > client.lastSentSeq) {
        try {
          client.ws.send(serialized);
          client.lastSentSeq = ballMessage.seq;
          sent += 1;
        } catch (err) {
          console.error('[ws] broadcastBall error:', err.message);
        }
      }
    }
    return sent;
  }

  broadcastEvent(matchId, eventPayload) {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return 0;
    const serialized = JSON.stringify(eventPayload);
    let sent = 0;
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (client.replaying) {
        client.pendingOtherEvents.push(eventPayload);
      } else {
        try {
          client.ws.send(serialized);
          sent += 1;
        } catch (err) {
          console.error('[ws] broadcastEvent error:', err.message);
        }
      }
    }
    return sent;
  }

  startHeartbeat() {
    this.heartbeatTimer = setInterval(() => {
      for (const [matchId, room] of this.rooms.entries()) {
        for (const client of room) {
          if (!client.isAlive) {
            room.delete(client);
            try {
              client.ws.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          client.isAlive = false;
          try {
            client.ws.ping();
          } catch {
            room.delete(client);
          }
        }
        if (room.size === 0) this.rooms.delete(matchId);
      }
    }, this.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  close() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const room of this.rooms.values()) {
      for (const client of room) {
        try {
          client.ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
    }
    this.rooms.clear();
    this.wss.close();
  }
}
