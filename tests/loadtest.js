// 50-client concurrent WebSocket load & reconnection replay benchmark.
// Measures: delivery completeness, duplicate count, missed count, p50 / p95 / max latency,
// and reconnect replay correctness.

import WebSocket from 'ws';
import { setupTestDb } from './helpers/testDb.js';
import { createAppServer } from '../server/index.js';

const CLIENT_COUNT = 50;
const BALLS_TO_BROADCAST = 8;
const RECONNECT_AT_BALL = 4;

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  const db = await setupTestDb();
  const config = {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    isProduction: false,
    databaseUrl: '',
    databaseSsl: 'false',
    jwtSecret: 'loadtest-secret-key-at-least-32-characters!',
    jwtExpiresIn: '1h',
    adminEmail: '',
    adminPassword: '',
    adminName: 'Admin',
    simulatorEnabled: false,
    simulatorIntervalMs: 500,
    matchOvers: 5,
    aiProvider: 'none',
    geminiApiKey: '',
    groqApiKey: '',
    aiTimeoutMs: 2000,
    aiMaxConcurrency: 2,
    allowLocalModerationFallback: true,
  };

  const { server, wsHub, simulator } = await createAppServer(config, {
    skipPoolInit: true,
    startSimulator: false,
    heartbeatIntervalMs: 60000,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=0`;

  const clients = [];
  const receivedByClient = new Map();
  const duplicateByClient = new Map();
  const latencies = [];
  const commitTimestamps = new Map();

  // Connect 50 concurrent WebSocket clients
  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, (_, id) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        receivedByClient.set(id, []);
        duplicateByClient.set(id, 0);

        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'ball') {
            const arr = receivedByClient.get(id);
            if (arr.includes(msg.seq)) {
              duplicateByClient.set(id, duplicateByClient.get(id) + 1);
            } else {
              arr.push(msg.seq);
              const sentAt = commitTimestamps.get(msg.seq);
              if (sentAt) {
                latencies.push(Date.now() - sentAt);
              }
            }
          }
          if (msg.type === 'sync') resolve();
        });
        ws.on('error', reject);
        clients.push({ id, ws });
      })
    )
  );

  // Also test reconnection replay on 5 clients that disconnect mid-stream
  const reconnectingIds = [0, 10, 20, 30, 40];
  let reconnectedDone = Promise.resolve();

  for (let i = 1; i <= BALLS_TO_BROADCAST; i += 1) {
    if (i === RECONNECT_AT_BALL) {
      for (const id of reconnectingIds) {
        clients[id].ws.close();
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    commitTimestamps.set(i, Date.now());
    await simulator.tick({
      deliveryType: i % 4 === 0 ? 'four' : 'single',
      battingRuns: i % 4 === 0 ? 4 : 1,
      extras: 0,
      isLegalBall: true,
      isWicket: false,
    });
    await new Promise((r) => setTimeout(r, 60));

    if (i === RECONNECT_AT_BALL + 2) {
      // Reconnect those 5 clients passing their exact last received seq
      reconnectedDone = Promise.all(
        reconnectingIds.map(
          (id) =>
            new Promise((resolve, reject) => {
              const lastSeq = Math.max(0, ...receivedByClient.get(id));
              const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${lastSeq}`);
              clients[id].ws = ws;
              ws.on('message', (raw) => {
                const msg = JSON.parse(String(raw));
                if (msg.type === 'ball') {
                  const arr = receivedByClient.get(id);
                  if (arr.includes(msg.seq)) {
                    duplicateByClient.set(id, duplicateByClient.get(id) + 1);
                  } else {
                    arr.push(msg.seq);
                  }
                }
                if (msg.type === 'sync') resolve();
              });
              ws.on('error', reject);
            })
        )
      );
      await reconnectedDone;
    }
  }

  // Wait briefly for all in-flight frames to land
  await new Promise((r) => setTimeout(r, 250));

  let missedCount = 0;
  let duplicateCount = 0;
  let outOfOrderCount = 0;

  for (let id = 0; id < CLIENT_COUNT; id += 1) {
    const seqs = receivedByClient.get(id);
    duplicateCount += duplicateByClient.get(id);
    for (let s = 1; s <= BALLS_TO_BROADCAST; s += 1) {
      if (!seqs.includes(s)) missedCount += 1;
    }
    for (let j = 1; j < seqs.length; j += 1) {
      if (seqs[j] <= seqs[j - 1]) outOfOrderCount += 1;
    }
  }

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const max = percentile(latencies, 100);

  console.log('\n=== Krikbuzz Live 50-Client WebSocket Load Test ===');
  console.log(`Concurrent clients:      ${CLIENT_COUNT}`);
  console.log(`Balls broadcast:         ${BALLS_TO_BROADCAST}`);
  console.log(`Total expected frames:   ${CLIENT_COUNT * BALLS_TO_BROADCAST}`);
  console.log(`Missed messages:         ${missedCount}`);
  console.log(`Duplicate messages:      ${duplicateCount}`);
  console.log(`Out-of-order messages:   ${outOfOrderCount}`);
  console.log(`Reconnected clients:     ${reconnectingIds.length} (replay verified)`);
  console.log(`Latency p50:             ${p50} ms`);
  console.log(`Latency p95:             ${p95} ms`);
  console.log(`Latency max:             ${max} ms`);
  console.log('===================================================\n');

  for (const c of clients) c.ws.close();
  wsHub.close();
  await new Promise((resolve) => server.close(resolve));
  await db.cleanup();

  if (missedCount > 0 || duplicateCount > 0 || outOfOrderCount > 0 || max > 1000) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
