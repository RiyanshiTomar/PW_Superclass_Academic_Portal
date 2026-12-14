import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAll } from '@/lib/supabase/fetch-all'

// ============================================================
// Substitute classes, as Central approved them (reschedule_requests whose
// review note says "Substitute: <name>"). Keyed by the CLASS — batch + date +
// start time — so the audit shows who actually took a class, and in place of
// whom, even when the planner topic in that class has changed since.
// ============================================================

export type SubstituteInfo = {
  name: string                 // substitute teacher
  inPlaceOf: string | null     // original teacher
  ownSubject: string | null    // set when they taught their own subject
  revision: boolean            // own subject, syllabus done → revision class
}

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)

/** Parse "… Substitute: Raman Kumar Jha (own subject Economics — revision class) · …". */
export function parseSubstitute(note: string | null | undefined): Omit<SubstituteInfo, 'inPlaceOf'> | null {
  if (!note) return null
  const i = note.indexOf('Substitute:')
  if (i < 0) return null
  const rest = note.slice(i + 'Substitute:'.length).split(' · ')[0].trim()
  const m = rest.match(/^(.*?)\s*\(own subject (.*?)( — revision class)?\)\s*$/)
  if (m) return { name: m[1].trim(), ownSubject: m[2].trim(), revision: !!m[3] }
  return rest ? { name: rest, ownSubject: null, revision: false } : null
}

export const subKey = (batchId: string, date: string, time: string | null | undefined) => `${batchId}|${date}|${(time ?? '').slice(0, 5)}`

/** Approved substitute classes dated from..to → Map(subKey → info). */
export async function substitutesBetween(supabase: SupabaseClient, from: string, to: string): Promise<Map<string, SubstituteInfo>> {
  type Req = {
    original_date: string; original_start_time: string | null; review_notes: string | null
    batch_schedules: unknown; batch_planners: unknown; requester: unknown
  }
  const { data } = await fetchAll<Req>((f, t) => supabase.from('reschedule_requests')
    .select('original_date, original_start_time, review_notes, batch_schedules(batch_id, app_users(full_name)), batch_planners(batch_id), requester:app_users!reschedule_requests_requested_by_fkey(full_name, role, roles)')
    .eq('status', 'approved').ilike('review_notes', '%Substitute:%')
    .gte('original_date', from).lte('original_date', to)
    .order('id').range(f, t) as unknown as PromiseLike<{ data: Req[] | null; error: { message: string } | null }>)
  const out = new Map<string, SubstituteInfo>()
  for (const r of data) {
    const sub = parseSubstitute(r.review_notes)
    if (!sub || !r.original_start_time) continue
    const sched = one(r.batch_schedules as { batch_id: string; app_users: unknown } | null)
    const plan = one(r.batch_planners as { batch_id: string } | null)
    const batchId = sched?.batch_id ?? plan?.batch_id
    if (!batchId) continue
    const req = one(r.requester as { full_name: string; role: string | null; roles: string[] | null } | null)
    const reqIsFaculty = !!req && (req.role === 'faculty' || (req.roles ?? []).includes('faculty'))
    const orig = one(sched?.app_users as { full_name: string } | null)?.full_name ?? (reqIsFaculty ? req!.full_name : null)
    out.set(subKey(batchId, r.original_date, r.original_start_time), { ...sub, inPlaceOf: orig && orig !== sub.name ? orig : null })
  }
  return out
}
