-- ============================================================
-- Multi-Currency Agentic Payment Layer — Schema Migration
-- Run against your Supabase project via Dashboard or CLI:
--   supabase db push  (or paste into SQL editor)
-- ============================================================

-- Enable UUID extension (Supabase usually has it, but guard)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ────────────────────────────────────────────────────────────
-- TABLE: agent_sessions
-- Stores delegated-permission sessions for AI agents / bots.
-- Each session scopes an agent to specific swap permissions
-- with an expiry window, so we never expose the master Entity Secret.
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS agent_sessions (
  id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
  agent_id        TEXT        NOT NULL,                      -- Logical name: "nanopay-agent", "yield-bot"
  wallet_id       TEXT        NOT NULL,                      -- Circle Developer Controlled Wallet ID
  session_key     TEXT        NOT NULL UNIQUE,               -- Short-lived opaque token (hashed in prod)
  allowed_tokens  TEXT[]      NOT NULL DEFAULT '{}',         -- e.g. ['USDC','EURC','cirBTC']
  max_swap_usd    NUMERIC(20,6) NOT NULL DEFAULT 1000,       -- Per-swap cap in USD equivalent
  daily_limit_usd NUMERIC(20,6) NOT NULL DEFAULT 10000,
  used_today_usd  NUMERIC(20,6) NOT NULL DEFAULT 0,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked         BOOLEAN     NOT NULL DEFAULT FALSE,
  metadata        JSONB       DEFAULT '{}',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent_id  ON agent_sessions(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_wallet_id ON agent_sessions(wallet_id);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_expires   ON agent_sessions(expires_at);

-- ────────────────────────────────────────────────────────────
-- TABLE: automated_swaps
-- Full lifecycle record of every swap triggered by an agent.
-- Idempotency is enforced via (idempotency_key) UNIQUE.
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS automated_swaps (
  id                  UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
  idempotency_key     TEXT        NOT NULL UNIQUE,           -- Caller-supplied; prevents double-execution
  agent_session_id    UUID        REFERENCES agent_sessions(id),
  initiator           TEXT        NOT NULL,                  -- 'nanopay' | 'stream' | 'yield' | 'cowork'
  from_token          TEXT        NOT NULL,                  -- 'USDC' | 'EURC' | 'cirBTC'
  to_token            TEXT        NOT NULL,
  from_amount         NUMERIC(30,8) NOT NULL,
  to_amount_expected  NUMERIC(30,8),                         -- Filled after routing
  to_amount_actual    NUMERIC(30,8),                         -- Filled after settlement
  route_path          TEXT[]      DEFAULT '{}',              -- e.g. ['USDC','EURC','cirBTC']
  platform_fee_bps    INT         NOT NULL DEFAULT 30,
  platform_fee_amount NUMERIC(30,8),
  agent_fee_amount    NUMERIC(30,8),
  circle_tx_id        TEXT        UNIQUE,                    -- Circle transaction / swap ID
  status              TEXT        NOT NULL DEFAULT 'PENDING',
                                                             -- PENDING | ROUTING | SUBMITTED | CONFIRMED | FAILED | RETRYING
  retry_count         INT         NOT NULL DEFAULT 0,
  last_error          TEXT,
  settled_at          TIMESTAMPTZ,
  metadata            JSONB       DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automated_swaps_status       ON automated_swaps(status);
CREATE INDEX IF NOT EXISTS idx_automated_swaps_initiator    ON automated_swaps(initiator);
CREATE INDEX IF NOT EXISTS idx_automated_swaps_circle_tx_id ON automated_swaps(circle_tx_id);
CREATE INDEX IF NOT EXISTS idx_automated_swaps_created_at   ON automated_swaps(created_at DESC);

-- ────────────────────────────────────────────────────────────
-- TABLE: extended_transaction_history
-- Enriched view of every on-chain event received via Circle
-- webhook, cross-referenced with automated_swaps.
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS extended_transaction_history (
  id                  UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
  automated_swap_id   UUID        REFERENCES automated_swaps(id),
  circle_event_type   TEXT        NOT NULL,                  -- 'transaction.confirmed', 'transfer.complete' …
  circle_tx_hash      TEXT,
  block_height        BIGINT,
  from_address        TEXT,
  to_address          TEXT,
  token_symbol        TEXT,
  raw_amount          NUMERIC(30,8),
  usd_value           NUMERIC(20,6),
  gas_used            NUMERIC(30,8),
  downstream_notified TEXT[]      DEFAULT '{}',              -- subsystems that received callback
  raw_payload         JSONB       DEFAULT '{}',              -- full Circle webhook body
  received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ext_tx_swap_id   ON extended_transaction_history(automated_swap_id);
CREATE INDEX IF NOT EXISTS idx_ext_tx_type      ON extended_transaction_history(circle_event_type);
CREATE INDEX IF NOT EXISTS idx_ext_tx_received  ON extended_transaction_history(received_at DESC);

-- ────────────────────────────────────────────────────────────
-- TABLE: platform_fees
-- Immutable ledger of every fee collected.
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS platform_fees (
  id              UUID        PRIMARY KEY DEFAULT uuid_generate_v4(),
  swap_id         UUID        NOT NULL REFERENCES automated_swaps(id),
  fee_type        TEXT        NOT NULL,                      -- 'platform' | 'agent'
  token_symbol    TEXT        NOT NULL,
  amount          NUMERIC(30,8) NOT NULL,
  usd_equivalent  NUMERIC(20,6),
  recipient       TEXT,                                      -- wallet address or "treasury"
  collected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_platform_fees_swap_id ON platform_fees(swap_id);
CREATE INDEX IF NOT EXISTS idx_platform_fees_type    ON platform_fees(fee_type);

-- ────────────────────────────────────────────────────────────
-- Trigger: auto-update updated_at columns
-- ────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DO $$ BEGIN
  CREATE TRIGGER trg_agent_sessions_updated_at
    BEFORE UPDATE ON agent_sessions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_automated_swaps_updated_at
    BEFORE UPDATE ON automated_swaps
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
