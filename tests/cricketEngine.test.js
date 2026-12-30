import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyDelivery,
  calculateRunRate,
  createInitialMatchState,
  formatOvers,
  getBucketForRuns,
  transitionToSecondInnings,
} from '../server/cricketEngine.js';
import { scorePrediction } from '../server/predictions.js';

test('formatOvers displays completed overs plus remaining legal balls', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(1), '0.1');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(13), '2.1');
  assert.equal(formatOvers(30), '5.0');
});

test('calculateRunRate uses (runs * 6) / legalBalls', () => {
  assert.equal(calculateRunRate(0, 0), 0);
  assert.equal(calculateRunRate(12, 6), 12);
  assert.equal(calculateRunRate(10, 12), 5);
  assert.equal(calculateRunRate(25, 10), 15);
});

test('wides and no-balls add extras and do not count toward legal balls', () => {
  let state = createInitialMatchState(1, 5);
  const initialStriker = state.innings1.striker;

  // Wide on first ball of over 1
  let res = applyDelivery(state, { deliveryType: 'wide', battingRuns: 0, extras: 1, isLegalBall: false, isWicket: false });
  state = res.nextState;
  assert.equal(state.innings1.runs, 1);
  assert.equal(state.innings1.extras.wides, 1);
  assert.equal(state.innings1.legalBalls, 0);
  assert.equal(res.delivery.overDisplay, '0.0');
  assert.equal(res.delivery.overNumber, 1); // Locked over is 1!
  assert.equal(res.lockedOver.overNumber, 1);
  assert.equal(state.innings1.striker, initialStriker);

  // No-ball with 4 runs off the bat
  res = applyDelivery(state, { deliveryType: 'no_ball', battingRuns: 4, extras: 1, isLegalBall: false, isWicket: false });
  state = res.nextState;
  assert.equal(state.innings1.runs, 6);
  assert.equal(state.innings1.extras.noBalls, 1);
  assert.equal(state.innings1.legalBalls, 0);
  assert.equal(state.innings1.battingStats[initialStriker].runs, 4);
  assert.equal(state.innings1.battingStats[initialStriker].balls, 1);
});

test('six legal balls complete an over and rotate strike', () => {
  let state = createInitialMatchState(1, 5);
  const opener1 = state.innings1.striker;
  const opener2 = state.innings1.nonStriker;
  const firstBowler = state.innings1.currentBowler;

  // Bowl 1 single -> strike rotates to opener2
  let res = applyDelivery(state, { deliveryType: 'single', battingRuns: 1, extras: 0, isLegalBall: true, isWicket: false });
  state = res.nextState;
  assert.equal(state.innings1.striker, opener2);

  // Bowl 5 dots -> over completes, strike rotates back to opener1, bowler changes
  for (let i = 0; i < 5; i += 1) {
    res = applyDelivery(state, { deliveryType: 'dot', battingRuns: 0, extras: 0, isLegalBall: true, isWicket: false });
    state = res.nextState;
  }
  assert.equal(state.innings1.legalBalls, 6);
  assert.equal(res.delivery.overDisplay, '1.0');
  assert.ok(res.completedOver);
  assert.equal(res.completedOver.overNumber, 1);
  assert.equal(res.completedOver.runs, 1);
  assert.equal(state.innings1.striker, opener1);
  assert.notEqual(state.innings1.currentBowler, firstBowler);
});

test('all-out ends innings 1 and chase completes match in innings 2', () => {
  let state = createInitialMatchState(1, 5);
  let lastRes;
  // Hit a 6 first so target is 7
  lastRes = applyDelivery(state, { deliveryType: 'six', battingRuns: 6, extras: 0, isLegalBall: true, isWicket: false });
  state = lastRes.nextState;

  // Lose 10 wickets
  for (let w = 0; w < 10; w += 1) {
    lastRes = applyDelivery(state, { deliveryType: 'wicket', battingRuns: 0, extras: 0, isLegalBall: true, isWicket: true, wicketType: 'bowled' });
    state = lastRes.nextState;
  }
  assert.equal(lastRes.inningsEnded, true);
  assert.equal(state.innings1.wickets, 10);
  assert.equal(state.target, 7);
  assert.equal(state.status, 'innings_break');

  // Start innings 2 and chase down 7
  state = transitionToSecondInnings(state);
  lastRes = applyDelivery(state, { deliveryType: 'four', battingRuns: 4, extras: 0, isLegalBall: true, isWicket: false });
  state = lastRes.nextState;
  assert.equal(state.status, 'live');
  lastRes = applyDelivery(state, { deliveryType: 'four', battingRuns: 4, extras: 0, isLegalBall: true, isWicket: false });
  state = lastRes.nextState;
  assert.equal(lastRes.matchEnded, true);
  assert.equal(state.status, 'completed');
  assert.equal(state.winner, state.innings2.battingTeam);
});

test('prediction bucket classification and scoring (10 / 3 / 0)', () => {
  assert.equal(getBucketForRuns(0), '0-5');
  assert.equal(getBucketForRuns(5), '0-5');
  assert.equal(getBucketForRuns(6), '6-10');
  assert.equal(getBucketForRuns(10), '6-10');
  assert.equal(getBucketForRuns(11), '11+');
  assert.equal(getBucketForRuns(24), '11+');

  // Exact = 10
  assert.equal(scorePrediction('0-5', '0-5'), 10);
  assert.equal(scorePrediction('6-10', '6-10'), 10);
  assert.equal(scorePrediction('11+', '11+'), 10);
  // Adjacent = 3
  assert.equal(scorePrediction('0-5', '6-10'), 3);
  assert.equal(scorePrediction('6-10', '0-5'), 3);
  assert.equal(scorePrediction('6-10', '11+'), 3);
  assert.equal(scorePrediction('11+', '6-10'), 3);
  // Non-adjacent = 0
  assert.equal(scorePrediction('0-5', '11+'), 0);
  assert.equal(scorePrediction('11+', '0-5'), 0);
});
