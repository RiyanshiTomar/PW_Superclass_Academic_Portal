-- ============================================================
-- Superclass Portal — Test audit (ADDITIVE, non-destructive)
-- Run in the Supabase SQL Editor. Safe to re-run (idempotent).
--
-- Every scheduled test (as on the Calendar) gets one audit record, like a
-- lecture: was it held, was the duration right, were the paper / answer key
-- in order, a link and remarks. One record per test (a multi-batch test is
-- audited once).
-- ============================================================

CREATE TABLE IF NOT EXISTS test_audits (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  test_id         UUID NOT NULL UNIQUE REFERENCES test_schedules(id) ON DELETE CASCADE,
  batch_id        UUID REFERENCES batches(id) ON DELETE SET NULL,
  centre_id       UUID REFERENCES centres(id) ON DELETE SET NULL,
  test_date       DATE NOT NULL,

  paper_link      TEXT,
  held_check      BOOLEAN NOT NULL DEFAULT FALSE,  -- test held as scheduled
  duration_check  BOOLEAN NOT NULL DEFAULT FALSE,  -- ran for the scheduled duration
  paper_check     BOOLEAN NOT NULL DEFAULT FALSE,  -- question paper / answer key in order
  remarks         TEXT,
  audit_status    TEXT NOT NULL DEFAULT 'pending', -- pending | audited | flagged

  audited_by      UUID REFERENCES app_users(id) ON DELETE SET NULL,
  audited_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_test_audits_date   ON test_audits(test_date);
CREATE INDEX IF NOT EXISTS idx_test_audits_status ON test_audits(audit_status);
ALTER TABLE test_audits DISABLE ROW LEVEL SECURITY;

-- DONE. New table: test_audits.
