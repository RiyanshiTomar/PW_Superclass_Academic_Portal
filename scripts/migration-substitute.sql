-- ============================================================
-- Superclass Portal — Substitute record (ADDITIVE, non-destructive)
-- Run in the Supabase SQL Editor. Safe to re-run (idempotent).
--
-- When Central gives a class to a substitute, the original teacher is kept
-- here. The planner flow then keeps the substitute on that exact class, and
-- the calendar can show "Substitute (for …)".
-- ============================================================

ALTER TABLE batch_planners ADD COLUMN IF NOT EXISTS substitute_for UUID REFERENCES app_users(id) ON DELETE SET NULL;
