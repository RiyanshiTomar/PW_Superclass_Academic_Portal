import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAll } from '@/lib/supabase/fetch-all'

// ============================================================
// The ACTIVE roster of a batch — the students assigned to it that haven't
// been discarded (left the batch). Every roster in the portal (marks entry,
// attendance, results, student overview) reads it from here.
// Works before migration-student-discard.sql is run (no status column yet:
// everyone counts as active), and before migration-activity-log.sql (no
// from_batch_id yet: nobody shows an original batch).
// ============================================================

export type RosterRow = {
  regno: string
  student_name: string | null
  from_batch: string | null    // original batch, for a student merged in from another batch
  sheet_batch: string | null   // batch as written in the student sheet (a hint)
}

type Raw = { regno: string; student_name: string | null; sheet_batch?: string | null; from_batch_id?: string | null }

export async function activeBatchStudents(
  supabase: SupabaseClient,
  batchId: string
): Promise<{ data: RosterRow[]; error: string | null }> {
  const run = (cols: string, activeOnly: boolean) => fetchAll<Raw>((from, to) => {
    let q = supabase.from('students').select(cols).eq('batch_id', batchId)
    if (activeOnly) q = q.neq('status', 'discarded')
    return q.order('student_name').order('regno').range(from, to) as unknown as PromiseLike<{ data: Raw[] | null; error: { message: string } | null }>
  })
  // Newest columns first; fall back while a migration isn't run yet.
  let res = await run('regno, student_name, sheet_batch, from_batch_id', true)
  if (res.error && /from_batch/i.test(res.error)) res = await run('regno, student_name, sheet_batch', true)
  if (res.error && /sheet_batch/i.test(res.error)) res = await run('regno, student_name', true)
  if (res.error && /status/i.test(res.error)) res = await run('regno, student_name', false)
  if (res.error) return { data: [], error: res.error }

  const fromIds = Array.from(new Set(res.data.map((r) => r.from_batch_id).filter((x): x is string => !!x)))
  const names = new Map<string, string>()
  if (fromIds.length) {
    const { data } = await supabase.from('batches').select('id, name').in('id', fromIds)
    for (const b of (data ?? []) as { id: string; name: string }[]) names.set(b.id, b.name)
  }
  return {
    data: res.data.map((r) => ({
      regno: r.regno, student_name: r.student_name,
      from_batch: r.from_batch_id ? names.get(r.from_batch_id) ?? 'another batch' : null,
      sheet_batch: r.sheet_batch ?? null,
    })),
    error: null,
  }
}

/** Batches merged INTO this one (archived), for "merged in" notes. */
export async function mergedInto(supabase: SupabaseClient, batchId: string): Promise<{ id: string; name: string; merged_on: string | null }[]> {
  const { data, error } = await supabase.from('batches').select('id, name, merged_on').eq('merged_into', batchId)
  if (error) return []
  return (data ?? []) as { id: string; name: string; merged_on: string | null }[]
}
