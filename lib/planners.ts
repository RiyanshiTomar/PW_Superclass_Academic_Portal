import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysToDate, daysBetween, toMinutes } from '@/lib/utils'
import { isDateInRange } from '@/lib/validation'
import { notifyUsers } from '@/lib/notifications'
import { resolveTestConflicts, shiftSubjectForward, validateTestSlot } from '@/lib/tests'
import { realignBatchPlanner, SUB_REVISION_CHAPTER } from '@/lib/realign'
import { classIdsFromRows } from '@/lib/audit-match'
import { WEEKLY_SLOT_COLS as WEEKLY_COLS_FOR_FLOW } from '@/lib/utils'
import { fetchAll } from '@/lib/supabase/fetch-all'

// ============================================================
// Planner engine: create planners, assign (materialise) them onto
// batches with faculty + overlap validation, drive stages, and
// cascade-shift the rest of a planner when a lecture is rescheduled
// or cancelled. `batch_planners` is the materialised (concrete) table.
// ============================================================

export type PlannerLectureInput = {
  subject_id: string | null
  faculty_id: string | null
  chapter: string
  topic_name: string
  planned_date: string
  start_time: string | null
  duration_minutes: number
  is_buffer?: boolean
  status?: string
}

export type BatchLite = { id: string; centre_id: string; start_date: string; end_date: string }

type RowResult = { imported: number; errors: string[]; moved: string[] }

// --- Faculty availability (for cascade re-validation) ---------------------

type WeeklyBusy = { day_of_week: number; start: number; end: number; from: string | null; to: string | null }
type DatedBusy = { date: string; start: number; end: number }

/** All committed time of one faculty / one room: weekly recurring slots (only
 *  while their segment & batch are running), dated planner lectures (buffers
 *  and cancelled rows hold nothing) and non-cancelled tests. `excludeIds` are
 *  batch_planners row ids being moved. Two DIFFERENT rooms at the same time are
 *  fine — a clash is only ever the same faculty, or the same room, twice. */
const todayISO = () => new Date().toISOString().split('T')[0]

async function busyExcluding(
  supabase: SupabaseClient,
  col: 'faculty_id' | 'classroom_id',
  id: string,
  excludeIds: string[]
): Promise<{ weekly: WeeklyBusy[]; dated: DatedBusy[] }> {
  const [weeklyRes, datedRes, testRes] = await Promise.all([
    supabase
      .from('batch_schedules')
      .select('day_of_week, start_time, end_time, effective_from, effective_to, batches(start_date, end_date, status)')
      .eq(col, id),
    fetchAll<{ id: string; planned_date: string; start_time: string; duration_minutes: number }>((from, to) => supabase
      .from('batch_planners')
      .select('id, planned_date, start_time, duration_minutes')
      .eq(col, id)
      .eq('is_buffer', false)
      .neq('status', 'cancelled')
      .gte('planned_date', todayISO())
      .not('start_time', 'is', null)
      .order('id').range(from, to)),
    fetchAll<{ test_date: string; start_time: string | null; duration_minutes: number }>((from, to) => supabase
      .from('test_schedules')
      .select('test_date, start_time, duration_minutes')
      .eq(col, id)
      .neq('stage', 'Cancelled')
      .gte('test_date', todayISO())
      .order('id').range(from, to)),
  ])

  const weekly: WeeklyBusy[] = (weeklyRes.data ?? [])
    .filter((r) => {
      const b = (Array.isArray(r.batches) ? r.batches[0] : r.batches) as { status?: string } | null
      return b?.status !== 'Merged'
    })
    .map((r) => {
      const b = (Array.isArray(r.batches) ? r.batches[0] : r.batches) as { start_date?: string; end_date?: string } | null
      return {
        day_of_week: r.day_of_week as number,
        start: toMinutes((r.start_time as string).slice(0, 5)),
        end: toMinutes((r.end_time as string).slice(0, 5)),
        from: (r.effective_from as string | null) ?? b?.start_date ?? null,
        to: (r.effective_to as string | null) ?? b?.end_date ?? null,
      }
    })

  const exclude = new Set(excludeIds)
  const dated: DatedBusy[] = datedRes.data
    .filter((r) => !exclude.has(r.id as string))
    .map((r) => {
      const start = toMinutes((r.start_time as string).slice(0, 5))
      return { date: r.planned_date as string, start, end: start + (r.duration_minutes as number) }
    })
  for (const t of testRes.data) {
    if (!t.start_time) continue
    const start = toMinutes((t.start_time as string).slice(0, 5))
    dated.push({ date: t.test_date as string, start, end: start + ((t.duration_minutes as number) || 60) })
  }

  return { weekly, dated }
}

const facultyBusyExcluding = (supabase: SupabaseClient, facultyId: string, excludeIds: string[]) =>
  busyExcluding(supabase, 'faculty_id', facultyId, excludeIds)

const classroomBusyExcluding = (supabase: SupabaseClient, classroomId: string, excludeIds: string[]) =>
  busyExcluding(supabase, 'classroom_id', classroomId, excludeIds)

/** Does a proposed lecture conflict with the faculty's (or room's) other commitments? */
function conflictReason(
  date: string,
  startTime: string,
  durationMinutes: number,
  busy: { weekly: WeeklyBusy[]; dated: DatedBusy[] }
): string | null {
  // Past dates are already-conducted history — never validated for overlaps.
  // We only ever guard today onwards (the whole plan revolves around what's
  // still to come; a clash on a finished class is meaningless).
  const today = new Date().toISOString().split('T')[0]
  if (date < today) return null

  const start = toMinutes(startTime.slice(0, 5))
  const end = start + durationMinutes
  const dow = new Date(date + 'T12:00:00').getDay()

  for (const w of busy.weekly) {
    if (w.day_of_week !== dow || start >= w.end || end <= w.start) continue
    // A recurring slot only occupies dates inside its active segment (NULL =
    // whole batch → always). A class outside that segment doesn't clash.
    if (w.from && date < w.from) continue
    if (w.to && date > w.to) continue
    return `overlaps a recurring class on ${date}`
  }
  for (const d of busy.dated) {
    if (d.date === date && start < d.end && end > d.start) {
      return `overlaps another lecture or test on ${date}`
    }
  }
  return null
}

// --- Create ---------------------------------------------------------------

export async function createPlanner(
  supabase: SupabaseClient,
  meta: { name: string; program_id: string | null; description: string; created_by: string | null },
  lectures: PlannerLectureInput[]
): Promise<{ plannerId: string } | { error: string }> {
  const { data: planner, error } = await supabase
    .from('planners')
    .insert({
      name: meta.name,
      program_id: meta.program_id,
      description: meta.description,
      created_by: meta.created_by,
    })
    .select('id')
    .single()

  if (error || !planner) return { error: error?.message ?? 'Failed to create planner.' }

  const rows = lectures.map((l, i) => ({
    planner_id: planner.id,
    subject_id: l.subject_id,
    faculty_id: l.faculty_id,
    chapter: l.chapter,
    topic_name: l.topic_name,
    planned_date: l.planned_date,
    start_time: l.start_time,
    duration_minutes: l.duration_minutes,
    is_buffer: l.is_buffer ?? false,
    status: l.status ?? 'planned',
    sequence_no: i,
  }))

  const { error: lecErr } = await supabase.from('planner_lectures').insert(rows)
  if (lecErr) {
    // Roll back the empty planner so we don't leave orphans.
    await supabase.from('planners').delete().eq('id', planner.id)
    return { error: lecErr.message }
  }

  return { plannerId: planner.id }
}

// --- Assign / materialise -------------------------------------------------

/** Build the materialised batch_planners rows for a link. Each lecture uses
 *  its OWN faculty; validated against the batch date range, that the faculty
 *  teaches at the batch's centre, and the faculty's other commitments. */
async function materialise(
  supabase: SupabaseClient,
  linkId: string,
  plannerId: string,
  batch: BatchLite,
  stage: string
): Promise<RowResult> {
  const { data: lectures } = await supabase
    .from('planner_lectures')
    .select('id, subject_id, faculty_id, chapter, topic_name, planned_date, start_time, duration_minutes, is_buffer')
    .eq('planner_id', plannerId)
    .order('sequence_no', { ascending: true })

  const errors: string[] = []
  if (!lectures || lectures.length === 0) return { imported: 0, errors: ['Planner has no lectures.'], moved: [] }

  // Which faculty actually teach at this batch's centre.
  const { data: centreFac } = await supabase.rpc('list_active_faculty', { p_centre_id: batch.centre_id })
  const centreFacultyIds = new Set(((centreFac as { id: string }[]) ?? []).map((f) => f.id))

  // The batch's weekly timetable is the source of a lecture's TIME and ROOM: a
  // dated planner lecture rides the matching weekly class slot (same subject +
  // same weekday). We index those slots by (subject : day_of_week).
  const { data: sched } = await supabase
    .from('batch_schedules')
    .select('subject_id, classroom_id, day_of_week, start_time, end_time, effective_from, effective_to')
    .eq('batch_id', batch.id)
  type WeeklySlot = { start: string; durationMinutes: number; classroom_id: string | null; from: string | null; to: string | null }
  // A (subject : weekday) can have MORE THAN ONE slot now — different date
  // segments (e.g. Mon 9–10 for 20 Jul–01 Aug, then a different room after). We
  // keep them all and pick the one whose active range contains the lecture date.
  const slotsBySubjectDay = new Map<string, WeeklySlot[]>()
  const roomBySubject = new Map<string, string>()
  for (const s of (sched ?? []) as { subject_id: string | null; classroom_id: string | null; day_of_week: number; start_time: string; end_time: string; effective_from: string | null; effective_to: string | null }[]) {
    if (!s.subject_id) continue
    if (s.classroom_id && !roomBySubject.has(s.subject_id)) roomBySubject.set(s.subject_id, s.classroom_id)
    const key = `${s.subject_id}:${s.day_of_week}`
    const st = s.start_time.slice(0, 5)
    const list = slotsBySubjectDay.get(key) ?? []
    list.push({ start: st, durationMinutes: toMinutes(s.end_time.slice(0, 5)) - toMinutes(st), classroom_id: s.classroom_id ?? null, from: s.effective_from ?? null, to: s.effective_to ?? null })
    slotsBySubjectDay.set(key, list)
  }
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

  // Subject names (for clear error/relocation messages).
  const subjIds = Array.from(new Set(lectures.map((l) => l.subject_id).filter(Boolean))) as string[]
  const { data: subjRows } = subjIds.length
    ? await supabase.from('subjects').select('id, name').in('id', subjIds)
    : { data: [] as { id: string; name: string }[] }
  const subjNameById = new Map(((subjRows ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]))
  const subjectLabel = (id: string | null) => (id ? subjNameById.get(id) ?? 'This subject' : 'This subject')

  // Pick the weekly slot that governs a (subject, date): the date-segment whose
  // active range contains the date, else the first slot for that weekday.
  const slotForDate = (sid: string, date: string): WeeklySlot | null => {
    const dow = new Date(date + 'T12:00:00').getDay()
    const list = slotsBySubjectDay.get(`${sid}:${dow}`) ?? []
    return list.find((sl) => (!sl.from || date >= sl.from) && (!sl.to || date <= sl.to)) ?? list[0] ?? null
  }
  const subjectHasAnySlot = (sid: string) => {
    for (let d = 0; d < 7; d++) if (slotsBySubjectDay.has(`${sid}:${d}`)) return true
    return false
  }
  // Dates already occupied per subject — so a RELOCATED lecture never lands on
  // top of another class of the same subject (which would overlap its slot).
  const usedBySubject = new Map<string, Set<string>>()
  const useDate = (sid: string, iso: string) => { if (!usedBySubject.has(sid)) usedBySubject.set(sid, new Set()); usedBySubject.get(sid)!.add(iso) }
  // The subject's next real class-date on/after `fromISO` not already taken.
  const nextFreeClassDate = (sid: string, fromISO: string): string | null => {
    const used = usedBySubject.get(sid) ?? new Set<string>()
    const endBound = new Date(addDaysToDate(batch.end_date, 365) + 'T12:00:00')
    const d = new Date(fromISO + 'T12:00:00')
    let guard = 0
    while (d <= endBound && guard++ < 4000) {
      const iso = d.toISOString().split('T')[0]
      if (!used.has(iso) && slotForDate(sid, iso)) return iso
      d.setDate(d.getDate() + 1)
    }
    return null
  }
  // Pre-pass: reserve every lecture that already sits on a valid class-date, so
  // relocations only fill genuinely free dates (never double-book a subject).
  for (const l of lectures) {
    if (!l.subject_id) continue
    const d = l.planned_date as string
    if (slotForDate(l.subject_id as string, d)) useDate(l.subject_id as string, d)
  }
  const moved: string[] = []

  const busyCache: Record<string, { weekly: WeeklyBusy[]; dated: DatedBusy[] }> = {}
  const roomBusyCache: Record<string, { weekly: WeeklyBusy[]; dated: DatedBusy[] }> = {}
  const toInsert: Record<string, unknown>[] = []

  for (const l of lectures) {
    let date = l.planned_date as string
    const label = `${l.topic_name || 'Lecture'} (${date})`
    const facultyId = l.faculty_id as string | null

    // Faculty is OPTIONAL — a lecture can be left unassigned (TBD) and the
    // teacher filled in later. Only validate the centre when one is set.
    if (facultyId && !centreFacultyIds.has(facultyId)) { errors.push(`${label}: faculty does not teach at this batch's centre`); continue }
    // Allow up to a year past the end date: an over-length planner (more classes
    // than the schedule holds) legitimately spills past the batch end.
    if (!isDateInRange(new Date(date + 'T12:00:00'), batch.start_date, addDaysToDate(batch.end_date, 365))) {
      errors.push(`${label}: date is before the batch starts or far beyond its end`)
      continue
    }

    const dow = new Date(date + 'T12:00:00').getDay()
    // Pick the segment whose active range contains this date; fall back to the
    // first slot for that (subject, weekday) so legacy planners still work.
    const slot = l.subject_id ? slotForDate(l.subject_id as string, date) : null

    let startTime: string | null
    let duration: number
    let classroomId: string | null

    if (slot) {
      // Ride the weekly class slot: its time & room, already overlap-validated
      // when the schedule was built — no re-check needed.
      startTime = slot.start
      duration = slot.durationMinutes
      classroomId = slot.classroom_id
    } else if (l.start_time) {
      // Legacy / explicit time (e.g. an older planner) — validate like before.
      startTime = l.start_time as string
      duration = l.duration_minutes as number
      classroomId = l.subject_id ? roomBySubject.get(l.subject_id as string) ?? null : null
      const st = startTime.slice(0, 5)
      const reserve = { date, start: toMinutes(st), end: toMinutes(st) + duration }
      if (facultyId) {
        if (!busyCache[facultyId]) busyCache[facultyId] = await facultyBusyExcluding(supabase, facultyId, [])
        const busy = busyCache[facultyId]
        const reason = conflictReason(date, startTime, duration, busy)
        if (reason) { errors.push(`${label}: ${reason}`); continue }
        busy.dated.push(reserve)
      }
      if (classroomId) {
        if (!roomBusyCache[classroomId]) roomBusyCache[classroomId] = await classroomBusyExcluding(supabase, classroomId, [])
        const roomBusy = roomBusyCache[classroomId]
        const rReason = conflictReason(date, startTime, duration, roomBusy)
        if (rReason) { errors.push(`${label}: room ${rReason}`); continue }
        roomBusy.dated.push(reserve)
      }
    } else if (l.subject_id && subjectHasAnySlot(l.subject_id as string)) {
      // The date's weekday has no class for this subject — DON'T drop the
      // lecture. Snap it forward to the subject's next real class-date (its own
      // valid slots are never stolen — they were reserved in the pre-pass), and
      // inherit that day's time & room. This is why a chapter can never silently
      // vanish just because its uploaded date landed on a non-class weekday.
      const newDate = nextFreeClassDate(l.subject_id as string, date)
      if (!newDate) {
        errors.push(`${label}: no free class-date left to place it (the schedule is full) — add more weekly slots or remove a class`)
        continue
      }
      const newSlot = slotForDate(l.subject_id as string, newDate)!
      moved.push(`“${l.topic_name || l.chapter || 'lecture'}”: ${WEEKDAYS[dow]} ${date} → ${WEEKDAYS[new Date(newDate + 'T12:00:00').getDay()]} ${newDate}`)
      date = newDate
      useDate(l.subject_id as string, newDate)
      startTime = newSlot.start
      duration = newSlot.durationMinutes
      classroomId = newSlot.classroom_id
    } else {
      // The subject itself has NO weekly slot anywhere — genuinely unplaceable.
      errors.push(`${label}: “${subjectLabel(l.subject_id as string | null)}” has no weekly class in this batch's timetable — add its slot, then re-assign`)
      continue
    }

    toInsert.push({
      batch_id: batch.id,
      subject_id: l.subject_id,
      chapter: l.chapter,
      topic_name: l.topic_name,
      faculty_id: facultyId,
      classroom_id: classroomId,
      planned_date: date,
      start_time: startTime,
      duration_minutes: duration,
      is_buffer: (l.is_buffer as boolean) ?? false,
      stage,
      link_id: linkId,
      planner_lecture_id: l.id,
    })
  }

  if (toInsert.length > 0) {
    const { error } = await supabase.from('batch_planners').insert(toInsert)
    if (error) return { imported: 0, errors: [error.message], moved: [] }
  }
  return { imported: toInsert.length, errors, moved }
}

/** Link a planner to a batch and materialise its lectures (each with its own faculty). */
export async function assignPlanner(
  supabase: SupabaseClient,
  args: { plannerId: string; batch: BatchLite; stage?: string }
): Promise<{ ok: boolean; linkId?: string; imported: number; errors: string[]; moved?: string[] }> {
  const stage = args.stage ?? 'Draft'

  // One planner can only be linked to a batch once (UNIQUE constraint).
  const { data: existing } = await supabase
    .from('batch_planner_links')
    .select('id')
    .eq('planner_id', args.plannerId)
    .eq('batch_id', args.batch.id)
    .maybeSingle()
  if (existing) {
    return { ok: false, imported: 0, errors: ['This planner is already linked to this batch.'] }
  }

  const { data: link, error } = await supabase
    .from('batch_planner_links')
    .insert({
      planner_id: args.plannerId,
      batch_id: args.batch.id,
      stage,
    })
    .select('id')
    .single()

  if (error || !link) return { ok: false, imported: 0, errors: [error?.message ?? 'Failed to link.'] }

  const result = await materialise(supabase, link.id, args.plannerId, args.batch, stage)

  if (result.imported === 0) {
    // Nothing usable landed — undo the link so it doesn't dangle.
    await supabase.from('batch_planner_links').delete().eq('id', link.id)
    return { ok: false, imported: 0, errors: result.errors.length ? result.errors : ['No lectures could be assigned.'] }
  }

  // Guarantee no class sits on an existing test: tests take priority.
  await resolveTestConflicts(supabase, args.batch.id)

  return { ok: true, linkId: link.id, imported: result.imported, errors: result.errors, moved: result.moved }
}

/** Re-materialise a link after its planner was edited (Draft/Rework only). */
export async function rematerialiseLink(
  supabase: SupabaseClient,
  linkId: string
): Promise<{ ok: boolean; imported: number; errors: string[]; moved?: string[] }> {
  const { data: link } = await supabase
    .from('batch_planner_links')
    .select('id, planner_id, batch_id, stage, batches(id, centre_id, start_date, end_date)')
    .eq('id', linkId)
    .single()
  if (!link) return { ok: false, imported: 0, errors: ['Link not found.'] }

  const b = Array.isArray(link.batches) ? link.batches[0] : link.batches
  if (!b) return { ok: false, imported: 0, errors: ['Batch not found.'] }

  // Rebuilding deletes every lecture of the link — never once the batch has
  // history (a conducted / audited / past class): that would erase it.
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
  const { count: history } = await supabase.from('batch_planners').select('id', { count: 'exact', head: true })
    .eq('link_id', linkId).eq('is_buffer', false).or(`status.eq.conducted,planned_date.lt.${todayIST}`)
  if (history) return { ok: false, imported: 0, errors: ['This planner is already running for the batch (it has past or conducted classes), so it can’t be rebuilt — that would erase them. Change its lectures in Edit Planner instead; dates re-flow automatically.'] }

  await supabase.from('batch_planners').delete().eq('link_id', linkId)
  const result = await materialise(
    supabase,
    linkId,
    link.planner_id as string,
    { id: b.id, centre_id: b.centre_id, start_date: b.start_date, end_date: b.end_date },
    link.stage as string
  )
  // Re-materialise rebuilds the concrete rows from scratch — re-apply test
  // priority so nothing lands back on a test.
  await resolveTestConflicts(supabase, b.id)
  return { ok: result.imported > 0, imported: result.imported, errors: result.errors, moved: result.moved }
}

// --- Stages ---------------------------------------------------------------

export async function setLinkStage(
  supabase: SupabaseClient,
  linkId: string,
  stage: string
): Promise<{ error: string | null }> {
  const patch: Record<string, unknown> = { stage }
  if (stage === 'Faculty Assigned') patch.assigned_at = new Date().toISOString()

  const { error } = await supabase.from('batch_planner_links').update(patch).eq('id', linkId)
  if (error) return { error: error.message }

  let syncErr: { message: string } | null = null
  if (stage === 'Faculty Assigned') {
    const today = new Date().toISOString().split('T')[0]
    // Lectures already in the past are done — auto-confirm them so they sit on
    // the faculty calendar without asking for confirmation. Only upcoming
    // lectures (today onward) go to the faculty to confirm.
    const past = await supabase.from('batch_planners').update({ stage: 'Confirmed' }).eq('link_id', linkId).lt('planned_date', today)
    const upcoming = await supabase.from('batch_planners').update({ stage: 'Faculty Assigned' }).eq('link_id', linkId).gte('planned_date', today)
    syncErr = past.error ?? upcoming.error ?? null

    // Alert only faculty who actually have upcoming lectures to confirm
    // (skip unassigned/TBD lectures — no one to notify yet).
    const { data } = await supabase.from('batch_planners').select('faculty_id').eq('link_id', linkId).gte('planned_date', today)
    await notifyUsers(supabase, (data ?? []).map((r) => r.faculty_id as string | null).filter((id): id is string => !!id), {
      type: 'planner', title: 'New planner assigned', body: 'Review and confirm your upcoming lectures.', link: '/faculty/planners',
    })
  } else {
    const { error } = await supabase.from('batch_planners').update({ stage }).eq('link_id', linkId)
    syncErr = error
  }
  return { error: syncErr?.message ?? null }
}

/** Release ONE week of a link's lectures to faculty (central publishes the
 *  schedule week by week). Within the week: past dates auto-Confirm, today
 *  onward go to the faculty to confirm. Only not-yet-sent (Draft/Rework)
 *  lectures are touched, so re-sending is safe. */
export async function sendWeekToFaculty(
  supabase: SupabaseClient,
  linkId: string,
  weekStart: string,
  weekEnd: string,
  weekLabel: string
): Promise<{ error: string | null; upcoming: number }> {
  const today = new Date().toISOString().split('T')[0]
  const past = await supabase.from('batch_planners').update({ stage: 'Confirmed' })
    .eq('link_id', linkId).in('stage', ['Draft', 'Rework'])
    .gte('planned_date', weekStart).lte('planned_date', weekEnd).lt('planned_date', today)
  const up = await supabase.from('batch_planners').update({ stage: 'Faculty Assigned' })
    .eq('link_id', linkId).in('stage', ['Draft', 'Rework'])
    .gte('planned_date', weekStart).lte('planned_date', weekEnd).gte('planned_date', today)
  const err = past.error ?? up.error
  if (err) return { error: err.message, upcoming: 0 }

  // Mark the link in-progress so its overall stage reflects it's with faculty.
  await supabase.from('batch_planner_links').update({ stage: 'Faculty Assigned', assigned_at: new Date().toISOString() }).eq('id', linkId)

  const { data } = await supabase.from('batch_planners').select('faculty_id')
    .eq('link_id', linkId).eq('stage', 'Faculty Assigned')
    .gte('planned_date', weekStart).lte('planned_date', weekEnd)
  const ids = Array.from(new Set((data ?? []).map((r) => r.faculty_id as string | null).filter((x): x is string => !!x)))
  if (ids.length) await notifyUsers(supabase, ids, { type: 'planner', title: 'Schedule sent for the week', body: `Confirm your lectures for the week of ${weekLabel}.`, link: '/faculty/planners' })
  return { error: null, upcoming: (data ?? []).length }
}

// --- Cascade shift on reschedule / cancellation ---------------------------

type TargetRow = {
  id: string
  link_id: string | null
  faculty_id: string | null
  classroom_id: string | null
  planned_date: string
  start_time: string | null
  duration_minutes: number
  batch_id?: string
  subject_id?: string | null
}

const NO_BUSY = (): { weekly: WeeklyBusy[]; dated: DatedBusy[] } => ({ weekly: [], dated: [] })

/** Reschedule one materialised lecture to a new date/time. All later lectures
 *  of the same subject in this planner-link are shifted onto the NEXT available
 *  class-date within the batch's end_date — consuming buffer slots rather than
 *  pushing the batch past its planned finish. No partial writes: validate first. */
export async function cascadeReschedule(
  supabase: SupabaseClient,
  rowId: string,
  newDate: string,
  newTime: string | null,
  override?: { topic_name?: string | null; chapter?: string | null }
): Promise<{ ok: boolean; shifted: number; error?: string }> {
  const { data: target } = await supabase
    .from('batch_planners')
    .select('id, link_id, faculty_id, classroom_id, planned_date, start_time, duration_minutes, batch_id, subject_id')
    .eq('id', rowId)
    .single<TargetRow & { batch_id: string; subject_id: string | null }>()
  if (!target) return { ok: false, shifted: 0, error: 'Lecture not found.' }

  const targetTime = newTime || target.start_time

  // Validate the target's new slot (faculty + room free).
  const movingIds = [target.id]
  const busy = target.faculty_id ? await facultyBusyExcluding(supabase, target.faculty_id, movingIds) : NO_BUSY()
  if (targetTime) {
    const reason = conflictReason(newDate, targetTime, target.duration_minutes, busy)
    if (reason) return { ok: false, shifted: 0, error: `Cannot reschedule: ${reason}.` }
    if (target.classroom_id) {
      const roomBusy = await classroomBusyExcluding(supabase, target.classroom_id, movingIds)
      const rReason = conflictReason(newDate, targetTime, target.duration_minutes, roomBusy)
      if (rReason) return { ok: false, shifted: 0, error: `Cannot reschedule: room ${rReason}.` }
    }
  }

  // Move the target lecture first.
  const targetPatch: Record<string, unknown> = { planned_date: newDate, start_time: targetTime }
  if (override?.topic_name?.trim()) targetPatch.topic_name = override.topic_name.trim()
  if (override?.chapter?.trim()) targetPatch.chapter = override.chapter.trim()
  const { error: tErr } = await supabase.from('batch_planners').update(targetPatch).eq('id', target.id)
  if (tErr) return { ok: false, shifted: 0, error: tErr.message }

  // Now re-pack all SUBSEQUENT real (non-buffer) lectures of the same subject
  // onto the next available class-dates within the batch's end_date.
  // This is identical to what shiftSubjectForward does for tests — buffers
  // absorb the displaced lecture, end_date never moves.
  if (!target.batch_id || !target.subject_id) return { ok: true, shifted: 0 }

  const { data: b } = await supabase.from('batches').select('end_date').eq('id', target.batch_id).single<{ end_date: string }>()
  const endDate = b?.end_date ?? newDate

  // Build ordered class-dates for this subject within the batch (today → end_date).
  const { data: sched } = await supabase
    .from('batch_schedules')
    .select('day_of_week, start_time, end_time, classroom_id')
    .eq('batch_id', target.batch_id)
    .eq('subject_id', target.subject_id)
  const slotByDay = new Map<number, { start: string; duration: number; classroom: string | null }>()
  for (const s of (sched ?? []) as { day_of_week: number; start_time: string; end_time: string; classroom_id: string | null }[]) {
    if (!slotByDay.has(s.day_of_week))
      slotByDay.set(s.day_of_week, { start: s.start_time.slice(0, 5), duration: toMinutes(s.end_time.slice(0, 5)) - toMinutes(s.start_time.slice(0, 5)), classroom: s.classroom_id ?? null })
  }
  if (slotByDay.size === 0) return { ok: true, shifted: 0 } // no weekly slot — nothing to re-pack

  const classDates: string[] = []
  const fromDate = newDate < (new Date().toISOString().split('T')[0]) ? new Date().toISOString().split('T')[0] : newDate
  { const d = new Date(fromDate + 'T12:00:00'); const e = new Date(endDate + 'T12:00:00'); while (d <= e) { if (slotByDay.has(d.getDay())) classDates.push(d.toISOString().split('T')[0]); d.setDate(d.getDate() + 1) } }

  // Load all upcoming real lectures for this subject AFTER the target's new date.
  const { data: lecs } = await supabase
    .from('batch_planners')
    .select('id, planned_date')
    .eq('batch_id', target.batch_id)
    .eq('subject_id', target.subject_id)
    .eq('is_buffer', false)
    .neq('id', target.id) // target already moved
    .gt('planned_date', newDate)
    .order('planned_date', { ascending: true })
  const lectures = (lecs ?? []) as { id: string; planned_date: string }[]
  if (lectures.length === 0) return { ok: true, shifted: 0 }

  // Re-assign each to the next free class-date (same logic as shiftSubjectForward).
  let moved = 0
  let prevIdx = -1
  for (const l of lectures) {
    // Find next class-date strictly after both prevIdx and the lecture's own current date.
    let j = prevIdx + 1
    while (j < classDates.length && classDates[j] <= l.planned_date) j++
    if (j >= classDates.length) break // no buffer/class-date left within end_date
    const nd = classDates[j]
    prevIdx = j
    const slot = slotByDay.get(new Date(nd + 'T12:00:00').getDay())
    await supabase.from('batch_planners').update({
      planned_date: nd,
      start_time: slot?.start ?? null,
      duration_minutes: slot?.duration ?? 60,
      classroom_id: slot?.classroom ?? null,
    }).eq('id', l.id)
    moved++
  }

  return { ok: true, shifted: moved }
}

/** Add ONE extra lecture, cloning an existing (anchor) lecture's batch, link,
 *  faculty, subject, room, topic & chapter — for "I need one more class on this
 *  topic". No cascade (it's an addition, not a move), but the new slot is still
 *  validated against the faculty's and the room's other commitments. */
export async function addExtraLecture(
  supabase: SupabaseClient,
  anchorRowId: string,
  newDate: string,
  newTime: string | null,
  durationMinutes?: number,
  override?: { topic_name?: string | null; chapter?: string | null }
): Promise<{ ok: boolean; error?: string }> {
  const { data: anchor } = await supabase
    .from('batch_planners')
    .select('batch_id, link_id, faculty_id, classroom_id, subject_id, chapter, topic_name, duration_minutes, start_time, stage')
    .eq('id', anchorRowId)
    .single<{
      batch_id: string
      link_id: string | null
      faculty_id: string | null
      classroom_id: string | null
      subject_id: string | null
      chapter: string
      topic_name: string
      duration_minutes: number
      start_time: string | null
      stage: string
    }>()
  if (!anchor) return { ok: false, error: 'Original lecture not found.' }

  const startTime = newTime || anchor.start_time
  if (!startTime) return { ok: false, error: 'Pick a start time for the extra class.' }
  if (newDate < new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())) return { ok: false, error: 'That date has already passed — pick today or a later date.' }
  const dur = durationMinutes && durationMinutes > 0 ? durationMinutes : anchor.duration_minutes

  // Faculty must be free at the new slot (only when the lecture has a teacher).
  if (anchor.faculty_id) {
    const facBusy = await facultyBusyExcluding(supabase, anchor.faculty_id, [])
    const facReason = conflictReason(newDate, startTime, dur, facBusy)
    if (facReason) return { ok: false, error: `Faculty ${facReason}.` }
  }

  // The room must be free too (one class per room at a time).
  if (anchor.classroom_id) {
    const roomBusy = await classroomBusyExcluding(supabase, anchor.classroom_id, [])
    const roomReason = conflictReason(newDate, startTime, dur, roomBusy)
    if (roomReason) return { ok: false, error: `Room ${roomReason}.` }
  }

  const topicName = override?.topic_name?.trim() ? override.topic_name.trim() : anchor.topic_name
  const chapter = override?.chapter?.trim() ? override.chapter.trim() : anchor.chapter

  const { error } = await supabase.from('batch_planners').insert({
    batch_id: anchor.batch_id,
    subject_id: anchor.subject_id,
    chapter: chapter,
    topic_name: topicName,
    faculty_id: anchor.faculty_id,
    classroom_id: anchor.classroom_id,
    planned_date: newDate,
    start_time: startTime,
    duration_minutes: dur,
    stage: anchor.stage,
    link_id: anchor.link_id,
  })
  if (error) return { ok: false, error: error.message }
  // A class exists only on a running timetable slot — add a one-day slot.
  const slotErr = await addOneDaySlot(supabase, { batchId: anchor.batch_id, subjectId: anchor.subject_id, facultyId: anchor.faculty_id, classroomId: anchor.classroom_id, date: newDate, startTime, durationMinutes: dur })
  if (slotErr) return { ok: false, error: `Extra lecture added, but its timetable slot failed: ${slotErr}` }
  return { ok: true }
}

/** A one-day timetable slot (effective_from = effective_to = date). Every class
 *  must sit on a running timetable slot (lib/audit-match), so a class added or
 *  moved off the weekly pattern gets one of these. */
async function addOneDaySlot(
  supabase: SupabaseClient,
  a: { batchId: string; subjectId: string | null; facultyId: string | null; classroomId: string | null; date: string; startTime: string; durationMinutes: number }
): Promise<string | null> {
  const st = a.startTime.slice(0, 5)
  const end = toMinutes(st) + a.durationMinutes
  const endTime = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`
  const { error } = await supabase.from('batch_schedules').insert({
    batch_id: a.batchId, subject_id: a.subjectId, faculty_id: a.facultyId, classroom_id: a.classroomId,
    day_of_week: new Date(a.date + 'T12:00:00').getDay(), start_time: st, end_time: endTime,
    effective_from: a.date, effective_to: a.date,
  })
  return error ? error.message : null
}

/** Move ONE class to another date/time (reschedule) — used by Central's
 *  approval and the Batch Manager. The new slot is validated (batch, faculty,
 *  room, tests); the class gets a one-day timetable slot there, and the old
 *  date keeps a "rescheduled" marker so its weekly slot doesn't show as an
 *  empty class. Only this lecture moves; nothing else shifts. */
export async function moveClass(
  supabase: SupabaseClient,
  rowId: string,
  newDate: string,
  newTime: string,
  override?: { topic_name?: string | null; chapter?: string | null }
): Promise<{ ok: boolean; error?: string }> {
  const { data: lec } = await supabase
    .from('batch_planners')
    .select('id, batch_id, link_id, subject_id, faculty_id, classroom_id, planned_date, start_time, duration_minutes, status, is_buffer, stage')
    .eq('id', rowId)
    .single<{ id: string; batch_id: string; link_id: string | null; subject_id: string | null; faculty_id: string | null; classroom_id: string | null; planned_date: string; start_time: string | null; duration_minutes: number; status: string; is_buffer: boolean; stage: string }>()
  if (!lec) return { ok: false, error: 'Lecture not found.' }
  if (lec.status === 'conducted') return { ok: false, error: 'This class is already conducted — it can’t be rescheduled.' }
  if (lec.status === 'cancelled') return { ok: false, error: 'This class is cancelled.' }
  const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
  if (newDate < todayIST) return { ok: false, error: 'The new date has already passed — pick today or a later date.' }
  if (lec.planned_date < todayIST) return { ok: false, error: 'This class date has already passed — a past class can’t be rescheduled.' }
  const startTime = newTime.slice(0, 5)
  if (newDate === lec.planned_date && startTime === (lec.start_time ?? '').slice(0, 5)) return { ok: false, error: 'Pick a different date or time.' }

  const clash = await validateTestSlot(supabase, {
    batchId: lec.batch_id, facultyId: lec.faculty_id, classroomId: lec.classroom_id,
    date: newDate, startTime, durationMinutes: lec.duration_minutes || 60,
  })
  if (clash) return { ok: false, error: `That slot isn’t free: ${clash}` }

  const slotErr = await addOneDaySlot(supabase, { batchId: lec.batch_id, subjectId: lec.subject_id, facultyId: lec.faculty_id, classroomId: lec.classroom_id, date: newDate, startTime, durationMinutes: lec.duration_minutes || 60 })
  if (slotErr) return { ok: false, error: `Could not add the new slot: ${slotErr}` }

  // Old date: a marker so its weekly slot reads as "no class (rescheduled)".
  const { error: mErr } = await supabase.from('batch_planners').insert({
    batch_id: lec.batch_id, link_id: lec.link_id, subject_id: lec.subject_id, faculty_id: lec.faculty_id, classroom_id: lec.classroom_id,
    planned_date: lec.planned_date, start_time: lec.start_time, duration_minutes: lec.duration_minutes,
    chapter: '', topic_name: `Class rescheduled to ${newDate}`, is_buffer: false, status: 'cancelled', stage: lec.stage || 'Confirmed',
  })
  if (mErr) return { ok: false, error: `Could not mark the old date: ${mErr.message}` }

  const patch: Record<string, unknown> = { planned_date: newDate, start_time: startTime }
  if (override?.chapter?.trim()) patch.chapter = override.chapter.trim()
  if (override?.topic_name?.trim()) patch.topic_name = override.topic_name.trim()
  const { error } = await supabase.from('batch_planners').update(patch).eq('id', lec.id)
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

/** Cancel one lecture (the class on that date doesn't happen). Its topic is
 *  still owed, so it and the subject's following lectures each move forward
 *  one class-date until a buffer date absorbs the shift — every moved lecture
 *  rides its new date's weekly slot, so nothing can overlap, and nothing goes
 *  past the batch end date. A "cancelled" marker stays on the cancelled date
 *  so the audit/calendar know no class ran. If no buffer is left, the lecture
 *  itself is just marked cancelled (its topic needs re-planning). */
export async function cascadeCancel(
  supabase: SupabaseClient,
  rowId: string
): Promise<{ ok: boolean; shifted: number; error?: string; topicUnplaced?: boolean }> {
  const { data: target } = await supabase
    .from('batch_planners')
    .select('id, batch_id, subject_id, link_id, faculty_id, classroom_id, planned_date, start_time, duration_minutes, status, is_buffer, stage')
    .eq('id', rowId)
    .single<TargetRow & { batch_id: string; status: string; is_buffer: boolean; stage: string }>()
  if (!target) return { ok: false, shifted: 0, error: 'Lecture not found.' }
  if (target.status === 'conducted') return { ok: false, shifted: 0, error: 'This class is already conducted — it can’t be cancelled.' }
  if (target.status === 'cancelled') return { ok: true, shifted: 0 }

  const res = target.subject_id && !target.is_buffer
    ? await shiftSubjectForward(supabase, target.batch_id, target.subject_id, target.planned_date)
    : { moved: 0, unmoved: 1 }

  if (res.moved > 0) {
    const { error } = await supabase.from('batch_planners').insert({
      batch_id: target.batch_id, link_id: target.link_id, subject_id: target.subject_id,
      faculty_id: target.faculty_id, classroom_id: target.classroom_id,
      planned_date: target.planned_date, start_time: target.start_time, duration_minutes: target.duration_minutes,
      chapter: '', topic_name: 'Class cancelled', is_buffer: false, status: 'cancelled', stage: target.stage || 'Confirmed',
    })
    if (error) return { ok: false, shifted: res.moved, error: `Lectures shifted, but the cancelled-day marker failed: ${error.message}` }
    return { ok: true, shifted: res.moved }
  }

  const { error } = await supabase.from('batch_planners').update({ status: 'cancelled' }).eq('id', target.id)
  if (error) return { ok: false, shifted: 0, error: error.message }
  return { ok: true, shifted: 0, topicUnplaced: !target.is_buffer }
}

/** Prepone an ENTIRE chapter for a subject: move that chapter's upcoming
 *  lectures to the front of the subject's upcoming class-dates; the other
 *  upcoming chapters slide after it. Only whole chapters move (never a single
 *  topic). Dates are the subject's own existing class-dates, just re-ordered —
 *  each moved lecture re-inherits its new date's weekly time & room. No overlap
 *  (rides the schedule), no invented dates, no rows lost. */
export async function preponeChapter(
  supabase: SupabaseClient,
  batchId: string,
  subjectId: string,
  chapter: string,
  fromDate: string
): Promise<{ ok: boolean; moved: number; error?: string }> {
  const norm = (s: string) => (s ?? '').toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim().replace(/s$/, '')

  const { data: sched } = await supabase
    .from('batch_schedules')
    .select('day_of_week, start_time, end_time, classroom_id')
    .eq('batch_id', batchId).eq('subject_id', subjectId)
  const slotByDay = new Map<number, { start: string; duration: number; classroom: string | null }>()
  for (const s of (sched ?? []) as { day_of_week: number; start_time: string; end_time: string; classroom_id: string | null }[]) {
    if (!slotByDay.has(s.day_of_week)) slotByDay.set(s.day_of_week, { start: s.start_time.slice(0, 5), duration: toMinutes(s.end_time.slice(0, 5)) - toMinutes(s.start_time.slice(0, 5)), classroom: s.classroom_id ?? null })
  }

  const { data: lecs } = await supabase
    .from('batch_planners')
    .select('id, chapter, planned_date')
    .eq('batch_id', batchId).eq('subject_id', subjectId).gte('planned_date', fromDate)
    .order('planned_date', { ascending: true })
  const rows = (lecs ?? []) as { id: string; chapter: string; planned_date: string }[]
  if (rows.length === 0) return { ok: false, moved: 0, error: 'No upcoming lectures for this subject to reorder.' }

  const dates = rows.map((r) => r.planned_date) // ascending = the slots to redistribute
  const chosen = rows.filter((r) => norm(r.chapter) === norm(chapter))
  if (chosen.length === 0) return { ok: false, moved: 0, error: 'That chapter has no upcoming lectures to prepone.' }
  const others = rows.filter((r) => norm(r.chapter) !== norm(chapter))
  const newOrder = [...chosen, ...others] // chapter block first, rest slide after

  for (let i = 0; i < newOrder.length; i++) {
    const nd = dates[i]
    if (newOrder[i].planned_date === nd) continue // already in place
    const slot = slotByDay.get(new Date(nd + 'T12:00:00').getDay())
    const { error } = await supabase.from('batch_planners')
      .update({ planned_date: nd, start_time: slot?.start ?? null, duration_minutes: slot?.duration ?? 60, classroom_id: slot?.classroom ?? null })
      .eq('id', newOrder[i].id)
    if (error) return { ok: false, moved: 0, error: error.message }
  }
  return { ok: true, moved: chosen.length }
}

// ============================================================
// Cancel / reschedule "the class on DATE at TIME" — what a faculty or Batch
// Manager actually asks for. The planner row may have moved since the request
// was raised (another cancel or a test shifted it), so the class is found by
// its batch + subject + date + time, not just by the row id.
// ============================================================

export type ClassRef = { plannerId?: string | null; scheduleId?: string | null; date: string; startTime: string | null }
type ClassRow = {
  id: string; batch_id: string; subject_id: string | null; link_id: string | null; faculty_id: string | null; classroom_id: string | null
  planned_date: string; start_time: string | null; duration_minutes: number; status: string; is_buffer: boolean; stage: string
  chapter: string | null; topic_name: string | null
}
const CLASS_COLS = 'id, batch_id, subject_id, link_id, faculty_id, classroom_id, planned_date, start_time, duration_minutes, status, is_buffer, stage, chapter, topic_name'
const istTodayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())

async function findClass(supabase: SupabaseClient, ref: ClassRef): Promise<{
  error?: string; row: ClassRow | null; cancelled: boolean
  slot: { batch_id: string; subject_id: string | null; faculty_id: string | null; classroom_id: string | null; start_time: string; end_time: string } | null
}> {
  let batchId: string | null = null, subjectId: string | null = null
  let slot = null as null | { batch_id: string; subject_id: string | null; faculty_id: string | null; classroom_id: string | null; start_time: string; end_time: string }
  let own: ClassRow | null = null
  if (ref.plannerId) {
    const { data } = await supabase.from('batch_planners').select(CLASS_COLS).eq('id', ref.plannerId).maybeSingle<ClassRow>()
    if (data) { own = data; batchId = data.batch_id; subjectId = data.subject_id }
  }
  if (ref.scheduleId) {
    const { data } = await supabase.from('batch_schedules').select('batch_id, subject_id, faculty_id, classroom_id, start_time, end_time').eq('id', ref.scheduleId).maybeSingle()
    if (data) { slot = data as typeof slot; batchId = batchId ?? slot!.batch_id; subjectId = subjectId ?? slot!.subject_id }
  }
  if (!batchId) return { error: 'Could not find this class (it may have been deleted).', row: null, cancelled: false, slot }
  let q = supabase.from('batch_planners').select(CLASS_COLS).eq('batch_id', batchId).eq('planned_date', ref.date)
  q = subjectId ? q.eq('subject_id', subjectId) : q.is('subject_id', null)
  const { data: rows } = await q
  const list = (rows ?? []) as ClassRow[]
  const mins = (t: string | null) => (t ? toMinutes(t.slice(0, 5)) : 0)
  const at = mins(ref.startTime)
  if (list.some((r) => r.status === 'cancelled' && ref.startTime && mins(r.start_time) === at)) return { row: null, cancelled: true, slot }
  if (own && own.planned_date === ref.date && own.status !== 'cancelled') return { row: own, cancelled: false, slot }
  const live = list.filter((r) => r.status !== 'cancelled')
    .sort((a, b) => Math.abs(mins(a.start_time) - at) - Math.abs(mins(b.start_time) - at) || Number(a.is_buffer) - Number(b.is_buffer))
  return { row: live[0] ?? null, cancelled: false, slot }
}

/** Cancel the class on ref.date at ref.startTime. Already cancelled → nothing
 *  to do. Today or later → the usual cascade (topic to the next class). A date
 *  that has passed → the class is recorded as not held and its topic goes to
 *  the subject's next free buffer slot (past classes never shift). */
export async function cancelClassAt(supabase: SupabaseClient, ref: ClassRef): Promise<{ ok: boolean; error?: string; message?: string }> {
  const f = await findClass(supabase, ref)
  if (f.error) return { ok: false, error: f.error }
  if (f.cancelled) return { ok: true, message: 'This class was already cancelled — the request is now closed.' }
  const today = istTodayStr()
  if (!f.row) {
    // A timetable class with no planner row: a marker makes it "no class".
    if (!f.slot) return { ok: false, error: 'Could not find this class on that date.' }
    const { error } = await supabase.from('batch_planners').insert({
      batch_id: f.slot.batch_id, subject_id: f.slot.subject_id, faculty_id: f.slot.faculty_id, classroom_id: f.slot.classroom_id,
      planned_date: ref.date, start_time: ref.startTime ?? f.slot.start_time,
      duration_minutes: toMinutes(f.slot.end_time.slice(0, 5)) - toMinutes(f.slot.start_time.slice(0, 5)),
      chapter: '', topic_name: 'Class cancelled', is_buffer: false, status: 'cancelled', stage: 'Confirmed',
    })
    return error ? { ok: false, error: error.message } : { ok: true, message: 'Class cancelled.' }
  }
  const row = f.row
  if (row.status === 'conducted') return { ok: false, error: 'This class is marked conducted — it was held, so it can’t be cancelled.' }
  if (ref.date >= today) {
    const c = await cascadeCancel(supabase, row.id)
    if (!c.ok) return { ok: false, error: c.error }
    return {
      ok: true,
      message: c.topicUnplaced ? 'Class cancelled. No buffer slot is left before the batch end date, so its topic is NOT re-placed — add it again from Edit Planner.'
        : c.shifted > 0 ? `Class cancelled — its topic moved to the next class; ${c.shifted} lecture(s) shifted forward onto the buffer.` : 'Class cancelled.',
    }
  }
  // Past date: record "not held"; re-place the topic on the next free buffer.
  if (row.is_buffer) {
    const { error } = await supabase.from('batch_planners').update({ status: 'cancelled' }).eq('id', row.id)
    return error ? { ok: false, error: error.message } : { ok: true, message: 'Class recorded as not held (it had no topic).' }
  }
  const { data: buf } = await supabase.from('batch_planners').select('id, planned_date')
    .eq('batch_id', row.batch_id).eq('subject_id', row.subject_id as string).eq('is_buffer', true).neq('status', 'cancelled')
    .gte('planned_date', today).order('planned_date').order('start_time').limit(1)
  const next = (buf ?? [])[0] as { id: string; planned_date: string } | undefined
  if (next) {
    const { error: e1 } = await supabase.from('batch_planners')
      .update({ is_buffer: false, chapter: row.chapter, topic_name: row.topic_name, status: 'planned', stage: row.stage || 'Confirmed' }).eq('id', next.id)
    if (e1) return { ok: false, error: e1.message }
  }
  const { error: e2 } = await supabase.from('batch_planners').update({ status: 'cancelled' }).eq('id', row.id)
  if (e2) return { ok: false, error: e2.message }
  return {
    ok: true,
    message: next ? `Class recorded as not held; its topic moved to the next free class on ${next.planned_date}.`
      : 'Class recorded as not held. No free buffer slot is left, so its topic is NOT re-placed — add it again from Edit Planner.',
  }
}

/** Move the class on ref.date at ref.startTime to newDate/newTime. */
export async function moveClassAt(supabase: SupabaseClient, ref: ClassRef, newDate: string, newTime: string,
  override?: { topic_name?: string | null; chapter?: string | null }): Promise<{ ok: boolean; error?: string }> {
  const f = await findClass(supabase, ref)
  if (f.error) return { ok: false, error: f.error }
  if (f.cancelled) return { ok: false, error: 'This class was cancelled — there is nothing to move. Reject this request.' }
  let id = f.row?.id
  if (!id) {
    // A timetable class with no planner row: give it a (buffer) row to move.
    if (!f.slot) return { ok: false, error: 'Could not find this class on that date.' }
    const { data, error } = await supabase.from('batch_planners').insert({
      batch_id: f.slot.batch_id, subject_id: f.slot.subject_id, faculty_id: f.slot.faculty_id, classroom_id: f.slot.classroom_id,
      planned_date: ref.date, start_time: ref.startTime ?? f.slot.start_time,
      duration_minutes: toMinutes(f.slot.end_time.slice(0, 5)) - toMinutes(f.slot.start_time.slice(0, 5)),
      chapter: '', topic_name: '', is_buffer: true, status: 'planned', stage: 'Confirmed',
    }).select('id').single()
    if (error || !data) return { ok: false, error: error?.message ?? 'Could not prepare the class to move.' }
    id = data.id as string
  }
  return moveClass(supabase, id, newDate, newTime, override)
}

/** Keep the class on ref.date/time but have another faculty take it. The
 *  original teacher is remembered (substitute_for), so re-flowing the planner
 *  keeps the substitute on that exact class. */
export async function assignSubstituteAt(supabase: SupabaseClient, ref: ClassRef, facultyId: string): Promise<{ ok: boolean; error?: string }> {
  const f = await findClass(supabase, ref)
  if (f.error) return { ok: false, error: f.error }
  if (f.cancelled) return { ok: false, error: 'This class is already cancelled.' }
  if (f.row) {
    if (f.row.status === 'conducted') return { ok: false, error: 'This class is already conducted.' }
    const original = f.row.faculty_id ?? f.slot?.faculty_id ?? null
    let { error } = await supabase.from('batch_planners').update({ faculty_id: facultyId, substitute_for: original }).eq('id', f.row.id)
    if (error && /substitute_for/.test(error.message)) ({ error } = await supabase.from('batch_planners').update({ faculty_id: facultyId }).eq('id', f.row.id))
    return error ? { ok: false, error: error.message } : { ok: true }
  }
  if (!f.slot) return { ok: false, error: 'Could not find this class on that date.' }
  const row = {
    batch_id: f.slot.batch_id, subject_id: f.slot.subject_id, faculty_id: facultyId, classroom_id: f.slot.classroom_id,
    planned_date: ref.date, start_time: ref.startTime ?? f.slot.start_time,
    duration_minutes: toMinutes(f.slot.end_time.slice(0, 5)) - toMinutes(f.slot.start_time.slice(0, 5)),
    chapter: '', topic_name: '', is_buffer: true, status: 'planned', stage: 'Confirmed',
  }
  let { error } = await supabase.from('batch_planners').insert({ ...row, substitute_for: f.slot.faculty_id })
  if (error && /substitute_for/.test(error.message)) ({ error } = await supabase.from('batch_planners').insert(row))
  return error ? { ok: false, error: error.message } : { ok: true }
}

/** Where a class is: its batch, subject, centre, date, time and teacher. */
export async function classInfoAt(supabase: SupabaseClient, ref: ClassRef): Promise<null | {
  batchId: string; subjectId: string | null; centreId: string | null; date: string; startTime: string; durationMinutes: number; facultyId: string | null; cancelled: boolean
}> {
  const f = await findClass(supabase, ref)
  if (f.error) return null
  const batchId = f.row?.batch_id ?? f.slot?.batch_id
  if (!batchId) return null
  const { data: b } = await supabase.from('batches').select('centre_id').eq('id', batchId).maybeSingle<{ centre_id: string }>()
  const startTime = (f.row?.start_time ?? ref.startTime ?? f.slot?.start_time ?? '').slice(0, 5)
  const dur = f.row?.duration_minutes ?? (f.slot ? toMinutes(f.slot.end_time.slice(0, 5)) - toMinutes(f.slot.start_time.slice(0, 5)) : 60)
  return { batchId, subjectId: f.row?.subject_id ?? f.slot?.subject_id ?? null, centreId: b?.centre_id ?? null, date: ref.date, startTime, durationMinutes: dur, facultyId: f.row?.faculty_id ?? f.slot?.faculty_id ?? null, cancelled: f.cancelled }
}

/** A buffer class audited as teaching topic T: if T is still waiting later in
 *  the planner (same batch + subject), that later lecture is the one that was
 *  taught — it is folded into this class and the rest of the planner re-flows,
 *  so the topic isn't taught twice and no gap is left. */
export async function consumeTaughtTopic(
  supabase: SupabaseClient,
  a: { rowId: string; batchId: string; subjectId: string | null; date: string; topic: string }
): Promise<{ merged: boolean }> {
  const norm = (x: string | null | undefined) => (x ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  const topic = norm(a.topic)
  if (!a.subjectId || !topic || topic === 'buffer class' || topic.startsWith('revision')) return { merged: false }
  const { data } = await supabase.from('batch_planners').select('id, topic_name, planner_lecture_id, link_id')
    .eq('batch_id', a.batchId).eq('subject_id', a.subjectId).eq('is_buffer', false)
    .not('status', 'in', '(conducted,cancelled)').gt('planned_date', a.date).order('planned_date').order('start_time')
  const later = ((data ?? []) as { id: string; topic_name: string | null; planner_lecture_id: string | null; link_id: string | null }[]).find((r) => r.id !== a.rowId && norm(r.topic_name) === topic)
  if (!later) return { merged: false }
  // Keep the template link on the taught row, then drop the duplicate.
  if (later.planner_lecture_id) await supabase.from('batch_planners').update({ planner_lecture_id: later.planner_lecture_id, ...(later.link_id ? { link_id: later.link_id } : {}) }).eq('id', a.rowId)
  const { error } = await supabase.from('batch_planners').delete().eq('id', later.id)
  if (error) return { merged: false }
  await realignBatchPlanner(supabase, a.batchId)
  return { merged: true }
}

// ============================================================
// Planner tools for Central (Edit Planner).
// ============================================================

const normName = (x: string | null | undefined) => (x ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const addDay = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10) }

/** Put a subject's upcoming topics in syllabus order: chapters as ordered in
 *  Concept Tags (topics of one chapter keep their own order; chapters not in
 *  Concept Tags keep their place at the end), then re-flow onto the class
 *  dates. Only lectures from tomorrow on move; nothing is deleted. */
export async function arrangeBySyllabus(supabase: SupabaseClient, batchId: string, subjectId: string): Promise<{ ok: boolean; error?: string; changed: number }> {
  const from = addDay(istToday(), 1)
  const [{ data: lecs, error }, { data: chaps }] = await Promise.all([
    supabase.from('batch_planners').select('id, chapter, planned_date, start_time').eq('batch_id', batchId).eq('subject_id', subjectId)
      .eq('is_buffer', false).not('status', 'in', '(conducted,cancelled)').gte('planned_date', from).order('planned_date').order('start_time').order('id'),
    supabase.from('chapters').select('name, sequence_no').eq('subject_id', subjectId),
  ])
  if (error) return { ok: false, error: error.message, changed: 0 }
  // A substitute's revision class stays on its own class.
  const list = ((lecs ?? []) as { id: string; chapter: string | null; planned_date: string; start_time: string | null }[]).filter((l) => l.chapter !== SUB_REVISION_CHAPTER)
  if (list.length < 2) return { ok: true, changed: 0 }
  const seq = new Map(((chaps ?? []) as { name: string; sequence_no: number | null }[]).map((c) => [normName(c.name), c.sequence_no ?? 9999]))
  const firstSeen = new Map<string, number>()
  list.forEach((l, i) => { const k = normName(l.chapter); if (!firstSeen.has(k)) firstSeen.set(k, i) })
  const sorted = list.map((l, i) => ({ l, i, s: seq.get(normName(l.chapter)) ?? 100000 + (firstSeen.get(normName(l.chapter)) ?? i) }))
    .sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.l)
  // Give the lectures the existing positions in the new order; the flow then
  // re-syncs time / room / teacher to each slot.
  let changed = 0
  for (let i = 0; i < sorted.length; i++) {
    const pos = list[i], l = sorted[i]
    if (l.id === pos.id) continue
    const { error: e } = await supabase.from('batch_planners').update({ planned_date: pos.planned_date, start_time: pos.start_time }).eq('id', l.id)
    if (e) return { ok: false, error: e.message, changed }
    changed++
  }
  const r = await realignBatchPlanner(supabase, batchId)
  return r.ok ? { ok: true, changed } : { ok: false, error: r.error, changed }
}

export type PastNotHeld = { id: string; planned_date: string; start_time: string | null; chapter: string | null; topic_name: string | null; audited: boolean; plannedLater: boolean }

/** A subject's past lectures whose date had no running class — they may never
 *  have been taught (or the timetable of that day was changed later). */
export async function pastNotHeldFor(supabase: SupabaseClient, batchId: string, subjectId: string): Promise<PastNotHeld[]> {
  const today = istToday()
  const [{ data: lecs }, { data: segs }] = await Promise.all([
    supabase.from('batch_planners').select('id, batch_id, subject_id, planned_date, start_time, status, is_buffer, chapter, topic_name, lecture_audits(audit_status)').eq('batch_id', batchId).eq('subject_id', subjectId).order('planned_date').order('start_time'),
    supabase.from('batch_schedules').select(`batch_id, subject_id, day_of_week, start_time, ${WEEKLY_COLS_FOR_FLOW}`).eq('batch_id', batchId).eq('subject_id', subjectId),
  ])
  type L = { id: string; batch_id: string; subject_id: string | null; planned_date: string; start_time: string | null; status: string; is_buffer: boolean; chapter: string | null; topic_name: string | null; lecture_audits: unknown }
  const all = (lecs ?? []) as L[]
  const past = all.filter((l) => l.planned_date < today)
  const held = classIdsFromRows(past, (segs ?? []) as never)
  const later = new Set(all.filter((l) => l.planned_date >= today && !l.is_buffer && l.status !== 'cancelled').map((l) => normName(l.topic_name)))
  return past.filter((l) => !l.is_buffer && l.status !== 'conducted' && l.status !== 'cancelled' && !held.has(l.id)).map((l) => {
    const a = Array.isArray(l.lecture_audits) ? l.lecture_audits[0] : l.lecture_audits
    return { id: l.id, planned_date: l.planned_date, start_time: l.start_time, chapter: l.chapter, topic_name: l.topic_name, audited: !!a, plannedLater: later.has(normName(l.topic_name)) }
  })
}

/** Central's decision on past lectures that had no class: 'taught' marks them
 *  conducted; 'again' puts them back at the front of the upcoming topics (in
 *  their order) and re-flows the planner. */
export async function decidePastLectures(supabase: SupabaseClient, batchId: string, ids: string[], decision: 'taught' | 'again'): Promise<{ ok: boolean; error?: string }> {
  if (!ids.length) return { ok: true }
  if (decision === 'taught') {
    const { error } = await supabase.from('batch_planners').update({ status: 'conducted', stage: 'Confirmed' }).in('id', ids)
    return error ? { ok: false, error: error.message } : { ok: true }
  }
  const { data } = await supabase.from('batch_planners').select('id, planned_date, start_time').in('id', ids).order('planned_date').order('start_time').order('id')
  const tomorrow = addDay(istToday(), 1)
  const rows = (data ?? []) as { id: string }[]
  for (let i = 0; i < rows.length; i++) {
    // Tomorrow, with a tiny early time that keeps their order — the flow then
    // places them first and gives each its real class time.
    const t = `${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`
    const { error } = await supabase.from('batch_planners').update({ planned_date: tomorrow, start_time: t, status: 'planned' }).eq('id', rows[i].id)
    if (error) return { ok: false, error: error.message }
  }
  const r = await realignBatchPlanner(supabase, batchId)
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

/** Substitute who teaches THEIR OWN subject: the class on ref.date/time is
 *  given to `facultyId`, who teaches the next topic of `subjectId` (their
 *  subject in this batch) there. The original class is cancelled (its topics
 *  move to the next class of that subject), the substitute's next lecture moves
 *  into this slot (a one-day timetable slot), and the planner re-flows — so
 *  both subjects stay in order with no gap. */
export async function substituteOwnSubject(supabase: SupabaseClient, ref: ClassRef, facultyId: string, subjectId: string, revisionTopic?: string): Promise<{ ok: boolean; error?: string; topic?: string; revision?: boolean }> {
  const f = await findClass(supabase, ref)
  if (f.error) return { ok: false, error: f.error }
  if (f.cancelled) return { ok: false, error: 'This class is already cancelled.' }
  const batchId = f.row?.batch_id ?? f.slot?.batch_id
  if (!batchId) return { ok: false, error: 'Could not find this class.' }
  if (f.row?.status === 'conducted') return { ok: false, error: 'This class is already conducted.' }
  const startTime = (ref.startTime ?? f.row?.start_time ?? f.slot?.start_time ?? '').slice(0, 5)
  const duration = f.row?.duration_minutes ?? (f.slot ? toMinutes(f.slot.end_time.slice(0, 5)) - toMinutes(f.slot.start_time.slice(0, 5)) : 60)
  const classroomId = f.row?.classroom_id ?? f.slot?.classroom_id ?? null

  // The substitute's next topic in their subject.
  const { data: nextRows } = await supabase.from('batch_planners').select('id, topic_name, chapter, planned_date')
    .eq('batch_id', batchId).eq('subject_id', subjectId).eq('is_buffer', false)
    .not('status', 'in', '(conducted,cancelled)').gte('planned_date', ref.date).order('planned_date').order('start_time').order('id').limit(1)
  const next = (nextRows ?? [])[0] as { id: string; topic_name: string | null; chapter: string | null } | undefined

  // 1. The original class doesn't happen (its topics flow to the next class).
  const c = await cancelClassAt(supabase, ref)
  if (!c.ok) return { ok: false, error: c.error }
  // 2. A one-day class of the substitute's subject in this slot.
  const slotErr = await addOneDaySlot(supabase, { batchId, subjectId, facultyId, classroomId, date: ref.date, startTime, durationMinutes: duration })
  if (slotErr) return { ok: false, error: `Class cancelled, but the substitute slot failed: ${slotErr}` }
  if (!next) {
    // 3'. Their syllabus is done → a revision class, recorded in the planner as
    //     their lecture in this batch (it stays on this class; nothing else moves).
    const topic = (revisionTopic ?? '').trim() || 'Revision / doubt class'
    const { data: link } = await supabase.from('batch_planner_links').select('id').eq('batch_id', batchId).limit(1).maybeSingle<{ id: string }>()
    const row = {
      batch_id: batchId, link_id: link?.id ?? null, subject_id: subjectId, faculty_id: facultyId, classroom_id: classroomId,
      planned_date: ref.date, start_time: startTime, duration_minutes: duration,
      chapter: SUB_REVISION_CHAPTER, topic_name: topic, is_buffer: false, status: 'planned', stage: 'Confirmed',
    }
    let { error } = await supabase.from('batch_planners').insert({ ...row, substitute_for: f.row?.faculty_id ?? f.slot?.faculty_id ?? null })
    if (error && /substitute_for/.test(error.message)) ({ error } = await supabase.from('batch_planners').insert(row))
    if (error) return { ok: false, error: `Class cancelled, but the revision class could not be added: ${error.message}` }
    await realignBatchPlanner(supabase, batchId)
    return { ok: true, topic, revision: true }
  }
  // 3. Their next topic moves in.
  const { error } = await supabase.from('batch_planners').update({
    planned_date: ref.date, start_time: startTime, duration_minutes: duration, classroom_id: classroomId, faculty_id: facultyId,
    shifted_for_test_id: null, shifted_from_date: null,
  }).eq('id', next.id)
  if (error) return { ok: false, error: error.message }
  // 4. Both subjects re-flow (from tomorrow on).
  await realignBatchPlanner(supabase, batchId)
  return { ok: true, topic: [next.chapter, next.topic_name].filter(Boolean).join(' · ') }
}
