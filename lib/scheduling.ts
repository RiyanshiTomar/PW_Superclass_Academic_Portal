import type { SupabaseClient } from '@supabase/supabase-js'
import { timesOverlap, toMinutes } from '@/lib/utils'
import { minutesToTimeString } from '@/lib/validation'
import { classLectureIds, cancelledSlotKeys, slotCancelled } from '@/lib/audit-match'

function batchName(value: unknown): string {
  if (Array.isArray(value)) return (value[0] as { name?: string })?.name ?? 'another batch'
  return (value as { name?: string })?.name ?? 'another batch'
}

type BatchLite = { name?: string; start_date?: string; end_date?: string; status?: string }

function batchOf(value: unknown): BatchLite | null {
  if (Array.isArray(value)) return (value[0] as BatchLite) ?? null
  return (value as BatchLite) ?? null
}

/** Two ISO date ranges intersect? NULL bound = open (the whole batch). ISO
 *  strings compare chronologically, so plain string comparison is safe. */
function rangesIntersect(aFrom: string | null, aTo: string | null, bFrom: string | null, bTo: string | null): boolean {
  if (aTo && bFrom && aTo < bFrom) return false
  if (bTo && aFrom && bTo < aFrom) return false
  return true
}

/** Recurring weekly batch_schedules overlap. When newFrom/newTo are given, an
 *  existing slot only clashes if its active date-range also intersects the new
 *  slot's — so the same weekday+time in a NON-overlapping date segment is fine. */
export async function checkWeeklyScheduleOverlap(
  supabase: SupabaseClient,
  facultyId: string,
  dayOfWeek: number,
  startTime: string,
  endTime: string,
  ignoreBatchId?: string,
  newFrom?: string | null,
  newTo?: string | null
): Promise<string | false> {
  let query = supabase
    .from('batch_schedules')
    .select('batch_id, subject_id, start_time, end_time, effective_from, effective_to, batches(name, start_date, end_date, status)')
    .eq('faculty_id', facultyId)
    .eq('day_of_week', dayOfWeek)

  if (ignoreBatchId) query = query.neq('batch_id', ignoreBatchId)

  const { data } = await query
  if (!data?.length) return false
  // One-day check: a class cancelled that day doesn't hold the faculty.
  const cx = newFrom && newFrom === newTo ? await cancelledSlotKeys(supabase, newFrom) : null

  for (const row of data) {
    if (!timesOverlap(startTime, endTime, row.start_time.slice(0, 5), row.end_time.slice(0, 5))) continue
    if (cx && slotCancelled(cx, row)) continue
    const b = batchOf(row.batches)
    if (b?.status === 'Merged') continue
    const exFrom = (row.effective_from as string | null) ?? b?.start_date ?? null
    const exTo = (row.effective_to as string | null) ?? b?.end_date ?? null
    if ((newFrom || newTo) && !rangesIntersect(newFrom ?? null, newTo ?? null, exFrom, exTo)) continue
    return `Recurring class in batch "${batchName(row.batches)}"`
  }
  return false
}

/** Recurring weekly batch_schedules overlap for a ROOM — one classroom can
 *  only host one class at a time (checked across every batch at the centre).
 *  Date-range aware, like the faculty check above. */
export async function checkClassroomScheduleOverlap(
  supabase: SupabaseClient,
  classroomId: string,
  dayOfWeek: number,
  startTime: string,
  endTime: string,
  ignoreBatchId?: string,
  newFrom?: string | null,
  newTo?: string | null
): Promise<string | false> {
  let query = supabase
    .from('batch_schedules')
    .select('batch_id, subject_id, start_time, end_time, effective_from, effective_to, batches(name, start_date, end_date, status)')
    .eq('classroom_id', classroomId)
    .eq('day_of_week', dayOfWeek)

  if (ignoreBatchId) query = query.neq('batch_id', ignoreBatchId)

  const { data } = await query
  if (!data?.length) return false
  // One-day check: a class cancelled that day leaves the room free.
  const cx = newFrom && newFrom === newTo ? await cancelledSlotKeys(supabase, newFrom) : null

  for (const row of data) {
    if (!timesOverlap(startTime, endTime, row.start_time.slice(0, 5), row.end_time.slice(0, 5))) continue
    if (cx && slotCancelled(cx, row)) continue
    const b = batchOf(row.batches)
    if (b?.status === 'Merged') continue
    const exFrom = (row.effective_from as string | null) ?? b?.start_date ?? null
    const exTo = (row.effective_to as string | null) ?? b?.end_date ?? null
    if ((newFrom || newTo) && !rangesIntersect(newFrom ?? null, newTo ?? null, exFrom, exTo)) continue
    return `Room already hosts batch "${batchName(row.batches)}"`
  }
  return false
}

/** One-off batch_planners on a specific date */
export async function checkPlannerTimeOverlap(
  supabase: SupabaseClient,
  facultyId: string,
  plannedDate: string,
  startTime: string,
  durationMinutes: number,
  ignorePlannerId?: string
): Promise<string | false> {
  const newStart = toMinutes(startTime.slice(0, 5))
  const newEnd = newStart + durationMinutes

  let query = supabase
    .from('batch_planners')
    .select('id, batch_id, start_time, duration_minutes, batches(name)')
    .eq('faculty_id', facultyId)
    .eq('planned_date', plannedDate)
    .eq('is_buffer', false)
    .neq('status', 'cancelled')
    .not('start_time', 'is', null)

  if (ignorePlannerId) query = query.neq('id', ignorePlannerId)

  const { data: raw } = await query
  if (!raw?.length) return false
  // Only real classes hold the faculty (a lecture on a day its batch's
  // timetable doesn't run is not a class).
  const classes = await classLectureIds(supabase, Array.from(new Set(raw.map((r) => r.batch_id as string))), plannedDate, plannedDate)
  const data = raw.filter((r) => classes.has(r.id as string))

  for (const row of data) {
    const exStart = toMinutes(row.start_time!.slice(0, 5))
    const exEnd = exStart + row.duration_minutes
    if (newStart < exEnd && newEnd > exStart) {
      return `Planned lecture in batch "${batchName(row.batches)}" on same date`
    }
  }
  return false
}

/** A faculty invigilating a (non-cancelled) test on that date at that time */
export async function checkTestTimeOverlap(
  supabase: SupabaseClient,
  facultyId: string,
  date: string,
  startTime: string,
  durationMinutes: number
): Promise<string | false> {
  const newStart = toMinutes(startTime.slice(0, 5))
  const newEnd = newStart + durationMinutes
  const { data } = await supabase
    .from('test_schedules')
    .select('name, start_time, duration_minutes')
    .eq('faculty_id', facultyId)
    .eq('test_date', date)
    .neq('stage', 'Cancelled')
  for (const row of data ?? []) {
    if (!row.start_time) continue
    const exStart = toMinutes((row.start_time as string).slice(0, 5))
    if (newStart < exStart + ((row.duration_minutes as number) || 60) && newEnd > exStart) return `Test "${row.name}" on same date`
  }
  return false
}

/** Full overlap check when assigning a planner time (weekly + other planners + tests) */
export async function checkFacultyAssignmentOverlap(
  supabase: SupabaseClient,
  facultyId: string,
  plannedDate: string,
  startTime: string,
  durationMinutes: number,
  ignorePlannerId?: string
): Promise<string | false> {
  const date = new Date(plannedDate + 'T12:00:00')
  const dayOfWeek = date.getDay()
  const endTime = minutesToTimeString(toMinutes(startTime.slice(0, 5)) + durationMinutes)

  const weekly = await checkWeeklyScheduleOverlap(
    supabase,
    facultyId,
    dayOfWeek,
    startTime.slice(0, 5),
    endTime,
    undefined,
    plannedDate,
    plannedDate
  )
  if (weekly) return `Overlap with ${weekly}`

  const planner = await checkPlannerTimeOverlap(
    supabase,
    facultyId,
    plannedDate,
    startTime,
    durationMinutes,
    ignorePlannerId
  )
  if (planner) return `Overlap with ${planner}`

  const test = await checkTestTimeOverlap(supabase, facultyId, plannedDate, startTime, durationMinutes)
  if (test) return `Overlap with ${test}`

  return false
}

/** Faculty at a centre who are FREE for a given slot (weekday+time on a date) —
 *  so central can offer a substitute when a class is being cancelled. Excludes
 *  the original faculty; subject-teachers are returned first. */
export async function freeFacultyForSlot(
  supabase: SupabaseClient,
  args: { centreId: string; subjectId: string | null; date: string; startTime: string; durationMinutes: number; excludeFacultyId?: string | null }
): Promise<{ id: string; full_name: string; teachesSubject: boolean }[]> {
  const dayOfWeek = new Date(args.date + 'T12:00:00').getDay()
  const start = args.startTime.slice(0, 5)
  const endTime = minutesToTimeString(toMinutes(start) + args.durationMinutes)

  const { data: centreFac } = await supabase.rpc('list_active_faculty', { p_centre_id: args.centreId })
  const cands = (((centreFac as { id: string; full_name: string }[]) ?? [])).filter((f) => f.id !== args.excludeFacultyId)

  let teaches = new Set<string>()
  if (args.subjectId) {
    const { data: fs } = await supabase.from('faculty_subjects').select('faculty_id').eq('subject_id', args.subjectId)
    teaches = new Set((fs ?? []).map((r) => r.faculty_id as string))
  }

  const checked = await Promise.all(cands.map(async (f) => {
    const weekly = await checkWeeklyScheduleOverlap(supabase, f.id, dayOfWeek, start, endTime, undefined, args.date, args.date)
    if (weekly) return null
    const dated = await checkPlannerTimeOverlap(supabase, f.id, args.date, args.startTime, args.durationMinutes)
    if (dated) return null
    if (await checkTestTimeOverlap(supabase, f.id, args.date, args.startTime, args.durationMinutes)) return null
    return { id: f.id, full_name: f.full_name, teachesSubject: teaches.has(f.id) }
  }))
  return checked
    .filter((x): x is { id: string; full_name: string; teachesSubject: boolean } => !!x)
    .sort((a, b) => (b.teachesSubject ? 1 : 0) - (a.teachesSubject ? 1 : 0) || a.full_name.localeCompare(b.full_name))
}

export type SlotFaculty = {
  id: string; full_name: string
  teachesSubject: boolean                    // teaches the cancelled class's subject
  batchSubjects: { id: string; name: string }[] // subjects they teach in THIS batch (other than the cancelled one)
  free: boolean; busy: string | null         // busy = why they can't take this slot
}

/** Every teacher Central could put in a class's slot: the centre's faculty,
 *  everyone who teaches a batch of this centre, and this batch's own teachers
 *  (any centre). Each is marked free or busy (another class / test at that
 *  time) — free ones first: this batch's teachers, then the subject's
 *  teachers, then the rest. */
export async function facultyForSlot(
  supabase: SupabaseClient,
  args: { centreId: string; batchId: string; subjectId: string | null; date: string; startTime: string; durationMinutes: number; excludeFacultyId?: string | null }
): Promise<SlotFaculty[]> {
  const dayOfWeek = new Date(args.date + 'T12:00:00').getDay()
  const start = args.startTime.slice(0, 5)
  const endTime = minutesToTimeString(toMinutes(start) + args.durationMinutes)
  type U = { id: string; full_name: string; status?: string | null }
  type SegRow = { batch_id: string; faculty_id: string | null; subject_id: string | null; effective_to: string | null; subjects: { name: string } | { name: string }[] | null; app_users: U | U[] | null }
  const one = <T,>(v: T | T[] | null): T | null => (Array.isArray(v) ? v[0] ?? null : v)

  const [{ data: centreFac }, { data: centreSegs }, { data: ownSegs }, { data: fs }] = await Promise.all([
    supabase.rpc('list_active_faculty', { p_centre_id: args.centreId }),
    supabase.from('batch_schedules').select('batch_id, faculty_id, subject_id, effective_to, subjects(name), app_users(id, full_name, status), batches!inner(centre_id, status)')
      .eq('batches.centre_id', args.centreId).neq('batches.status', 'Merged').not('faculty_id', 'is', null),
    supabase.from('batch_schedules').select('batch_id, faculty_id, subject_id, effective_to, subjects(name), app_users(id, full_name, status)').eq('batch_id', args.batchId),
    args.subjectId ? supabase.from('faculty_subjects').select('faculty_id').eq('subject_id', args.subjectId) : Promise.resolve({ data: [] as { faculty_id: string }[] }),
  ])
  const teaches = new Set(((fs ?? []) as { faculty_id: string }[]).map((r) => r.faculty_id))

  const cands = new Map<string, { id: string; full_name: string; batchSubjects: Map<string, string> }>()
  const add = (id: string | null | undefined, name: string | null | undefined) => {
    if (!id || id === args.excludeFacultyId) return null
    if (!cands.has(id)) cands.set(id, { id, full_name: name || 'Faculty', batchSubjects: new Map() })
    return cands.get(id)!
  }
  for (const f of (centreFac ?? []) as { id: string; full_name: string }[]) add(f.id, f.full_name)
  const current = (s: SegRow) => !s.effective_to || s.effective_to >= args.date
  for (const s of [...((centreSegs ?? []) as unknown as SegRow[]), ...((ownSegs ?? []) as unknown as SegRow[])]) {
    const u = one(s.app_users)
    if (!u || (u.status && u.status !== 'active') || !current(s)) continue
    const c = add(u.id, u.full_name)
    if (c && s.batch_id === args.batchId && s.subject_id) {
      if (s.subject_id === args.subjectId) teaches.add(u.id)
      else c.batchSubjects.set(s.subject_id, one(s.subjects)?.name ?? 'their subject')
    }
  }

  const checked = await Promise.all(Array.from(cands.values()).map(async (f) => {
    const busy = (await checkWeeklyScheduleOverlap(supabase, f.id, dayOfWeek, start, endTime, undefined, args.date, args.date))
      || (await checkPlannerTimeOverlap(supabase, f.id, args.date, args.startTime, args.durationMinutes))
      || (await checkTestTimeOverlap(supabase, f.id, args.date, args.startTime, args.durationMinutes))
    return {
      id: f.id, full_name: f.full_name, teachesSubject: teaches.has(f.id),
      batchSubjects: Array.from(f.batchSubjects.entries()).map(([id, name]) => ({ id, name })),
      free: !busy, busy: busy || null,
    }
  }))
  const rank = (x: SlotFaculty) => (x.free ? 0 : 10) + (x.batchSubjects.length ? 0 : 2) + (x.teachesSubject ? 0 : 1)
  return checked.sort((a, b) => rank(a) - rank(b) || a.full_name.localeCompare(b.full_name))
}
