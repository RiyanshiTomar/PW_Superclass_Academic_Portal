-- ============================================================
-- Superclass Portal — Who changed what + merged students' original batch
-- (ADDITIVE, non-destructive). Run in the Supabase SQL Editor AFTER
-- scripts/migration-test-audit.sql. Safe to re-run (idempotent).
--
-- 1. students.from_batch_id / from_batch_on: when a batch is merged, each
--    moved student remembers the batch they came from (and the date).
-- 2. Every change a signed-in person makes in the portal (add / edit /
--    delete on the main tables) is written to audit_log automatically —
--    who, when, which record, and exactly which fields changed (old → new).
--    Background jobs (sheet syncs, nightly planner flow) are not people and
--    are not logged row by row. A failure to log never blocks the change.
-- ============================================================

-- 1. Original batch of merged-in students
ALTER TABLE students ADD COLUMN IF NOT EXISTS from_batch_id UUID REFERENCES batches(id) ON DELETE SET NULL;
ALTER TABLE students ADD COLUMN IF NOT EXISTS from_batch_on DATE;

-- 2. Activity log
CREATE INDEX IF NOT EXISTS idx_audit_log_user   ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity_type);
ALTER TABLE audit_log DISABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION log_row_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  uid   UUID := auth.uid();
  actor UUID;
  o     JSONB;
  n     JSONB;
  r     JSONB;
  diff  JSONB := '{}'::jsonb;
  ctx   JSONB;
  k     TEXT;
  rid   UUID;
BEGIN
  IF uid IS NULL THEN RETURN NULL; END IF;          -- sync / cron, not a person
  SELECT id INTO actor FROM app_users WHERE auth_id = uid LIMIT 1;

  IF TG_OP = 'INSERT' THEN n := to_jsonb(NEW); r := n;
  ELSIF TG_OP = 'DELETE' THEN o := to_jsonb(OLD); r := o;
  ELSE
    o := to_jsonb(OLD); n := to_jsonb(NEW); r := n;
    FOR k IN SELECT jsonb_object_keys(n) LOOP
      IF k NOT IN ('updated_at') AND (o -> k) IS DISTINCT FROM (n -> k) THEN
        diff := diff || jsonb_build_object(k, jsonb_build_object('from', o -> k, 'to', n -> k));
      END IF;
    END LOOP;
    IF diff = '{}'::jsonb THEN RETURN NULL; END IF;  -- nothing really changed
  END IF;

  IF (r ->> 'id') ~* '^[0-9a-f-]{36}$' THEN rid := (r ->> 'id')::uuid; END IF;

  -- Context to show the record in words (names, dates, batch, subject …).
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO ctx
  FROM jsonb_each(r)
  WHERE key IN ('name', 'full_name', 'email', 'role', 'status', 'stage', 'batch_id', 'subject_id', 'faculty_id', 'centre_id',
                'classroom_id', 'program_id', 'test_id', 'user_id', 'regno', 'student_name', 'chapter', 'topic_name', 'planned_date',
                'start_time', 'end_time', 'day_of_week', 'test_date', 'test_type', 'marks', 'absent', 'audit_status', 'lecture_date',
                'original_date', 'request_type', 'effective_from', 'effective_to', 'batch_planner_id', 'is_buffer');

  INSERT INTO audit_log (user_id, action, entity_type, entity_id, details)
  VALUES (actor, lower(TG_OP), TG_TABLE_NAME, rid,
          jsonb_build_object('auto', true, 'op', TG_OP, 'record', ctx,
                             'changes', CASE WHEN TG_OP = 'UPDATE' THEN diff ELSE NULL END,
                             'row', CASE WHEN TG_OP = 'DELETE' THEN o ELSE NULL END));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;                                       -- never block the real change
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'batches', 'batch_schedules', 'batch_planners', 'batch_planner_links',
    'test_schedules', 'test_batch_mappings', 'test_chapters', 'test_results', 'test_audits',
    'students', 'reschedule_requests', 'lecture_audits',
    'app_users', 'user_centres', 'centres', 'programs', 'subjects', 'chapters', 'topics',
    'classrooms', 'faculty_subjects', 'planners', 'planner_lectures'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_log_change ON public.%I', t);
      EXECUTE format('CREATE TRIGGER trg_log_change AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION log_row_change()', t);
    END IF;
  END LOOP;
END $$;

-- DONE. students gains from_batch_id / from_batch_on; changes are logged to audit_log.
