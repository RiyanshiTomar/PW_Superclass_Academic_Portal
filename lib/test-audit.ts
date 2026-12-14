import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAll, fetchAllIn } from '@/lib/supabase/fetch-all'

// ============================================================
// Test audit — every scheduled test (the same tests the Calendar shows, plus
// cancelled ones, marked) with its audit record (table test_audits, one per
// test; a multi-batch test is audited once).
// ============================================================

export type TestAuditStatus = 'pending' | 'audited' | 'flagged' | 'cancelled'

export type TestAuditRow = {
  test_id: string
  test_date: string
  start_time: string | null
  duration_minutes: number
  name: string
  test_type: string
  part_type: string
  subject_name: string                 // 'Full syllabus' when the test has no subject
  faculty_name: string
  batch_id: string                     // the test's own batch
  batch_ids: string[]                  // own + mapped batches
  batch_names: string
  batch_list: { id: string; name: string; centre_id: string | null; centre_name: string }[]
  centre_id: string | null
  centre_name: string
  owner_id: string | null
  owner_name: string | null
  cancelled: boolean
  cancel_reason: string | null
  marks_entered: number                // students with marks / absent recorded
  // audit
  audit_id: string | null
  paper_link: string
  held_check: boolean
  duration_check: boolean
  paper_check: boolean
  remarks: string
  audit_status: TestAuditStatus
  audited_by_name: string | null
  audited_at: string | null
}

type Res<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>
type TestRow = {
  id: string; batch_id: string; test_date: string; start_time: string | null; duration_minutes: number; name: string
  test_type: string; part_type: string; stage: string; cancel_reason?: string | null
  subjects: unknown; app_users: unknown
}
type BatchRow = { id: string; name: string; centre_id: string | null; batch_owner_id: string | null; centres: unknown; owner: unknown }
type AuditRow = {
  id: string; test_id: string; paper_link: string | null; held_check: boolean; duration_check: boolean; paper_check: boolean
  remarks: string | null; audit_status: string; audited_at: string | null; app_users: unknown
}

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)

/** All tests dated from..to for the given batches (null = every batch), with
 *  their audits. `missingTable` is true until scripts/migration-test-audit.sql
 *  is run (tests still list, audits can't be saved). */
export async function loadTestAudits(
  supabase: SupabaseClient,
  a: { from: string; to: string; batchIds: string[] | null }
): Promise<{ rows: TestAuditRow[]; error: string | null; missingTable: boolean }> {
  const cols = 'id, batch_id, test_date, start_time, duration_minutes, name, test_type, part_type, stage, cancel_reason, subjects(name), app_users!test_schedules_faculty_id_fkey(full_name)'
  const inRange = (q: ReturnType<ReturnType<SupabaseClient['from']>['select']>) => q.gte('test_date', a.from).lte('test_date', a.to)

  let tests: TestRow[] = []
  if (a.batchIds === null) {
    const r = await fetchAll<TestRow>((f, t) => inRange(supabase.from('test_schedules').select(cols)).order('id').range(f, t) as unknown as Res<TestRow>)
    if (r.error) return { rows: [], error: r.error, missingTable: false }
    tests = r.data
  } else {
    if (!a.batchIds.length) return { rows: [], error: null, missingTable: false }
    const own = await fetchAllIn<TestRow>(a.batchIds, (chunk, f, t) => inRange(supabase.from('test_schedules').select(cols)).in('batch_id', chunk).order('id').range(f, t) as unknown as Res<TestRow>)
    if (own.error) return { rows: [], error: own.error, missingTable: false }
    // Multi-batch tests owned by another batch but mapped to these.
    const maps = await fetchAllIn<{ test_id: string }>(a.batchIds, (chunk, f, t) => supabase.from('test_batch_mappings').select('test_id').in('batch_id', chunk).order('id').range(f, t) as unknown as Res<{ test_id: string }>)
    const have = new Set(own.data.map((x) => x.id))
    const extraIds = Array.from(new Set(maps.data.map((m) => m.test_id))).filter((id) => !have.has(id))
    const extra = extraIds.length
      ? await fetchAllIn<TestRow>(extraIds, (chunk, f, t) => inRange(supabase.from('test_schedules').select(cols)).in('id', chunk).order('id').range(f, t) as unknown as Res<TestRow>)
      : { data: [] as TestRow[], error: null }
    tests = [...own.data, ...extra.data]
  }
  if (!tests.length) return { rows: [], error: null, missingTable: false }
  const ids = tests.map((t) => t.id)

  const [mapRes, auditRes, resultRes] = await Promise.all([
    fetchAllIn<{ test_id: string; batch_id: string }>(ids, (chunk, f, t) => supabase.from('test_batch_mappings').select('test_id, batch_id').in('test_id', chunk).order('id').range(f, t) as unknown as Res<{ test_id: string; batch_id: string }>),
    fetchAllIn<AuditRow>(ids, (chunk, f, t) => supabase.from('test_audits')
      .select('id, test_id, paper_link, held_check, duration_check, paper_check, remarks, audit_status, audited_at, app_users!test_audits_audited_by_fkey(full_name)')
      .in('test_id', chunk).order('id').range(f, t) as unknown as Res<AuditRow>),
    fetchAllIn<{ test_id: string; marks: number | null; absent: boolean }>(ids, (chunk, f, t) => supabase.from('test_results').select('test_id, marks, absent').in('test_id', chunk).order('id').range(f, t) as unknown as Res<{ test_id: string; marks: number | null; absent: boolean }>),
  ])
  const missingTable = !!auditRes.error && /test_audits/.test(auditRes.error)

  const batchesOf = new Map<string, string[]>()
  for (const t of tests) batchesOf.set(t.id, [t.batch_id])
  for (const m of mapRes.data) { const l = batchesOf.get(m.test_id); if (l && !l.includes(m.batch_id)) l.push(m.batch_id) }
  const allBatchIds = Array.from(new Set(Array.from(batchesOf.values()).flat()))
  const { data: bRows } = await fetchAllIn<BatchRow>(allBatchIds, (chunk, f, t) => supabase.from('batches')
    .select('id, name, centre_id, batch_owner_id, centres(name), owner:app_users!batches_batch_owner_id_fkey(full_name)')
    .in('id', chunk).order('id').range(f, t) as unknown as Res<BatchRow>)
  const batch = new Map(bRows.map((b) => [b.id, b]))

  const audits = new Map(auditRes.data.map((x) => [x.test_id, x]))
  const marks = new Map<string, number>()
  for (const r of resultRes.data) if (r.absent || r.marks !== null) marks.set(r.test_id, (marks.get(r.test_id) ?? 0) + 1)

  const rows: TestAuditRow[] = tests.map((t) => {
    const b = batch.get(t.batch_id)
    const au = audits.get(t.id)
    const cancelled = t.stage === 'Cancelled'
    const bIds = batchesOf.get(t.id) ?? [t.batch_id]
    return {
      test_id: t.id, test_date: t.test_date, start_time: t.start_time, duration_minutes: t.duration_minutes,
      name: t.name || 'Test', test_type: t.test_type, part_type: t.part_type,
      subject_name: one(t.subjects as { name: string } | null)?.name ?? 'Full syllabus',
      faculty_name: one(t.app_users as { full_name: string } | null)?.full_name ?? '—',
      batch_id: t.batch_id, batch_ids: bIds,
      batch_names: bIds.map((id) => batch.get(id)?.name ?? '—').join(', '),
      batch_list: bIds.map((id) => { const x = batch.get(id); return { id, name: x?.name ?? '—', centre_id: x?.centre_id ?? null, centre_name: one(x?.centres as { name: string } | null)?.name ?? '—' } }),
      centre_id: b?.centre_id ?? null,
      centre_name: one(b?.centres as { name: string } | null)?.name ?? '—',
      owner_id: b?.batch_owner_id ?? null,
      owner_name: one(b?.owner as { full_name: string } | null)?.full_name ?? null,
      cancelled, cancel_reason: t.cancel_reason ?? null,
      marks_entered: marks.get(t.id) ?? 0,
      audit_id: au?.id ?? null,
      paper_link: au?.paper_link ?? '',
      held_check: au?.held_check ?? false,
      duration_check: au?.duration_check ?? false,
      paper_check: au?.paper_check ?? false,
      remarks: au?.remarks ?? '',
      audit_status: cancelled ? 'cancelled' : ((au?.audit_status as TestAuditStatus) ?? 'pending'),
      audited_by_name: one(au?.app_users as { full_name: string } | null)?.full_name ?? null,
      audited_at: au?.audited_at ?? null,
    }
  }).sort((x, y) => x.test_date.localeCompare(y.test_date) || (x.start_time ?? '').localeCompare(y.start_time ?? '') || x.name.localeCompare(y.name))
  return { rows, error: null, missingTable }
}

/** Save one test's audit. All three checks = audited; any check / link /
 *  remark = flagged; nothing = pending. */
export async function saveTestAudit(
  supabase: SupabaseClient,
  row: TestAuditRow,
  e: { paper_link: string; held_check: boolean; duration_check: boolean; paper_check: boolean; remarks: string },
  auditedBy: string | null
): Promise<{ ok: boolean; error?: string; status: TestAuditStatus }> {
  const all = e.held_check && e.duration_check && e.paper_check
  const any = e.held_check || e.duration_check || e.paper_check || !!e.paper_link.trim() || !!e.remarks.trim()
  const status: TestAuditStatus = all ? 'audited' : any ? 'flagged' : 'pending'
  const now = new Date().toISOString()
  const { error } = await supabase.from('test_audits').upsert({
    test_id: row.test_id, batch_id: row.batch_id, centre_id: row.centre_id, test_date: row.test_date,
    paper_link: e.paper_link.trim() || null, held_check: e.held_check, duration_check: e.duration_check, paper_check: e.paper_check,
    remarks: e.remarks.trim() || null, audit_status: status, audited_by: auditedBy, audited_at: now, updated_at: now,
  }, { onConflict: 'test_id' })
  if (error) return { ok: false, status, error: /test_audits/.test(error.message) ? 'The test audit table is not set up yet — run scripts/migration-test-audit.sql in Supabase.' : error.message }
  return { ok: true, status }
}
