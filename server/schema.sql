-- Krikbuzz Live PostgreSQL Schema (Non-destructive, idempotent)
-- Compatible with PostgreSQL 14+, Neon, and Supabase

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'T5 Simulated',
  is_simulated BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'innings_break', 'completed', 'paused')),
  overs_per_innings INT NOT NULL DEFAULT 5,
  match_cycle INT NOT NULL DEFAULT 1,
  last_seq BIGINT NOT NULL DEFAULT 0,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  team_a_short TEXT NOT NULL,
  team_b_short TEXT NOT NULL,
  state_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS balls (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  match_cycle INT NOT NULL,
  seq BIGINT NOT NULL,
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  over_number INT NOT NULL CHECK (over_number >= 1),
  ball_in_over INT NOT NULL CHECK (ball_in_over >= 0),
  legal_ball_count INT NOT NULL,
  over_display TEXT NOT NULL,
  batting_team TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  batter TEXT NOT NULL,
  non_striker TEXT NOT NULL,
  bowler TEXT NOT NULL,
  batting_runs INT NOT NULL DEFAULT 0,
  extras INT NOT NULL DEFAULT 0,
  total_runs INT NOT NULL DEFAULT 0,
  is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_type TEXT,
  dismissed_batter TEXT,
  delivery_type TEXT NOT NULL,
  is_legal_ball BOOLEAN NOT NULL DEFAULT TRUE,
  commentary TEXT NOT NULL,
  commentary_source TEXT NOT NULL DEFAULT 'pending',
  commentary_model TEXT,
  scoreboard_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls (match_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_innings_over ON balls (match_id, match_cycle, innings, over_number);

CREATE TABLE IF NOT EXISTS predictions (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_cycle INT NOT NULL,
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  over_number INT NOT NULL CHECK (over_number >= 1),
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'locked', 'settled', 'void')),
  actual_runs INT,
  actual_bucket TEXT,
  points INT,
  locked_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, user_id, match_cycle, innings, over_number)
);

CREATE INDEX IF NOT EXISTS idx_predictions_lookup ON predictions (match_id, match_cycle, innings, over_number, status);
CREATE INDEX IF NOT EXISTS idx_predictions_leaderboard ON predictions (match_id, status, user_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  moderation_status TEXT NOT NULL DEFAULT 'approved' CHECK (moderation_status IN ('approved')),
  moderation_mode TEXT NOT NULL DEFAULT 'ai',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_match_created ON chat_messages (match_id, created_at DESC);

CREATE TABLE IF NOT EXISTS innings_summaries (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  match_cycle INT NOT NULL,
  innings INT NOT NULL CHECK (innings IN (1, 2)),
  batting_team TEXT NOT NULL,
  total_runs INT NOT NULL,
  wickets INT NOT NULL,
  overs_display TEXT NOT NULL,
  run_rate NUMERIC(6, 2) NOT NULL,
  highlights JSONB NOT NULL,
  source TEXT NOT NULL DEFAULT 'deterministic',
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, match_cycle, innings)
);
