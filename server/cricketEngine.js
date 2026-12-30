// Pure, deterministic cricket scoring engine for Krikbuzz Live.
// Over numbering convention: 1-indexed throughout the API, DB, WebSockets, and UI.
//   over 1 => legal balls 1..6 (display 0.1 to 1.0)
//   over 2 => legal balls 7..12 (display 1.1 to 2.0)

export const TEAM_A = {
  name: 'Mumbai Mavericks',
  short: 'MM',
  players: [
    'Aarav Mehta',
    'Rohan Kulkarni',
    'Vikram Nair',
    'Siddharth Rao',
    'Karan Deshmukh',
    'Devansh Patel',
    'Arjun Iyer',
    'Nikhil Verma',
    'Kabir Sharma',
    'Pranav Joshi',
    'Tushar Kapoor',
  ],
  bowlers: ['Arjun Iyer', 'Nikhil Verma', 'Kabir Sharma', 'Pranav Joshi', 'Tushar Kapoor'],
};

export const TEAM_B = {
  name: 'Bengaluru Blazers',
  short: 'BB',
  players: [
    'Ishaan Reddy',
    'Dhruv Menon',
    'Anirudh Gowda',
    'Rishabh Shetty',
    'Varun Krishnan',
    'Aditya Hegde',
    'Harshvardhan Rao',
    'Sameer Khan',
    'Manav Bhat',
    'Yashwant Kumar',
    'Tejas Murthy',
  ],
  bowlers: ['Harshvardhan Rao', 'Sameer Khan', 'Manav Bhat', 'Yashwant Kumar', 'Tejas Murthy'],
};

export function formatOvers(legalBalls) {
  const safe = Math.max(0, Math.floor(legalBalls || 0));
  const completedOvers = Math.floor(safe / 6);
  const remainingBalls = safe % 6;
  return `${completedOvers}.${remainingBalls}`;
}

export function calculateRunRate(totalRuns, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((totalRuns * 6) / legalBalls).toFixed(2));
}

export function calculateStrikeRate(runs, ballsFaced) {
  if (!ballsFaced || ballsFaced <= 0) return 0;
  return Number(((runs * 100) / ballsFaced).toFixed(1));
}

export function calculateEconomy(runsConceded, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runsConceded * 6) / legalBalls).toFixed(2));
}

export function getBucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function emptyBattingCard(team) {
  const card = {};
  for (const name of team.players) {
    card[name] = {
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      isOut: false,
      dismissal: 'not out',
      order: null,
    };
  }
  return card;
}

function emptyBowlingCard(team) {
  const card = {};
  for (const name of team.bowlers) {
    card[name] = {
      name,
      legalBalls: 0,
      runsConceded: 0,
      wickets: 0,
      wides: 0,
      noBalls: 0,
    };
  }
  return card;
}

function createInningsState(inningsNumber, battingTeam, bowlingTeam, maxOvers) {
  const battingStats = emptyBattingCard(battingTeam);
  const striker = battingTeam.players[0];
  const nonStriker = battingTeam.players[1];
  battingStats[striker].order = 1;
  battingStats[nonStriker].order = 2;

  return {
    inningsNumber,
    battingTeam: battingTeam.name,
    battingTeamShort: battingTeam.short,
    bowlingTeam: bowlingTeam.name,
    bowlingTeamShort: bowlingTeam.short,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    maxOvers,
    maxLegalBalls: maxOvers * 6,
    extras: { total: 0, wides: 0, noBalls: 0 },
    striker,
    nonStriker,
    nextBatterIndex: 2,
    currentBowlerIndex: 0,
    currentBowler: bowlingTeam.bowlers[0],
    overRuns: {}, // key: 1-indexed over number -> total runs (including extras)
    battingStats,
    bowlingStats: emptyBowlingCard(bowlingTeam),
    completed: false,
    fallOfWickets: [],
    lastOverSummary: null,
  };
}

export function createInitialMatchState(matchCycle = 1, oversPerInnings = 5) {
  // Alternate who bats first across cycles for variety
  const swapOrder = matchCycle % 2 === 0;
  const firstBatting = swapOrder ? TEAM_B : TEAM_A;
  const firstBowling = swapOrder ? TEAM_A : TEAM_B;

  return {
    matchCycle,
    oversPerInnings,
    maxLegalBalls: oversPerInnings * 6,
    status: 'live', // 'live' | 'innings_break' | 'completed'
    currentInnings: 1,
    target: null,
    result: null,
    winner: null,
    innings1: createInningsState(1, firstBatting, firstBowling, oversPerInnings),
    innings2: createInningsState(2, firstBowling, firstBatting, oversPerInnings),
    recentBalls: [],
    pauseTicksRemaining: 0,
    innings1Summary: null,
    innings2Summary: null,
  };
}

function getTeamObjByName(name) {
  return name === TEAM_A.name ? TEAM_A : TEAM_B;
}

export function getActiveInnings(state) {
  return state.currentInnings === 1 ? state.innings1 : state.innings2;
}

export function getNextDeliveryOver(state) {
  const inn = getActiveInnings(state);
  return Math.floor(inn.legalBalls / 6) + 1;
}

export function generateRandomDeliveryOutcome(randomFn = Math.random) {
  const r = randomFn();
  // Realistic exciting T5 distribution
  if (r < 0.22) return { deliveryType: 'dot', battingRuns: 0, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.50) return { deliveryType: 'single', battingRuns: 1, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.65) return { deliveryType: 'double', battingRuns: 2, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.67) return { deliveryType: 'triple', battingRuns: 3, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.80) return { deliveryType: 'four', battingRuns: 4, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.88) return { deliveryType: 'six', battingRuns: 6, extras: 0, isLegalBall: true, isWicket: false };
  if (r < 0.93) {
    const wicketTypes = ['caught', 'bowled', 'lbw', 'caught behind'];
    const wicketType = wicketTypes[Math.floor(randomFn() * wicketTypes.length)];
    return { deliveryType: 'wicket', battingRuns: 0, extras: 0, isLegalBall: true, isWicket: true, wicketType };
  }
  if (r < 0.97) {
    // Wide: adds 1 extra (+ occasional bonus run), not legal
    const extraRun = randomFn() < 0.15 ? 2 : 1;
    return { deliveryType: 'wide', battingRuns: 0, extras: extraRun, isLegalBall: false, isWicket: false };
  }
  // No-ball: 1 extra + occasional batting runs off the bat, not legal
  const offBatRoll = randomFn();
  const battingRuns = offBatRoll < 0.55 ? 0 : offBatRoll < 0.8 ? 1 : 4;
  return { deliveryType: 'no_ball', battingRuns, extras: 1, isLegalBall: false, isWicket: false };
}

export function buildDeterministicCommentary(delivery) {
  const { batter, bowler, deliveryType, battingRuns, extras, totalRuns, isWicket, wicketType, overDisplay } = delivery;
  if (isWicket) {
    return `[Fallback] ${overDisplay}: WICKET! ${bowler} removes ${batter} (${wicketType || 'out'}).`;
  }
  if (deliveryType === 'wide') {
    return `[Fallback] ${overDisplay}: Wide bowled by ${bowler}, ${extras} extra run${extras === 1 ? '' : 's'} added.`;
  }
  if (deliveryType === 'no_ball') {
    return `[Fallback] ${overDisplay}: No-ball from ${bowler}! ${totalRuns} total run${totalRuns === 1 ? '' : 's'} from the delivery.`;
  }
  if (battingRuns === 6) {
    return `[Fallback] ${overDisplay}: SIX! ${batter} clears the rope off ${bowler}.`;
  }
  if (battingRuns === 4) {
    return `[Fallback] ${overDisplay}: FOUR! ${batter} finds the boundary off ${bowler}.`;
  }
  if (battingRuns === 0) {
    return `[Fallback] ${overDisplay}: Dot ball from ${bowler} to ${batter}.`;
  }
  return `[Fallback] ${overDisplay}: ${batter} takes ${battingRuns} run${battingRuns === 1 ? '' : 's'} off ${bowler}.`;
}

export function buildScoreboardSnapshot(state) {
  const inn = getActiveInnings(state);
  const opponentInn = state.currentInnings === 1 ? state.innings2 : state.innings1;
  const oversDisplay = formatOvers(inn.legalBalls);
  const runRate = calculateRunRate(inn.runs, inn.legalBalls);
  const ballsRemaining = Math.max(0, inn.maxLegalBalls - inn.legalBalls);
  const runsNeeded = state.currentInnings === 2 && state.target != null
    ? Math.max(0, state.target - inn.runs)
    : null;
  const requiredRunRate =
    runsNeeded != null && ballsRemaining > 0
      ? Number(((runsNeeded * 6) / ballsRemaining).toFixed(2))
      : null;

  const strikerStats = inn.battingStats[inn.striker] || null;
  const nonStrikerStats = inn.battingStats[inn.nonStriker] || null;
  const bowlerStats = inn.bowlingStats[inn.currentBowler] || null;

  const formatInnSummary = (i) => ({
    inningsNumber: i.inningsNumber,
    battingTeam: i.battingTeam,
    battingTeamShort: i.battingTeamShort,
    bowlingTeam: i.bowlingTeam,
    bowlingTeamShort: i.bowlingTeamShort,
    runs: i.runs,
    wickets: i.wickets,
    legalBalls: i.legalBalls,
    oversDisplay: formatOvers(i.legalBalls),
    runRate: calculateRunRate(i.runs, i.legalBalls),
    extras: i.extras,
    completed: i.completed,
    battingCard: Object.values(i.battingStats)
      .filter((p) => p.order !== null)
      .sort((a, b) => a.order - b.order)
      .map((p) => ({
        ...p,
        strikeRate: calculateStrikeRate(p.runs, p.balls),
      })),
    bowlingCard: Object.values(i.bowlingStats)
      .filter((b) => b.legalBalls > 0 || b.wides > 0 || b.noBalls > 0 || b.name === i.currentBowler)
      .map((b) => ({
        ...b,
        oversDisplay: formatOvers(b.legalBalls),
        economy: calculateEconomy(b.runsConceded, b.legalBalls),
      })),
    fallOfWickets: i.fallOfWickets,
  });

  return {
    matchCycle: state.matchCycle,
    status: state.status,
    oversPerInnings: state.oversPerInnings,
    currentInnings: state.currentInnings,
    battingTeam: inn.battingTeam,
    battingTeamShort: inn.battingTeamShort,
    bowlingTeam: inn.bowlingTeam,
    bowlingTeamShort: inn.bowlingTeamShort,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    oversDisplay,
    runRate,
    target: state.target,
    runsNeeded,
    ballsRemaining,
    requiredRunRate,
    nextOverToPredict: getNextDeliveryOver(state),
    result: state.result,
    winner: state.winner,
    striker: strikerStats
      ? { ...strikerStats, strikeRate: calculateStrikeRate(strikerStats.runs, strikerStats.balls) }
      : null,
    nonStriker: nonStrikerStats
      ? { ...nonStrikerStats, strikeRate: calculateStrikeRate(nonStrikerStats.runs, nonStrikerStats.balls) }
      : null,
    currentBowler: bowlerStats
      ? {
          ...bowlerStats,
          oversDisplay: formatOvers(bowlerStats.legalBalls),
          economy: calculateEconomy(bowlerStats.runsConceded, bowlerStats.legalBalls),
        }
      : null,
    firstInningsScore:
      state.currentInnings === 2 || state.innings1.completed
        ? {
            battingTeam: state.innings1.battingTeam,
            battingTeamShort: state.innings1.battingTeamShort,
            runs: state.innings1.runs,
            wickets: state.innings1.wickets,
            oversDisplay: formatOvers(state.innings1.legalBalls),
          }
        : null,
    opponentTeam: opponentInn.battingTeam,
    opponentShort: opponentInn.battingTeamShort,
    recentBalls: (state.recentBalls || []).slice(-12),
    innings1: formatInnSummary(state.innings1),
    innings2: formatInnSummary(state.innings2),
  };
}

/**
 * Apply a single delivery to the match state (immutably cloned).
 * Returns { nextState, delivery, lockedOver, completedOver, inningsEnded, matchEnded }.
 */
export function applyDelivery(prevState, outcome, options = {}) {
  const state = structuredClone(prevState);
  const inn = getActiveInnings(state);
  const battingTeamObj = getTeamObjByName(inn.battingTeam);
  const bowlingTeamObj = getTeamObjByName(inn.bowlingTeam);

  const battingRuns = Math.max(0, Number(outcome.battingRuns || 0));
  const extras = Math.max(0, Number(outcome.extras || 0));
  const isLegalBall = outcome.isLegalBall !== false;
  const isWicket = Boolean(outcome.isWicket);
  const deliveryType = outcome.deliveryType || (isWicket ? 'wicket' : battingRuns === 0 ? 'dot' : String(battingRuns));
  const totalRuns = battingRuns + extras;

  // 1-indexed over number BEFORE incrementing legalBalls (so even a wide on the first ball belongs to that over!)
  const overNumber = Math.floor(inn.legalBalls / 6) + 1;
  const legalBallsBefore = inn.legalBalls;
  const batter = inn.striker;
  const nonStriker = inn.nonStriker;
  const bowler = inn.currentBowler;

  const batterRow = inn.battingStats[batter];
  const bowlerRow = inn.bowlingStats[bowler];

  // Update totals
  inn.runs += totalRuns;
  inn.overRuns[overNumber] = (inn.overRuns[overNumber] || 0) + totalRuns;

  if (deliveryType === 'wide') {
    inn.extras.wides += extras;
    inn.extras.total += extras;
    bowlerRow.wides += 1;
  } else if (deliveryType === 'no_ball') {
    inn.extras.noBalls += extras;
    inn.extras.total += extras;
    bowlerRow.noBalls += 1;
  } else if (extras > 0) {
    inn.extras.total += extras;
  }

  bowlerRow.runsConceded += totalRuns;

  // Batting stats: wides do NOT count as a ball faced; no-balls DO count as a ball faced and off-bat runs count.
  if (deliveryType !== 'wide') {
    batterRow.balls += 1;
    batterRow.runs += battingRuns;
    if (battingRuns === 4) batterRow.fours += 1;
    if (battingRuns === 6) batterRow.sixes += 1;
  }

  if (isLegalBall) {
    inn.legalBalls += 1;
    bowlerRow.legalBalls += 1;
  }

  const ballInOver = isLegalBall ? ((inn.legalBalls - 1) % 6) + 1 : legalBallsBefore % 6;
  const overDisplay = formatOvers(inn.legalBalls);

  let dismissedBatter = null;
  let wicketType = outcome.wicketType || null;
  if (isWicket && isLegalBall) {
    inn.wickets += 1;
    bowlerRow.wickets += 1;
    batterRow.isOut = true;
    batterRow.dismissal = wicketType ? `${wicketType} b ${bowler}` : `out b ${bowler}`;
    dismissedBatter = batter;
    inn.fallOfWickets.push({
      wicketNumber: inn.wickets,
      runs: inn.runs,
      oversDisplay: overDisplay,
      batter,
      bowler,
    });
  }

  // Rotate strike for odd completed batting runs (or odd total wide runs beyond 1? Standard cricket: odd completed runs)
  const completedRunsForStrike = deliveryType === 'wide' ? Math.max(0, extras - 1) : battingRuns;
  if (completedRunsForStrike % 2 === 1 && !isWicket) {
    const tmp = inn.striker;
    inn.striker = inn.nonStriker;
    inn.nonStriker = tmp;
  }

  // Bring in new batter on wicket
  if (isWicket && isLegalBall && inn.wickets < 10) {
    const nextBatter = battingTeamObj.players[inn.nextBatterIndex];
    if (nextBatter) {
      inn.striker = nextBatter;
      inn.battingStats[nextBatter].order = inn.nextBatterIndex + 1;
      inn.nextBatterIndex += 1;
    }
  }

  // Check if over completed (exact multiple of 6 legal balls)
  const overCompleted = isLegalBall && inn.legalBalls > 0 && inn.legalBalls % 6 === 0;
  let completedOverInfo = null;
  if (overCompleted) {
    const overTotalRuns = inn.overRuns[overNumber] || 0;
    completedOverInfo = {
      innings: inn.inningsNumber,
      overNumber,
      runs: overTotalRuns,
      bucket: getBucketForRuns(overTotalRuns),
    };
    inn.lastOverSummary = completedOverInfo;

    // Rotate strike at end of over
    const tmp = inn.striker;
    inn.striker = inn.nonStriker;
    inn.nonStriker = tmp;

    // Change bowler if innings continues
    if (inn.legalBalls < inn.maxLegalBalls && inn.wickets < 10) {
      inn.currentBowlerIndex = (inn.currentBowlerIndex + 1) % bowlingTeamObj.bowlers.length;
      inn.currentBowler = bowlingTeamObj.bowlers[inn.currentBowlerIndex];
    }
  }

  // Check innings/match completion conditions
  const targetChased = state.currentInnings === 2 && state.target != null && inn.runs >= state.target;
  const allOut = inn.wickets >= 10;
  const oversFinished = inn.legalBalls >= inn.maxLegalBalls;
  const inningsEnded = targetChased || allOut || oversFinished;
  let matchEnded = false;

  if (inningsEnded) {
    inn.completed = true;
    if (state.currentInnings === 1) {
      state.target = inn.runs + 1;
      state.status = 'innings_break';
      state.pauseTicksRemaining = options.inningsBreakTicks ?? 2;
    } else {
      matchEnded = true;
      state.status = 'completed';
      state.pauseTicksRemaining = options.postMatchTicks ?? 3;
      if (inn.runs >= state.target) {
        const wicketsLeft = 10 - inn.wickets;
        state.winner = inn.battingTeam;
        state.result = `${inn.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
      } else if (inn.runs === state.target - 1) {
        state.winner = 'Tie';
        state.result = 'Match tied!';
      } else {
        const runMargin = state.target - 1 - inn.runs;
        state.winner = state.innings1.battingTeam;
        state.result = `${state.innings1.battingTeam} won by ${runMargin} run${runMargin === 1 ? '' : 's'}`;
      }
    }
  } else {
    state.status = 'live';
  }

  const label = isWicket
    ? 'W'
    : deliveryType === 'wide'
      ? extras > 1
        ? `${extras}Wd`
        : 'Wd'
      : deliveryType === 'no_ball'
        ? totalRuns > 1
          ? `${totalRuns}Nb`
          : 'Nb'
        : String(battingRuns);

  const deliveryBase = {
    innings: inn.inningsNumber,
    overNumber,
    ballInOver,
    legalBallCount: inn.legalBalls,
    overDisplay,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    batter,
    nonStriker,
    bowler,
    battingRuns,
    extras,
    totalRuns,
    isWicket,
    wicketType,
    dismissedBatter,
    deliveryType,
    isLegalBall,
    label,
  };

  deliveryBase.commentary = buildDeterministicCommentary(deliveryBase);

  state.recentBalls = [
    ...(state.recentBalls || []).slice(-11),
    {
      seq: options.seq ?? null,
      innings: inn.inningsNumber,
      overNumber,
      overDisplay,
      label,
      totalRuns,
      isWicket,
      isLegalBall,
      deliveryType,
    },
  ];

  // Snapshot MUST reflect the state after the ball (and before switching innings so viewers see final 1st-innings score on the last ball)
  const scoreboardSnapshot = buildScoreboardSnapshot(state);

  return {
    nextState: state,
    delivery: deliveryBase,
    scoreboardSnapshot,
    lockedOver: {
      innings: inn.inningsNumber,
      overNumber,
    },
    completedOver: completedOverInfo,
    partialOverAtEnd:
      inningsEnded && !overCompleted
        ? {
            innings: inn.inningsNumber,
            overNumber,
            runs: inn.overRuns[overNumber] || 0,
            bucket: getBucketForRuns(inn.overRuns[overNumber] || 0),
          }
        : null,
    inningsEnded,
    inningsNumberEnded: inningsEnded ? inn.inningsNumber : null,
    matchEnded,
  };
}

export function transitionToSecondInnings(prevState) {
  const state = structuredClone(prevState);
  state.currentInnings = 2;
  state.status = 'live';
  state.pauseTicksRemaining = 0;
  state.recentBalls = [];
  return state;
}
