import type { SupabaseClient } from '@supabase/supabase-js'
import { toMinutes, addDaysToDate, weeklySlotActiveOn, WEEKLY_SLOT_COLS } from '@/lib/utils'
import { classLectureIds, cancelledSlotKeys, slotCancelled } from '@/lib/audit-match'
import { notify } from '@/lib/notifications'
import { fetchAll, fetchAllIn } from '@/lib/supabase/fetch-all'

// ============================================================
// Test scheduler engine: chapter completion (topics taught by a date),
// eligible-chapter picker for part tests, and full overlap validation
// (faculty, room, and the batch's own class planner + other tests).
// ============================================================

export const TEST_STAGES = ['Draft', 'Faculty Assigned', 'Confirmed', 'Rework', 'Cancelled'] as const

export type EligibleChapter = {
  chapter_id: string
  name: string
  pct: number
  topics_total: number
  topics_covered: number
  eligible: boolean
}

const overlaps = (aS: number, aE: number, bS: number, bE: number) => aS < bE && aE > bS
const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().trim()

// Real-world occupancy rules shared by every clash check below:
//  • A weekly slot only occupies a date inside its own segment AND its batch's
//    dates (a finished / not-yet-started / merged batch holds no room).
//  • Buffer rows and cancelled lectures hold nothing; cancelled tests neither.
//  • Two DIFFERENT rooms at the same time are fine. A clash is only the same
//    room, the same faculty, or the same batch booked twice at once.

type WeeklyRow = { batch_id?: string; subject_id?: string | null; start_time: string; end_time: string; effective_from: string | null; effective_to: string | null; batches: unknown }

/** Live planner lectures only (buffers & cancelled hold no slot) — wraps a select. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const liveLectures = <Q extends { eq: any }>(q: Q): Q => q.eq('is_buffer', false).neq('status', 'cancelled')

/** Keep only lectures that are real classes on `date` — a lecture sitting on a
 *  day its batch's timetable doesn't run holds no slot (lib/audit-match). */
async function classesOnly<T extends { id: string; batch_id: string }>(supabase: SupabaseClient, rows: T[] | null | undefined, date: string): Promise<T[]> {
  const list = rows ?? []
  if (!list.length) return list
  const ids = await classLectureIds(supabase, Array.from(new Set(list.map((r) => r.batch_id))), date, date)
  return list.filter((r) => ids.has(r.id))
}

/** Non-cancelled tests that occupy a batch on a date — its own tests plus the
 *  multi-batch tests it is mapped into as a secondary batch. */
async function batchTestsOn(
  supabase: SupabaseClient,
  batchId: string,
  date: string,
  ignoreTestId?: string
): Promise<{ id: string; name: string; start_time: string; duration_minutes: number; classroom_id: string | null }[]> {
  const { data: maps } = await supabase.from('test_batch_mappings').select('test_id').eq('batch_id', batchId)
  const mapped = (maps ?? []).map((r) => r.test_id as string)
  let q = supabase.from('test_schedules').select('id, name, start_time, duration_minutes, classroom_id').eq('test_date', date).neq('stage', 'Cancelled')
  q = mapped.length ? q.or(`batch_id.eq.${batchId},id.in.(${mapped.join(',')})`) : q.eq('batch_id', batchId)
  if (ignoreTestId) q = q.neq('id', ignoreTestId)
  const { data } = await q
  return ((data ?? []) as { id: string; name: string; start_time: string; duration_minutes: number; classroom_id: string | null }[]).filter((r) => !!r.start_time)
}

// --- Chapter completion ---------------------------------------------------

/** For a batch + subject, how far each chapter is covered by `byDate`, measured
 *  as (master topics of the chapter taught in the planner) / (total topics).
 *  Chapters with ≥ threshold% are eligible for a part test. */
export async function getEligibleChapters(
  supabase: SupabaseClient,
  args: { batchId: string; subjectId: string; byDate: string; threshold?: number }
): Promise<EligibleChapter[]> {
  const threshold = args.threshold ?? 60

  const { data: chaps } = await supabase
    .from('chapters')
    .select('id, name, sequence_no')
    .eq('subject_id', args.subjectId)
    .order('sequence_no')
  const chapters = (chaps ?? []) as { id: string; name: string }[]
  if (chapters.length === 0) return []

  const { data: tops } = await supabase
    .from('topics')
    .select('chapter_id, name')
    .in('chapter_id', chapters.map((c) => c.id))
  const topicsByChapter = new Map<string, string[]>()
  for (const t of (tops ?? []) as { chapter_id: string; name: string }[]) {
    if (!topicsByChapter.has(t.chapter_id)) topicsByChapter.set(t.chapter_id, [])
    topicsByChapter.get(t.chapter_id)!.push(t.name)
  }

  // ALL live planner lectures for the batch (we need totals as well as what's
  // taught). Paged — a batch easily has more than 1000 rows.
  type Lec = { id: string; chapter: string | null; topic_name: string | null; subject_id: string | null; planned_date: string; is_buffer: boolean; status: string }
  const { data: lecs } = await fetchAll<Lec>((from, to) => supabase
    .from('batch_planners')
    .select('id, chapter, topic_name, subject_id, planned_date, is_buffer, status')
    .eq('batch_id', args.batchId)
    .order('id').range(from, to))
  const lectures = lecs
    .filter((l) => !l.is_buffer && l.status !== 'cancelled')
    .filter((l) => !l.subject_id || l.subject_id === args.subjectId) // this subject (or untagged)
  // Taught by the test date = marked conducted, or a real class on its date
  // (a lecture on a day the timetable doesn't run was never taught).
  const dates = lectures.map((l) => l.planned_date).filter(Boolean).sort()
  const classIds = dates.length ? await classLectureIds(supabase, [args.batchId], dates[0], args.byDate) : new Set<string>()
  const taughtBy = (l: Lec) => !!l.planned_date && l.planned_date <= args.byDate && (l.status === 'conducted' || classIds.has(l.id))

  // Key taught topics by chapter name + topic name to avoid cross-chapter inflation.
  // e.g. "Introduction" in Chapter A should NOT count as taught for Chapter B.
  const taughtByChapter = new Map<string, Set<string>>()
  // Also keep a flat set for chapters with no master topics (lecture-count fallback).
  for (const l of lectures) {
    if (taughtBy(l) && l.topic_name) {
      const chapKey = norm(l.chapter)
      if (!taughtByChapter.has(chapKey)) taughtByChapter.set(chapKey, new Set())
      taughtByChapter.get(chapKey)!.add(norm(l.topic_name))
    }
  }

  return chapters.map((ch) => {
    const tps = topicsByChapter.get(ch.id) ?? []
    const chKey = norm(ch.name)
    const taughtForChap = taughtByChapter.get(chKey) ?? new Set<string>()
    let pct = 0
    let covered = 0
    if (tps.length > 0) {
      // Topic-level: only count topics taught under this specific chapter.
      covered = tps.filter((t) => taughtForChap.has(norm(t))).length
      pct = Math.min(100, Math.round((covered / tps.length) * 100))
    } else {
      // No topics in the master — measure from the batch's own planner:
      // lectures of this chapter taught by the test date / total planned for it.
      const chapLecs = lectures.filter((l) => norm(l.chapter) === chKey)
      const taught = chapLecs.filter(taughtBy).length
      pct = chapLecs.length > 0 ? Math.min(100, Math.round((taught / chapLecs.length) * 100)) : 0
      covered = taught
    }
    return { chapter_id: ch.id, name: ch.name, pct, topics_total: tps.length, topics_covered: covered, eligible: pct >= threshold }
  })
}

// --- Aggregate test completion (the ≥60% syllabus gate) -------------------

export type TestCompletion = {
  pct: number
  topics_total: number
  topics_covered: number
  chapters: number
  warn: boolean
  threshold: number
  hasData: boolean
}

function aggregateCompletion(rows: EligibleChapter[], threshold: number): TestCompletion {
  if (rows.length === 0) return { pct: 0, topics_total: 0, topics_covered: 0, chapters: 0, warn: false, threshold, hasData: false }
  const topics_total = rows.reduce((a, c) => a + c.topics_total, 0)
  const topics_covered = rows.reduce((a, c) => a + c.topics_covered, 0)
  // Prefer a true topic-level ratio; fall back to averaging per-chapter % when
  // the master has no topics for these chapters (lecture-count basis).
  const pct = Math.min(100, topics_total > 0
    ? Math.round((topics_covered / topics_total) * 100)
    : Math.round(rows.reduce((a, c) => a + c.pct, 0) / rows.length))
  return { pct, topics_total, topics_covered, chapters: rows.length, warn: pct < threshold, threshold, hasData: true }
}

/** How much of a test's syllabus is taught by its date.
 *  Part → only the selected chapters of the subject.
 *  Full → every chapter of every subject in the batch's program.
 *  Aggregated topics-taught / total; `warn` is true when below `threshold` (60). */
export async function getTestCompletion(
  supabase: SupabaseClient,
  args: {
    batchId: string
    byDate: string
    partType: string
    subjectId?: string | null
    chapterIds?: string[]
    programId?: string | null
    threshold?: number
  }
): Promise<TestCompletion> {
  const threshold = args.threshold ?? 60

  if (args.partType === 'Part') {
    if (!args.chapterIds || args.chapterIds.length === 0) {
      return { pct: 0, topics_total: 0, topics_covered: 0, chapters: 0, warn: false, threshold, hasData: false }
    }

    // Single-subject: use subjectId directly
    if (args.subjectId) {
      const all = await getEligibleChapters(supabase, { batchId: args.batchId, subjectId: args.subjectId, byDate: args.byDate, threshold })
      const ids = new Set(args.chapterIds)
      return aggregateCompletion(all.filter((c) => ids.has(c.chapter_id)), threshold)
    }

    // Multi-subject (subjectId is null): resolve subject IDs from chapter IDs
    const { data: chapRows } = await supabase
      .from('chapters')
      .select('id, subject_id')
      .in('id', args.chapterIds)
    const subjectIds = [...new Set((chapRows ?? []).map((c: { subject_id: string }) => c.subject_id).filter(Boolean))]
    if (subjectIds.length === 0) {
      return { pct: 0, topics_total: 0, topics_covered: 0, chapters: 0, warn: false, threshold, hasData: false }
    }
    const allRows: EligibleChapter[] = []
    const ids = new Set(args.chapterIds)
    for (const sid of subjectIds) {
      const rows = await getEligibleChapters(supabase, { batchId: args.batchId, subjectId: sid, byDate: args.byDate, threshold })
      allRows.push(...rows.filter((c) => ids.has(c.chapter_id)))
    }
    return aggregateCompletion(allRows, threshold)
  }

  // Full syllabus — resolve the batch's subjects (program first, planner fallback).
  let subjectIds: string[] = []
  let programId = args.programId ?? null
  if (!programId) {
    const { data: b } = await supabase.from('batches').select('program_id').eq('id', args.batchId).single<{ program_id: string | null }>()
    programId = b?.program_id ?? null
  }
  if (programId) {
    const { data } = await supabase.from('subjects').select('id').eq('program_id', programId)
    subjectIds = ((data ?? []) as { id: string }[]).map((s) => s.id)
  }
  if (subjectIds.length === 0) {
    const { data } = await supabase.from('batch_planners').select('subject_id').eq('batch_id', args.batchId).not('subject_id', 'is', null)
    subjectIds = [...new Set(((data ?? []) as { subject_id: string }[]).map((r) => r.subject_id))]
  }
  const rows: EligibleChapter[] = []
  for (const sid of subjectIds) {
    rows.push(...await getEligibleChapters(supabase, { batchId: args.batchId, subjectId: sid, byDate: args.byDate, threshold }))
  }
  return aggregateCompletion(rows, threshold)
}

// --- Free-slot finder (for the overlap popup) -----------------------------

export type FreeWindow = { start: string; end: string; minutes: number }

const hhmm = (mins: number) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`

/** The batch's open time windows on a date that can fit `durationMinutes`,
 *  within an 08:00–20:00 working day. Considers the weekly schedule, the
 *  planner lectures and every other test that day. */
export async function getBatchFreeWindows(
  supabase: SupabaseClient,
  args: { batchId: string; date: string; durationMinutes: number; ignoreTestId?: string; dayStart?: number; dayEnd?: number }
): Promise<FreeWindow[]> {
  const dayStart = args.dayStart ?? 8 * 60
  const dayEnd = args.dayEnd ?? 20 * 60
  const dow = new Date(args.date + 'T12:00:00').getDay()
  const busy: [number, number][] = []

  const [{ data: wk }, cx] = await Promise.all([
    supabase.from('batch_schedules').select(`batch_id, subject_id, start_time, end_time, ${WEEKLY_SLOT_COLS}`).eq('batch_id', args.batchId).eq('day_of_week', dow),
    cancelledSlotKeys(supabase, args.date),
  ])
  for (const r of (wk ?? []) as WeeklyRow[]) {
    if (weeklySlotActiveOn(r, args.date) && !slotCancelled(cx, r)) busy.push([toMinutes(r.start_time.slice(0, 5)), toMinutes(r.end_time.slice(0, 5))])
  }

  const { data: plRaw } = await liveLectures(supabase.from('batch_planners').select('id, batch_id, start_time, duration_minutes').eq('batch_id', args.batchId).eq('planned_date', args.date).not('start_time', 'is', null))
  const pl = await classesOnly(supabase, plRaw as { id: string; batch_id: string; start_time: string; duration_minutes: number }[] | null, args.date)
  for (const r of pl) { const s = toMinutes(r.start_time.slice(0, 5)); busy.push([s, s + (r.duration_minutes || 60)]) }

  for (const r of await batchTestsOn(supabase, args.batchId, args.date, args.ignoreTestId)) { const s = toMinutes(r.start_time.slice(0, 5)); busy.push([s, s + (r.duration_minutes || 60)]) }

  busy.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const [s, e] of busy) {
    if (merged.length && s <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e)
    else merged.push([s, e])
  }

  const free: FreeWindow[] = []
  let cur = dayStart
  for (const [s, e] of merged) {
    const gapEnd = Math.min(s, dayEnd)
    if (gapEnd - cur >= args.durationMinutes) free.push({ start: hhmm(cur), end: hhmm(gapEnd), minutes: gapEnd - cur })
    cur = Math.max(cur, e)
    if (cur >= dayEnd) break
  }
  if (dayEnd - cur >= args.durationMinutes) free.push({ start: hhmm(cur), end: hhmm(dayEnd), minutes: dayEnd - cur })
  return free
}

// --- Slot validation ------------------------------------------------------

export type TestSlot = {
  batchId: string
  facultyId: string | null
  classroomId: string | null
  date: string
  startTime: string        // HH:MM
  durationMinutes: number
  ignoreTestId?: string
  /** Test name. Another test with the SAME name at the SAME start time is the
   *  same sitting (a multi-batch test split per batch), so sharing its room /
   *  invigilator is not a clash. */
  name?: string
}

/** Returns a human error if the test slot clashes with anything, else null.
 *  Checks the faculty, the room, and the batch's own classes + other tests.
 *  With `testPriority`, the test is meant to TAKE the batch's class period, so
 *  same-time classes/planner lectures are ignored (they get shifted forward
 *  separately) — only another TEST can still block it. */
export async function validateTestSlot(supabase: SupabaseClient, slot: TestSlot, opts?: { testPriority?: boolean }): Promise<string | null> {
  const s = toMinutes(slot.startTime.slice(0, 5))
  const e = s + slot.durationMinutes
  const dow = new Date(slot.date + 'T12:00:00').getDay()

  let cxP: Promise<Set<string>> | null = null
  const weeklyClash = async (col: string, val: string, label: string) => {
    const { data } = await supabase.from('batch_schedules').select(`batch_id, subject_id, start_time, end_time, ${WEEKLY_SLOT_COLS}`).eq(col, val).eq('day_of_week', dow)
    const cx = await (cxP ??= cancelledSlotKeys(supabase, slot.date))
    for (const r of (data ?? []) as WeeklyRow[]) {
      if (!weeklySlotActiveOn(r, slot.date) || slotCancelled(cx, r)) continue
      if (overlaps(s, e, toMinutes(r.start_time.slice(0, 5)), toMinutes(r.end_time.slice(0, 5))))
        return `${label} — recurring slot ${r.start_time.slice(0, 5)}–${r.end_time.slice(0, 5)}`
    }
    return null
  }
  const plannerClash = async (col: string, val: string, label: string) => {
    const { data: raw } = await liveLectures(supabase.from('batch_planners').select('id, batch_id, start_time, duration_minutes, topic_name').eq(col, val).eq('planned_date', slot.date).not('start_time', 'is', null))
    const data = await classesOnly(supabase, raw as { id: string; batch_id: string; start_time: string; duration_minutes: number; topic_name: string }[] | null, slot.date)
    for (const r of data) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      if (overlaps(s, e, rs, rs + r.duration_minutes)) {
        const clashEnd = hhmm(rs + r.duration_minutes)
        return `${label} — "${r.topic_name}" at ${r.start_time.slice(0, 5)}–${clashEnd}`
      }
    }
    return null
  }
  const testClash = async (col: string, val: string, label: string) => {
    let rows: { id: string; name: string; start_time: string; duration_minutes: number; classroom_id?: string | null }[]
    if (col === 'batch_id') {
      rows = await batchTestsOn(supabase, val, slot.date, slot.ignoreTestId)
    } else {
      let q = supabase.from('test_schedules').select('id, name, start_time, duration_minutes').eq(col, val).eq('test_date', slot.date).neq('stage', 'Cancelled')
      if (slot.ignoreTestId) q = q.neq('id', slot.ignoreTestId)
      const { data } = await q
      rows = (data ?? []) as typeof rows
    }
    for (const r of rows) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      const sameSitting = col !== 'batch_id' && !!slot.name && r.name.trim().toLowerCase() === slot.name.trim().toLowerCase() && r.start_time.slice(0, 5) === slot.startTime.slice(0, 5)
      // A batch split across two halls can sit two papers at once (e.g. BST in
      // one hall, Economics in another). Same hall — or a hall not known — clashes.
      const otherHall = col === 'batch_id' && !!slot.classroomId && !!r.classroom_id && r.classroom_id !== slot.classroomId
      if (!sameSitting && !otherHall && overlaps(s, e, rs, rs + r.duration_minutes)) {
        const clashTime = r.start_time.slice(0, 5)
        const clashEnd = hhmm(rs + r.duration_minutes)
        const hallNote = col === 'batch_id' ? (r.classroom_id && r.classroom_id === slot.classroomId ? ' in the same hall — pick another hall to run both papers at once' : !slot.classroomId ? ' — pick a hall (a different hall lets both papers run at once)' : '') : ''
        return `${label} — "${r.name}" is at ${clashTime}–${clashEnd} (${r.duration_minutes}m)${hallNote}`
      }
    }
    return null
  }

  // Test-priority: the test replaces the class period, so only ANOTHER TEST
  // (in this batch, for the invigilator, or in the room) can still block it.
  if (opts?.testPriority) {
    const bt = await testClash('batch_id', slot.batchId, 'This batch already has another test at that time.')
    if (bt) return bt
    if (slot.facultyId) { const ft = await testClash('faculty_id', slot.facultyId, 'The invigilator is assigned to another test at that time.'); if (ft) return ft }
    if (slot.classroomId) { const rt = await testClash('classroom_id', slot.classroomId, 'The room is booked for another test at that time.'); if (rt) return rt }
    return null
  }

  // The batch must be free — no class and no other test at this time.
  const batch =
    (await weeklyClash('batch_id', slot.batchId, 'This batch has a scheduled class at that time.')) ||
    (await plannerClash('batch_id', slot.batchId, 'This batch has a planned lecture at that time.')) ||
    (await testClash('batch_id', slot.batchId, 'This batch already has another test at that time.'))
  if (batch) return batch

  if (slot.facultyId) {
    const fac =
      (await weeklyClash('faculty_id', slot.facultyId, 'The faculty has a recurring class at that time.')) ||
      (await plannerClash('faculty_id', slot.facultyId, 'The faculty has a planned lecture at that time.')) ||
      (await testClash('faculty_id', slot.facultyId, 'The faculty is assigned to another test at that time.'))
    if (fac) return fac
  }

  if (slot.classroomId) {
    const room =
      (await weeklyClash('classroom_id', slot.classroomId, 'The room is occupied by a class at that time.')) ||
      (await plannerClash('classroom_id', slot.classroomId, 'The room has a planned lecture at that time.')) ||
      (await testClash('classroom_id', slot.classroomId, 'The room is booked for another test at that time.'))
    if (room) return room
  }

  return null
}

// --- Test priority: shift the clashing planner forward -------------------

/** Shift ONE subject's upcoming planner lectures (on/after `fromDate`) forward
 *  by one class-date each, freeing the slot; each moved lecture re-inherits
 *  its new day's time & room (the schedule segment active on that date). The
 *  last one lands on a buffer date. Never past the batch's end date, never on
 *  a test. All-or-nothing: if there aren't enough class-dates left, nothing
 *  moves (moving only some would stack two lectures on one date). */
export async function shiftSubjectForward(supabase: SupabaseClient, batchId: string, subjectId: string, fromDate: string, testId?: string): Promise<{ moved: number; unmoved: number }> {
  const { data: sched } = await supabase
    .from('batch_schedules')
    .select(`day_of_week, start_time, end_time, classroom_id, ${WEEKLY_SLOT_COLS}`)
    .eq('batch_id', batchId).eq('subject_id', subjectId)
  const segs = ((sched ?? []) as (WeeklyRow & { day_of_week: number; classroom_id: string | null })[]).map((s) => ({
    row: s, dow: s.day_of_week, start: s.start_time.slice(0, 5),
    duration: toMinutes(s.end_time.slice(0, 5)) - toMinutes(s.start_time.slice(0, 5)), classroom: s.classroom_id ?? null,
  }))
  if (segs.length === 0) return { moved: 0, unmoved: 0 }
  const slotFor = (date: string) => {
    const dow = new Date(date + 'T12:00:00').getDay()
    return segs.find((g) => g.dow === dow && weeklySlotActiveOn(g.row, date)) ?? null
  }

  const { data: b } = await supabase.from('batches').select('end_date').eq('id', batchId).single<{ end_date: string }>()
  const endDate = b?.end_date ?? fromDate
  // Class-dates are capped at the batch's OWN end date — a shift must reuse an
  // existing buffer date, never push the batch past its planned finish.
  const classDates: string[] = []
  { const d = new Date(fromDate + 'T12:00:00'); const e = new Date(endDate + 'T12:00:00'); while (d <= e) { const ds = d.toISOString().split('T')[0]; if (slotFor(ds)) classDates.push(ds); d.setDate(d.getDate() + 1) } }

  // The batch's tests (own + multi-batch), cancelled ones excluded.
  const { data: maps } = await supabase.from('test_batch_mappings').select('test_id').eq('batch_id', batchId)
  const mapped = (maps ?? []).map((r) => r.test_id as string)
  let tq = supabase.from('test_schedules').select('test_date, start_time, duration_minutes').gte('test_date', fromDate).neq('stage', 'Cancelled')
  tq = mapped.length ? tq.or(`batch_id.eq.${batchId},id.in.(${mapped.join(',')})`) : tq.eq('batch_id', batchId)
  const { data: testsData } = await tq
  const testsByDate = new Map<string, [number, number][]>()
  for (const t of (testsData ?? []) as { test_date: string; start_time: string; duration_minutes: number }[]) {
    if (!t.start_time) continue
    const ts = toMinutes(t.start_time.slice(0, 5))
    const arr = testsByDate.get(t.test_date) ?? []
    arr.push([ts, ts + t.duration_minutes]); testsByDate.set(t.test_date, arr)
  }
  const slotFreeOfTest = (date: string) => {
    const slot = slotFor(date)
    if (!slot) return false
    const s = toMinutes(slot.start), e = s + slot.duration
    return !(testsByDate.get(date) ?? []).some(([ts, te]) => s < te && e > ts)
  }

  // Only REAL upcoming lectures move — buffers are the free capacity a shifted
  // lecture lands on; conducted history and cancelled markers stay put.
  const { data: lecs } = await supabase
    .from('batch_planners')
    .select('id, planned_date')
    .eq('batch_id', batchId).eq('subject_id', subjectId).eq('is_buffer', false)
    .not('status', 'in', '(conducted,cancelled)')
    .gte('planned_date', fromDate)
    .order('planned_date', { ascending: true })
  const lectures = (lecs ?? []) as { id: string; planned_date: string }[]

  // Plan every move first.
  const plan: { id: string; from: string; to: string }[] = []
  let prevIdx = -1
  for (const l of lectures) {
    // Past the displaced lecture(s), stop as soon as one no longer collides —
    // the gap (a buffer date) before it has absorbed the shift.
    if (plan.length && l.planned_date !== fromDate && l.planned_date > plan[plan.length - 1].to) break
    let j = prevIdx + 1
    while (j < classDates.length && (classDates[j] <= l.planned_date || !slotFreeOfTest(classDates[j]))) j++
    if (j >= classDates.length) return { moved: 0, unmoved: lectures.length }
    plan.push({ id: l.id, from: l.planned_date, to: classDates[j] })
    prevIdx = j
  }

  for (const m of plan) {
    const slot = slotFor(m.to)
    const patch: Record<string, unknown> = { planned_date: m.to, start_time: slot?.start ?? null, duration_minutes: slot?.duration ?? 60, classroom_id: slot?.classroom ?? null }
    if (testId) { patch.shifted_for_test_id = testId; patch.shifted_from_date = m.from }
    await supabase.from('batch_planners').update(patch).eq('id', m.id)
  }
  return { moved: plan.length, unmoved: 0 }
}

/** Sweep a whole batch so NO class/lecture sits on any of its tests — every
 *  test takes priority and pushes clashing lectures forward (test-aware, so a
 *  pushed lecture never lands on another test). Call this after (re)materialising
 *  a planner onto a batch that may already have tests. Returns lectures moved. */
export async function resolveTestConflicts(supabase: SupabaseClient, batchId: string): Promise<number> {
  // Own + multi-batch tests of this batch; a cancelled test holds nothing.
  const { data: maps } = await supabase.from('test_batch_mappings').select('test_id').eq('batch_id', batchId)
  const mapped = (maps ?? []).map((r) => r.test_id as string)
  let tq = supabase.from('test_schedules').select('test_date, start_time, duration_minutes').neq('stage', 'Cancelled')
  tq = mapped.length ? tq.or(`batch_id.eq.${batchId},id.in.(${mapped.join(',')})`) : tq.eq('batch_id', batchId)
  const { data: tests } = await tq
  let moved = 0
  for (const t of (tests ?? []) as { test_date: string; start_time: string; duration_minutes: number }[]) {
    const res = await shiftPlannerForTest(supabase, batchId, t.test_date, t.start_time, t.duration_minutes)
    moved += res.moved
  }
  return moved
}

/** Give a test priority over the batch's class: shift every planner lecture
 *  that clashes with the test's time on that date (and its subject's later
 *  lectures) forward. Returns how many lectures moved. */
export async function shiftPlannerForTest(supabase: SupabaseClient, batchId: string, date: string, startTime: string, durationMinutes: number, testId?: string): Promise<{ moved: number; unmoved: number }> {
  const s = toMinutes(startTime.slice(0, 5))
  const e = s + durationMinutes
  const { data: clashing } = await supabase
    .from('batch_planners')
    .select('subject_id, start_time, duration_minutes, is_buffer')
    .eq('batch_id', batchId).eq('planned_date', date).not('start_time', 'is', null)
  const subjects = new Set<string>()
  for (const r of (clashing ?? []) as { subject_id: string | null; start_time: string; duration_minutes: number; is_buffer: boolean }[]) {
    if (r.is_buffer) continue // a buffer slot has nothing real to "replace"
    const rs = toMinutes(r.start_time.slice(0, 5))
    if (r.subject_id && rs < e && rs + r.duration_minutes > s) subjects.add(r.subject_id)
  }
  let moved = 0, unmoved = 0
  for (const sid of subjects) {
    const res = await shiftSubjectForward(supabase, batchId, sid, date, testId)
    moved += res.moved; unmoved += res.unmoved
  }
  return { moved, unmoved }
}

// --- Create / update / stages / reschedule --------------------------------

export type TestInput = {
  batch_id: string
  subject_id: string | null
  classroom_id: string | null
  faculty_id: string | null
  name: string
  test_date: string
  start_time: string
  duration_minutes: number
  test_type: string
  part_type: string
  created_by?: string | null
}

export async function createTest(
  supabase: SupabaseClient,
  input: TestInput,
  chapterIds: string[],
  opts?: { testPriority?: boolean }
): Promise<{ ok: boolean; id?: string; error?: string; shifted?: number; unshiftable?: number }> {
  const clash = await validateTestSlot(supabase, {
    batchId: input.batch_id, facultyId: input.faculty_id, classroomId: input.classroom_id,
    date: input.test_date, startTime: input.start_time, durationMinutes: input.duration_minutes, name: input.name,
  }, { testPriority: opts?.testPriority })
  if (clash) return { ok: false, error: clash }

  const { data, error } = await supabase.from('test_schedules').insert(input).select('id').single()
  if (error || !data) return { ok: false, error: error?.message ?? 'Failed to create test.' }

  let shifted = 0, unshiftable = 0
  if (opts?.testPriority) {
    const res = await shiftPlannerForTest(supabase, input.batch_id, input.test_date, input.start_time, input.duration_minutes, data.id)
    shifted = res.moved; unshiftable = res.unmoved
  }

  if (input.part_type === 'Part' && chapterIds.length > 0) {
    const rows = chapterIds.map((cid) => ({ test_id: data.id, chapter_id: cid }))
    const { error: cErr } = await supabase.from('test_chapters').insert(rows)
    if (cErr) { await supabase.from('test_schedules').delete().eq('id', data.id); return { ok: false, error: cErr.message } }
  }
  return { ok: true, id: data.id, shifted, unshiftable }
}

export async function updateTest(
  supabase: SupabaseClient,
  testId: string,
  input: TestInput,
  chapterIds: string[],
  opts?: { testPriority?: boolean }
): Promise<{ ok: boolean; error?: string; shifted?: number; unshiftable?: number }> {
  const clash = await validateTestSlot(supabase, {
    batchId: input.batch_id, facultyId: input.faculty_id, classroomId: input.classroom_id,
    date: input.test_date, startTime: input.start_time, durationMinutes: input.duration_minutes,
    ignoreTestId: testId, name: input.name,
  }, { testPriority: opts?.testPriority })
  if (clash) return { ok: false, error: clash }

  let shifted = 0, unshiftable = 0
  if (opts?.testPriority) {
    const res = await shiftPlannerForTest(supabase, input.batch_id, input.test_date, input.start_time, input.duration_minutes, testId)
    shifted = res.moved; unshiftable = res.unmoved
  }

  const { error } = await supabase.from('test_schedules').update(input).eq('id', testId)
  if (error) return { ok: false, error: error.message }

  await supabase.from('test_chapters').delete().eq('test_id', testId)
  if (input.part_type === 'Part' && chapterIds.length > 0) {
    const { error: cErr } = await supabase.from('test_chapters').insert(chapterIds.map((cid) => ({ test_id: testId, chapter_id: cid })))
    if (cErr) return { ok: false, error: cErr.message }
  }
  return { ok: true, shifted, unshiftable }
}

/** Cancel a test: it stays on record (stage 'Cancelled') with the reason, and
 *  lectures that were shifted to make room for it move back. A test with marks
 *  was held, so it can't be cancelled. */
export async function cancelTest(
  supabase: SupabaseClient,
  testId: string,
  reason: string,
  userId: string | null
): Promise<{ ok: boolean; error?: string; reverted?: number; skipped?: number }> {
  if (!reason.trim()) return { ok: false, error: 'Enter the reason for cancelling.' }
  const { data: marks, error: mErr } = await supabase.from('test_results').select('test_id').eq('test_id', testId).or('absent.eq.true,marks.not.is.null').limit(1)
  if (mErr) return { ok: false, error: mErr.message }
  if (marks?.length) return { ok: false, error: 'This test already has marks entered — a test that was held can’t be cancelled.' }

  const { data: t, error } = await supabase.from('test_schedules')
    .update({ stage: 'Cancelled', cancel_reason: reason.trim(), cancelled_at: new Date().toISOString(), cancelled_by: userId })
    .eq('id', testId).select('name, faculty_id').single<{ name: string; faculty_id: string | null }>()
  if (error) return { ok: false, error: /cancel_reason|cancelled_/.test(error.message) ? 'Run scripts/migration-test-cancel.sql in Supabase first (it adds the cancellation record).' : error.message }

  const revert = await revertTestShift(supabase, testId)
  await notify(supabase, t?.faculty_id, { type: 'test', title: 'Test cancelled', body: `“${t?.name ?? 'Test'}” was cancelled. Reason: ${reason.trim()}`, link: '/faculty/tests' })
  return { ok: true, ...revert }
}

/** Undo a cancellation made by mistake — only if its slot is still free. */
export async function restoreTest(supabase: SupabaseClient, testId: string): Promise<{ ok: boolean; error?: string }> {
  const { data: t } = await supabase.from('test_schedules')
    .select('id, name, batch_id, faculty_id, classroom_id, test_date, start_time, duration_minutes')
    .eq('id', testId).single<{ id: string; name: string; batch_id: string; faculty_id: string | null; classroom_id: string | null; test_date: string; start_time: string; duration_minutes: number }>()
  if (!t) return { ok: false, error: 'Test not found.' }
  const clash = await validateTestSlot(supabase, {
    batchId: t.batch_id, facultyId: t.faculty_id, classroomId: t.classroom_id, date: t.test_date,
    startTime: t.start_time.slice(0, 5), durationMinutes: t.duration_minutes, ignoreTestId: t.id, name: t.name,
  })
  if (clash) return { ok: false, error: `Its slot is no longer free: ${clash}` }
  const { error } = await supabase.from('test_schedules').update({ stage: 'Confirmed', cancel_reason: null, cancelled_at: null, cancelled_by: null }).eq('id', testId)
  return error ? { ok: false, error: error.message } : { ok: true }
}

export async function setTestStage(
  supabase: SupabaseClient,
  testId: string,
  stage: string
): Promise<{ error: string | null }> {
  const patch: Record<string, unknown> = { stage }
  if (stage === 'Faculty Assigned') patch.assigned_at = new Date().toISOString()
  const { error } = await supabase.from('test_schedules').update(patch).eq('id', testId)
  if (!error && stage === 'Faculty Assigned') {
    const { data } = await supabase.from('test_schedules').select('faculty_id, name').eq('id', testId).single<{ faculty_id: string | null; name: string }>()
    await notify(supabase, data?.faculty_id, { type: 'test', title: 'New test assigned', body: `Confirm the test${data?.name ? ` “${data.name}”` : ''}.`, link: '/faculty/tests' })
  }
  return { error: error?.message ?? null }
}

/** Reschedule a test to a new date/time after re-validating the slot. */
export async function rescheduleTest(
  supabase: SupabaseClient,
  testId: string,
  newDate: string,
  newTime: string
): Promise<{ ok: boolean; error?: string }> {
  const { data: t } = await supabase
    .from('test_schedules')
    .select('batch_id, faculty_id, classroom_id, duration_minutes')
    .eq('id', testId)
    .single<{ batch_id: string; faculty_id: string | null; classroom_id: string | null; duration_minutes: number }>()
  if (!t) return { ok: false, error: 'Test not found.' }

  const clash = await validateTestSlot(supabase, {
    batchId: t.batch_id, facultyId: t.faculty_id, classroomId: t.classroom_id,
    date: newDate, startTime: newTime, durationMinutes: t.duration_minutes, ignoreTestId: testId,
  })
  if (clash) return { ok: false, error: clash }

  const { error } = await supabase.from('test_schedules').update({ test_date: newDate, start_time: newTime }).eq('id', testId)
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

// --- Cascade shift tests -------------------------------------------------

export type CascadeShiftPreviewItem = {
  testId: string
  testName: string
  oldDate: string
  newDate: string          // empty string means no slot found within maxDate
  newTime: string
  roomId: string | null
  roomFound: boolean
  error: string | null
}

export type CascadeShiftResult = {
  ok: boolean
  preview: CascadeShiftPreviewItem[]
  unresolved: number       // tests that couldn't find a free slot
  error?: string
}

/** Find the next date ≥ fromDate where the batch has no other test at startTime
 *  and at least one room at the centre is free. Advances one calendar day at a
 *  time. Returns null when no slot is found within maxDaysAhead. */
async function findNextFreeSlot(
  supabase: SupabaseClient,
  args: {
    batchId: string
    centreId: string
    fromDate: string        // start searching from this date (inclusive)
    startTime: string       // HH:MM
    durationMinutes: number
    excludeTestIds: string[] // already-placed tests to ignore
    maxDaysAhead?: number
  }
): Promise<{ date: string; roomId: string } | null> {
  const maxDays = args.maxDaysAhead ?? 90
  const s = toMinutes(args.startTime.slice(0, 5))
  const e = s + args.durationMinutes
  let d = new Date(args.fromDate + 'T12:00:00')

  // Get all active rooms at this centre once
  const { data: roomData } = await supabase
    .from('classrooms')
    .select('id')
    .eq('centre_id', args.centreId)
    .eq('is_active', true)
  const centreRoomIds = (roomData ?? []).map((r: { id: string }) => r.id)
  if (centreRoomIds.length === 0) return null

  for (let i = 0; i < maxDays; i++, d.setDate(d.getDate() + 1)) {
    const dateStr = d.toISOString().split('T')[0]
    const dow = d.getDay()

    // 1. Batch must not already have a test at this time on this date
    //    (excluding the tests we're in the process of placing)
    const batchTests = (await batchTestsOn(supabase, args.batchId, dateStr)).filter((t) => !args.excludeTestIds.includes(t.id))
    const batchClash = batchTests.some((t) => {
      const ts = toMinutes(t.start_time.slice(0, 5))
      return s < ts + t.duration_minutes && e > ts
    })
    if (batchClash) continue

    // 2. Find a free room — check weekly schedules, planner lectures, and tests
    const busyRooms = new Set<string>()

    // Weekly class in the room on this day
    const { data: wk } = await supabase
      .from('batch_schedules')
      .select(`batch_id, subject_id, classroom_id, start_time, end_time, ${WEEKLY_SLOT_COLS}`)
      .in('classroom_id', centreRoomIds)
      .eq('day_of_week', dow)
    const cxDay = await cancelledSlotKeys(supabase, dateStr)
    for (const r of (wk ?? []) as (WeeklyRow & { classroom_id: string })[]) {
      if (weeklySlotActiveOn(r, dateStr) && !slotCancelled(cxDay, r) && overlaps(s, e, toMinutes(r.start_time.slice(0, 5)), toMinutes(r.end_time.slice(0, 5)))) {
        busyRooms.add(r.classroom_id)
      }
    }

    // Planner lecture in the room on this date
    const { data: plRaw } = await liveLectures(supabase
      .from('batch_planners')
      .select('id, batch_id, classroom_id, start_time, duration_minutes')
      .in('classroom_id', centreRoomIds)
      .eq('planned_date', dateStr)
      .not('start_time', 'is', null))
    const pl = await classesOnly(supabase, plRaw as { id: string; batch_id: string; classroom_id: string; start_time: string; duration_minutes: number }[] | null, dateStr)
    for (const r of pl) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      if (overlaps(s, e, rs, rs + r.duration_minutes)) busyRooms.add(r.classroom_id)
    }

    // Another test in the room on this date
    let roomTestQ = supabase
      .from('test_schedules')
      .select('classroom_id, start_time, duration_minutes')
      .in('classroom_id', centreRoomIds)
      .eq('test_date', dateStr)
      .neq('stage', 'Cancelled')
    if (args.excludeTestIds.length > 0) roomTestQ = roomTestQ.not('id', 'in', `(${args.excludeTestIds.join(',')})`)
    const { data: rt } = await roomTestQ
    for (const r of (rt ?? []) as { classroom_id: string; start_time: string; duration_minutes: number }[]) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      if (overlaps(s, e, rs, rs + r.duration_minutes)) busyRooms.add(r.classroom_id)
    }

    const freeRoom = centreRoomIds.find((id: string) => !busyRooms.has(id))
    if (freeRoom) return { date: dateStr, roomId: freeRoom }
  }
  return null
}

/** Preview OR apply a cascade date shift — NO test is cancelled.
 *  The selected test and ALL tests after it (for this batch, by date) each
 *  shift forward to the next test's date slot. The last test gets a new date
 *  provided by the user.
 *
 *  Example — shift from 28 Sept:
 *    28 Sept → 5 Oct   (next test's old date)
 *    5 Oct   → 12 Oct
 *    12 Oct  → 19 Oct
 *    last    → user-provided date
 *
 *  dryRun=true  → preview only, no DB writes
 *  dryRun=false → applies all date updates
 */
export async function cascadeShiftTests(
  supabase: SupabaseClient,
  args: {
    shiftFromTestId: string   // the test whose date should shift (and all after it)
    batchId: string
    centreId: string
    dryRun: boolean
    lastTestNewDate?: string  // user-provided date for the last test in the chain
  }
): Promise<CascadeShiftResult> {
  // 1. Fetch the selected test
  const { data: fromTest } = await supabase
    .from('test_schedules')
    .select('id, test_date, start_time, duration_minutes, name, classroom_id')
    .eq('id', args.shiftFromTestId)
    .single<{ id: string; test_date: string; start_time: string; duration_minutes: number; name: string; classroom_id: string | null }>()
  if (!fromTest) return { ok: false, preview: [], unresolved: 0, error: 'Test not found.' }

  // 2. Fetch this test + all tests on or after its date, sorted ascending
  const { data: allTests } = await supabase
    .from('test_schedules')
    .select('id, name, test_date, start_time, duration_minutes, classroom_id')
    .eq('batch_id', args.batchId)
    .neq('stage', 'Cancelled')
    .gte('test_date', fromTest.test_date)
    .order('test_date', { ascending: true })
    .order('start_time', { ascending: true })

  const tests = (allTests ?? []) as {
    id: string; name: string; test_date: string
    start_time: string; duration_minutes: number; classroom_id: string | null
  }[]

  if (tests.length === 0) return { ok: true, preview: [], unresolved: 0 }

  // 3. Build preview:
  //    tests[i] → tests[i+1]'s old date  (each test takes the next one's slot)
  //    last test → user-provided date
  const preview: CascadeShiftPreviewItem[] = []
  const shiftingIds = tests.map(t => t.id)  // exclude all shifting tests from room clash checks

  for (let i = 0; i < tests.length; i++) {
    const t = tests[i]
    const isLast = i === tests.length - 1

    // New date = next test's current date; last test = user input
    const targetDate = isLast
      ? (args.lastTestNewDate ?? '')
      : tests[i + 1].test_date

    let resolvedRoom: string | null = t.classroom_id
    let roomFound = false

    if (targetDate) {
      // Try to find a free room on the target date
      const slot = await findNextFreeSlot(supabase, {
        batchId: args.batchId,
        centreId: args.centreId,
        fromDate: targetDate,
        startTime: t.start_time.slice(0, 5),
        durationMinutes: t.duration_minutes,
        excludeTestIds: shiftingIds,  // ignore all shifting tests
        maxDaysAhead: 1,
      })
      if (slot) {
        resolvedRoom = slot.roomId
        roomFound = true
      } else {
        roomFound = false
        // Keep existing room — room clash will be shown as warning
      }
    }

    preview.push({
      testId: t.id,
      testName: t.name,
      oldDate: t.test_date,
      newDate: targetDate,
      newTime: t.start_time.slice(0, 5),
      roomId: resolvedRoom,
      roomFound,
      error: (isLast && !args.lastTestNewDate)
        ? 'Enter the new date for this test below'
        : null,
    })
  }

  const unresolved = preview.filter(p => !p.newDate).length

  // 4. Apply if not dry run
  if (!args.dryRun) {
    for (const p of preview) {
      if (!p.newDate) continue
      const patch: Record<string, unknown> = { test_date: p.newDate }
      if (p.roomId) patch.classroom_id = p.roomId
      const { error } = await supabase.from('test_schedules').update(patch).eq('id', p.testId)
      if (error) return { ok: false, preview, unresolved, error: `Failed to shift "${p.testName}": ${error.message}` }
    }
  }

  return { ok: true, preview, unresolved }
}

/** Of the given candidate faculty, which ones are free (no weekly class, no
 *  planned lecture, no other test) at this exact date/time. */
export async function getFreeFacultyIds(
  supabase: SupabaseClient,
  args: { candidateFacultyIds: string[]; date: string; startTime: string; durationMinutes: number; ignoreTestId?: string }
): Promise<Set<string>> {
  if (args.candidateFacultyIds.length === 0) return new Set()
  const s = toMinutes(args.startTime.slice(0, 5))
  const e = s + args.durationMinutes
  const dow = new Date(args.date + 'T12:00:00').getDay()
  const busy = new Set<string>()

  const [wkRes, plRes, tsRes] = await Promise.all([
    supabase.from('batch_schedules').select(`batch_id, subject_id, faculty_id, start_time, end_time, ${WEEKLY_SLOT_COLS}`).in('faculty_id', args.candidateFacultyIds).eq('day_of_week', dow),
    liveLectures(supabase.from('batch_planners').select('id, batch_id, faculty_id, start_time, duration_minutes').in('faculty_id', args.candidateFacultyIds).eq('planned_date', args.date).not('start_time', 'is', null))
      .then(async (r: { data: unknown }) => ({ data: await classesOnly(supabase, r.data as { id: string; batch_id: string; faculty_id: string | null; start_time: string; duration_minutes: number }[] | null, args.date) })),
    (async () => {
      let q = supabase.from('test_schedules').select('faculty_id, start_time, duration_minutes').in('faculty_id', args.candidateFacultyIds).eq('test_date', args.date).neq('stage', 'Cancelled')
      if (args.ignoreTestId) q = q.neq('id', args.ignoreTestId)
      return q
    })(),
  ])
  const cxF = await cancelledSlotKeys(supabase, args.date)
  for (const r of (wkRes.data ?? []) as (WeeklyRow & { faculty_id: string | null })[]) {
    if (r.faculty_id && weeklySlotActiveOn(r, args.date) && !slotCancelled(cxF, r) && overlaps(s, e, toMinutes(r.start_time.slice(0, 5)), toMinutes(r.end_time.slice(0, 5)))) busy.add(r.faculty_id)
  }
  for (const r of (plRes.data ?? []) as { faculty_id: string | null; start_time: string; duration_minutes: number }[]) {
    if (r.faculty_id) { const rs = toMinutes(r.start_time.slice(0, 5)); if (overlaps(s, e, rs, rs + r.duration_minutes)) busy.add(r.faculty_id) }
  }
  for (const r of (tsRes.data ?? []) as { faculty_id: string | null; start_time: string; duration_minutes: number }[]) {
    if (r.faculty_id) { const rs = toMinutes(r.start_time.slice(0, 5)); if (overlaps(s, e, rs, rs + r.duration_minutes)) busy.add(r.faculty_id) }
  }
  return new Set(args.candidateFacultyIds.filter((id) => !busy.has(id)))
}

// --- Clash detail (what's actually there, for a readable message) --------

export type ClashingClass = { subject_name: string | null; topic_name: string; faculty_name: string | null; start_time: string; duration_minutes: number }

/** The specific class/lecture that clashes with a proposed test slot — used
 *  to show "There's a class X taught by Y at that time" instead of a generic
 *  message. Returns null if nothing clashes (or the clash is a weekly slot
 *  with no materialised lecture yet). */
export async function getClashingClass(
  supabase: SupabaseClient,
  args: { batchId: string; date: string; startTime: string; durationMinutes: number }
): Promise<ClashingClass | null> {
  const s = toMinutes(args.startTime.slice(0, 5))
  const e = s + args.durationMinutes
  const { data: raw } = await liveLectures(supabase
    .from('batch_planners')
    .select('id, batch_id, topic_name, start_time, duration_minutes, subjects(name), app_users(full_name)')
    .eq('batch_id', args.batchId).eq('planned_date', args.date).not('start_time', 'is', null))
  const data = await classesOnly(supabase, raw as unknown as { id: string; batch_id: string }[] | null, args.date)
  for (const r of data as unknown as { topic_name: string; start_time: string; duration_minutes: number; subjects: { name: string } | { name: string }[] | null; app_users: { full_name: string } | { full_name: string }[] | null }[]) {
    const rs = toMinutes(r.start_time.slice(0, 5))
    if (overlaps(s, e, rs, rs + r.duration_minutes)) {
      const subj = Array.isArray(r.subjects) ? r.subjects[0]?.name : r.subjects?.name
      const fac = Array.isArray(r.app_users) ? r.app_users[0]?.full_name : r.app_users?.full_name
      return { subject_name: subj ?? null, topic_name: r.topic_name, faculty_name: fac ?? null, start_time: r.start_time, duration_minutes: r.duration_minutes }
    }
  }
  return null
}

// --- Free room suggestions (when selected room is busy) ------------------

export type FreeClassroom = { id: string; name: string; room_no: string | null }

/** Find alternative classrooms at the same centre that are free at the test slot.
 *  Used to suggest room changes when the originally selected room is busy. */
export async function getFreeClassrooms(
  supabase: SupabaseClient,
  args: { centreId: string; date: string; startTime: string; durationMinutes: number; excludeRoomId?: string; ignoreTestId?: string }
): Promise<FreeClassroom[]> {
  // Get all active rooms at this centre
  const { data: rooms } = await supabase
    .from('classrooms')
    .select('id, name, room_no')
    .eq('centre_id', args.centreId)
    .eq('is_active', true)
    .order('room_no')
  
  if (!rooms || rooms.length === 0) return []
  
  const s = toMinutes(args.startTime.slice(0, 5))
  const e = s + args.durationMinutes
  const dow = new Date(args.date + 'T12:00:00').getDay()
  const busy = new Set<string>()
  
  // Check weekly schedules
  const { data: wk } = await supabase
    .from('batch_schedules')
    .select(`batch_id, subject_id, classroom_id, start_time, end_time, ${WEEKLY_SLOT_COLS}`)
    .in('classroom_id', rooms.map(r => r.id))
    .eq('day_of_week', dow)
  const cxR = await cancelledSlotKeys(supabase, args.date)
  for (const r of (wk ?? []) as (WeeklyRow & { classroom_id: string | null })[]) {
    if (r.classroom_id && weeklySlotActiveOn(r, args.date) && !slotCancelled(cxR, r) && overlaps(s, e, toMinutes(r.start_time.slice(0, 5)), toMinutes(r.end_time.slice(0, 5)))) {
      busy.add(r.classroom_id)
    }
  }
  
  // Check planner lectures on that date
  const { data: plRaw } = await liveLectures(supabase
    .from('batch_planners')
    .select('id, batch_id, classroom_id, start_time, duration_minutes')
    .in('classroom_id', rooms.map(r => r.id))
    .eq('planned_date', args.date)
    .not('start_time', 'is', null))
  const pl = await classesOnly(supabase, plRaw as { id: string; batch_id: string; classroom_id: string | null; start_time: string; duration_minutes: number }[] | null, args.date)

  for (const r of pl) {
    if (r.classroom_id) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      if (overlaps(s, e, rs, rs + r.duration_minutes)) busy.add(r.classroom_id)
    }
  }
  
  // Check other tests at that time
  let q = supabase
    .from('test_schedules')
    .select('classroom_id, start_time, duration_minutes')
    .in('classroom_id', rooms.map(r => r.id))
    .eq('test_date', args.date)
    .neq('stage', 'Cancelled')
  
  if (args.ignoreTestId) q = q.neq('id', args.ignoreTestId)
  
  const { data: ts } = await q
  for (const r of (ts ?? []) as { classroom_id: string | null; start_time: string; duration_minutes: number }[]) {
    if (r.classroom_id) {
      const rs = toMinutes(r.start_time.slice(0, 5))
      if (overlaps(s, e, rs, rs + r.duration_minutes)) busy.add(r.classroom_id)
    }
  }
  
  // Return free rooms (excluding the originally selected one if specified)
  return (rooms as FreeClassroom[]).filter(r => 
    !busy.has(r.id) && (!args.excludeRoomId || r.id !== args.excludeRoomId)
  )
}

// --- Get tests for planner display ----------------------------------------

export type PlannerTest = {
  id: string
  name: string
  test_date: string
  start_time: string
  duration_minutes: number
  test_type: string
  part_type: string
  stage: string
  subject_id: string | null
  classroom_id: string | null
  faculty_id: string | null
  /** The test's syllabus (test_chapters), each with its own subject. */
  chapters: { name: string; subject_id: string | null }[]
}

/** Get all tests for a batch to display inline in the planner view.
 *  Also includes tests where this batch is a secondary batch (multi-batch tests). */
export async function getTestsForBatch(supabase: SupabaseClient, batchId: string): Promise<PlannerTest[]> {
  // Primary batch tests
  const { data: primary } = await supabase
    .from('test_schedules')
    .select('id, name, test_date, start_time, duration_minutes, test_type, part_type, stage, subject_id, classroom_id, faculty_id')
    .eq('batch_id', batchId)
    .order('test_date')
    .order('start_time')

  // Multi-batch tests where this batch is a secondary mapping
  const { data: mappings } = await supabase
    .from('test_batch_mappings')
    .select('test_id')
    .eq('batch_id', batchId)

  let secondary: PlannerTest[] = []
  if (mappings && mappings.length > 0) {
    const mappedIds = mappings.map((m: { test_id: string }) => m.test_id)
    const primaryIds = new Set((primary ?? []).map((t: { id: string }) => t.id))
    const newIds = mappedIds.filter((id: string) => !primaryIds.has(id))
    if (newIds.length > 0) {
      const { data: secData } = await supabase
        .from('test_schedules')
        .select('id, name, test_date, start_time, duration_minutes, test_type, part_type, stage, subject_id, classroom_id, faculty_id')
        .in('id', newIds)
        .order('test_date')
        .order('start_time')
      secondary = (secData ?? []) as PlannerTest[]
    }
  }

  const all = [...(primary ?? []), ...secondary] as PlannerTest[]
  all.sort((a, b) => a.test_date.localeCompare(b.test_date) || a.start_time.localeCompare(b.start_time))

  // Attach each test's syllabus (chunked — a batch can have many tests).
  const { data: tc } = await fetchAllIn<{ test_id: string; chapters: unknown }>(all.map((t) => t.id), (chunk, from, to) =>
    supabase.from('test_chapters').select('test_id, chapters(name, subject_id, sequence_no)').in('test_id', chunk).order('test_id').order('chapter_id').range(from, to))
  const byTest = new Map<string, { name: string; subject_id: string | null; seq: number }[]>()
  for (const r of tc) {
    const c = (Array.isArray(r.chapters) ? r.chapters[0] : r.chapters) as { name: string; subject_id: string | null; sequence_no: number | null } | null
    if (!c) continue
    const arr = byTest.get(r.test_id) ?? []
    arr.push({ name: c.name, subject_id: c.subject_id, seq: c.sequence_no ?? 0 })
    byTest.set(r.test_id, arr)
  }
  for (const t of all) {
    t.chapters = (byTest.get(t.id) ?? []).sort((a, b) => a.seq - b.seq).map(({ name, subject_id }) => ({ name, subject_id }))
  }
  return all
}

// --- Comprehensive Batch Progress Tracking --------------------------------

export type BatchProgressStatus = 'on_track' | 'behind' | 'critically_behind' | 'ahead'

export type BatchProgressData = {
  batchId: string
  batchName: string
  startDate: string
  endDate: string
  totalDays: number
  elapsedDays: number
  remainingDays: number
  progressPercentage: number // Based on elapsed time (0-100%)
  
  // Lecture completion metrics
  totalLecturesPlanned: number
  lecturesCompleted: number
  lecturesExpected: number // classes due by today (past real classes, or marked held)
  lecturesNotMarked: number // due but not marked held yet
  lecturesLeft: number // still to teach, today onward
  lecturesAfterEnd: number // planned after the batch end date
  completionPercentage: number // Actual completion (0-100%)
  
  // Buffer analysis
  totalBufferSlots: number
  bufferSlotsUsed: number
  bufferSlotsRemaining: number
  bufferUtilizationPercentage: number
  
  // Status determination
  status: BatchProgressStatus
  statusMessage: string
  recommendations: string[]
  
  // Detailed breakdown by subject
  subjectProgress: Array<{
    subjectId: string
    subjectName: string
    plannedLectures: number
    completedLectures: number
    expectedLectures: number
    completionRate: number
    isOnTrack: boolean
  }>
}

/** Calculate comprehensive batch progress with schedule adherence analysis */
export async function getBatchProgress(
  supabase: SupabaseClient, 
  batchId: string
): Promise<BatchProgressData> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
  
  // Get batch basic info
  const { data: batch } = await supabase
    .from('batches')
    .select('name, start_date, end_date')
    .eq('id', batchId)
    .single<{ name: string; start_date: string; end_date: string }>()
  
  if (!batch) {
    throw new Error('Batch not found')
  }
  
  const startDate = new Date(batch.start_date + 'T00:00:00')
  const endDate = new Date(batch.end_date + 'T00:00:00')
  const currentDate = new Date(today + 'T00:00:00')
  
  // Calculate time-based progress
  const totalDays = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
  const elapsedDays = Math.max(0, Math.ceil((currentDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)))
  const remainingDays = Math.max(0, totalDays - elapsedDays)
  const progressPercentage = Math.min(100, Math.max(0, (elapsedDays / totalDays) * 100))
  
  // Real lectures (not spare/buffer, not cancelled markers).
  const { data: plannedLectures } = await fetchAll<Record<string, unknown>>((from, to) => supabase
    .from('batch_planners')
    .select('id, subject_id, planned_date, status, is_buffer, subjects(name)')
    .eq('batch_id', batchId)
    .eq('is_buffer', false)
    .neq('status', 'cancelled')
    .not('subject_id', 'is', null)
    .order('id').range(from, to))
  const lectures = (plannedLectures ?? []) as unknown as Array<{ id: string; subject_id: string; planned_date: string; status: string; subjects: unknown }>

  // A past lecture was DUE only if it sat on a real class of the timetable
  // (lib/audit-match) — or was marked held anyway. "Held" = marked conducted
  // (the audit / Edit Planner). Same rules as the Daily Audit and the planner.
  const classIds = await classLectureIds(supabase, [batchId], batch.start_date, today)
  const isDue = (l: { id: string; planned_date: string; status: string }) => l.planned_date < today && (classIds.has(l.id) || l.status === 'conducted')
  const isHeld = (l: { status: string }) => l.status === 'conducted'

  // Spare (buffer) classes still ahead, today → batch end — the same count the
  // Edit Planner shows per subject, added up.
  const { data: bufferInfo } = await fetchAll<Record<string, unknown>>((from, to) => supabase
    .from('batch_planners')
    .select('id, planned_date')
    .eq('batch_id', batchId)
    .eq('is_buffer', true)
    .gte('planned_date', today)
    .lte('planned_date', batch.end_date)
    .order('id').range(from, to))
  const totalBufferSlots = (bufferInfo ?? []).length
  const bufferSlotsUsed = 0
  const bufferSlotsRemaining = totalBufferSlots
  const bufferUtilizationPercentage = 0

  const totalLecturesPlanned = lectures.length
  const lecturesExpected = lectures.filter(isDue).length          // due by today
  const lecturesCompleted = lectures.filter(isHeld).length        // marked held
  const lecturesNotMarked = lectures.filter((l) => isDue(l) && !isHeld(l)).length
  const lecturesLeft = lectures.filter((l) => !isHeld(l) && l.planned_date >= today).length
  const lecturesAfterEnd = lectures.filter((l) => !isHeld(l) && l.planned_date > batch.end_date).length
  const completionPercentage = totalLecturesPlanned > 0 ? (lecturesCompleted / totalLecturesPlanned) * 100 : 0

  const subjectMap = new Map<string, { subjectId: string; subjectName: string; rows: typeof lectures }>()
  for (const l of lectures) {
    const nm = (Array.isArray(l.subjects) ? l.subjects[0] : l.subjects) as { name?: string } | null
    if (!subjectMap.has(l.subject_id)) subjectMap.set(l.subject_id, { subjectId: l.subject_id, subjectName: nm?.name || 'Unknown Subject', rows: [] })
    subjectMap.get(l.subject_id)!.rows.push(l)
  }
  const subjectProgress = Array.from(subjectMap.values()).map((s) => {
    const plannedLectures = s.rows.length
    const completedLectures = s.rows.filter(isHeld).length
    const expectedLectures = s.rows.filter(isDue).length
    return {
      subjectId: s.subjectId, subjectName: s.subjectName, plannedLectures, completedLectures, expectedLectures,
      completionRate: plannedLectures > 0 ? (completedLectures / plannedLectures) * 100 : 0,
      isOnTrack: completedLectures >= expectedLectures,
    }
  }).sort((x, y) => x.subjectName.localeCompare(y.subjectName))

  // Status: lectures that can't fit before the end date are the real problem;
  // past classes not marked held are an audit to finish.
  let status: BatchProgressStatus = 'on_track'
  let statusMessage = `All ${lecturesExpected} class(es) due so far are marked held; ${lecturesLeft} lecture(s) left to teach.`
  const recommendations: string[] = []
  if (lecturesAfterEnd > 0) {
    status = 'critically_behind'
    statusMessage = `${lecturesAfterEnd} lecture(s) are planned after the batch end date — they don't fit.`
    recommendations.push(`Add classes in the Batch Scheduler, or use the ${bufferSlotsRemaining} spare class(es) left, so every topic fits before ${batch.end_date}.`)
  }
  if (lecturesNotMarked > 0) {
    if (status === 'on_track') status = 'behind'
    if (lecturesAfterEnd === 0) statusMessage = `${lecturesNotMarked} past class(es) are not marked held yet.`
    recommendations.push(`${lecturesNotMarked} past class(es) not marked held — audit them in Daily Audit, or mark "not held" in Edit Planner so the topic moves forward.`)
  }

  return {
    batchId,
    batchName: batch.name,
    startDate: batch.start_date,
    endDate: batch.end_date,
    totalDays,
    elapsedDays,
    remainingDays,
    progressPercentage: Math.round(progressPercentage * 10) / 10,
    totalLecturesPlanned,
    lecturesCompleted,
    lecturesExpected,
    lecturesNotMarked,
    lecturesLeft,
    lecturesAfterEnd,
    completionPercentage: Math.round(completionPercentage * 10) / 10,
    totalBufferSlots,
    bufferSlotsUsed,
    bufferSlotsRemaining,
    bufferUtilizationPercentage,
    status,
    statusMessage,
    recommendations,
    subjectProgress
  }
}
// --- Undo a test's priority shift (called when the test is deleted) -------

/** Moves every lecture that was pushed forward for this test back to the date
 *  it held before — clearing the shift-tracking columns. Skips (and reports)
 *  any lecture whose original slot is now occupied by something else, rather
 *  than risk creating a new overlap — those can be fixed manually in Edit
 *  Planner. */
/** Give ONE batch of a multi-batch test its own copy of the test, so it can
 *  be edited or deleted for that batch alone. The copy keeps the details,
 *  chapters, that batch's students' marks and that batch's shifted lectures;
 *  the original test continues unchanged for the other batches. For a test
 *  that has only this batch, returns the same test. */
export async function detachBatchFromTest(
  supabase: SupabaseClient,
  testId: string,
  batchId: string
): Promise<{ ok: boolean; testId?: string; error?: string }> {
  const { data: t } = await supabase.from('test_schedules').select('*').eq('id', testId).single<Record<string, unknown> & { id: string; batch_id: string }>()
  if (!t) return { ok: false, error: 'Test not found.' }
  const { data: maps } = await supabase.from('test_batch_mappings').select('batch_id').eq('test_id', testId)
  const all = Array.from(new Set([t.batch_id, ...(maps ?? []).map((m) => m.batch_id as string)]))
  if (!all.includes(batchId)) return { ok: false, error: 'This batch is not part of the test.' }
  if (all.length <= 1) return { ok: true, testId }
  const remaining = all.filter((b) => b !== batchId)

  // 1. The copy for this batch.
  const { id: _id, created_at: _c, ...rest } = t as Record<string, unknown>
  void _id; void _c
  const { data: copy, error: insErr } = await supabase.from('test_schedules').insert({ ...rest, batch_id: batchId }).select('id').single<{ id: string }>()
  if (insErr || !copy) return { ok: false, error: `Could not separate the test: ${insErr?.message}` }
  const newId = copy.id

  // 2. Same syllabus.
  const { data: chs } = await supabase.from('test_chapters').select('chapter_id').eq('test_id', testId).limit(5000)
  if (chs?.length) {
    const { error } = await supabase.from('test_chapters').insert(chs.map((c) => ({ test_id: newId, chapter_id: c.chapter_id })))
    if (error) { await supabase.from('test_schedules').delete().eq('id', newId); return { ok: false, error: error.message } }
  }

  // 3. This batch's students' marks move to the copy.
  const { data: studs } = await supabase.from('students').select('regno').eq('batch_id', batchId)
  const regnos = (studs ?? []).map((r) => r.regno as string)
  for (let i = 0; i < regnos.length; i += 150) {
    const { error } = await supabase.from('test_results').update({ test_id: newId }).eq('test_id', testId).in('regno', regnos.slice(i, i + 150))
    if (error) return { ok: false, error: `Marks could not be moved: ${error.message}` }
  }

  // 4. Lectures this test shifted for this batch now belong to the copy.
  await supabase.from('batch_planners').update({ shifted_for_test_id: newId }).eq('shifted_for_test_id', testId).eq('batch_id', batchId)

  // 5. The original test no longer includes this batch.
  if (t.batch_id === batchId) {
    const { error } = await supabase.from('test_schedules').update({ batch_id: remaining[0] }).eq('id', testId)
    if (error) return { ok: false, error: error.message }
  }
  await supabase.from('test_batch_mappings').delete().eq('test_id', testId).eq('batch_id', batchId)
  if (remaining.length === 1) await supabase.from('test_batch_mappings').delete().eq('test_id', testId) // now single-batch
  return { ok: true, testId: newId }
}

export async function revertTestShift(supabase: SupabaseClient, testId: string): Promise<{ reverted: number; skipped: number }> {
  const { data } = await supabase
    .from('batch_planners')
    .select('id, batch_id, subject_id, planned_date, shifted_from_date')
    .eq('shifted_for_test_id', testId)
  const rows = (data ?? []) as { id: string; batch_id: string; subject_id: string | null; planned_date: string; shifted_from_date: string | null }[]
  if (rows.length === 0) return { reverted: 0, skipped: 0 }

  const subjectIds = [...new Set(rows.map((r) => r.subject_id).filter((x): x is string => !!x))]
  const { data: schedRows } = subjectIds.length
    ? await supabase.from('batch_schedules').select('subject_id, day_of_week, start_time, end_time, classroom_id').in('subject_id', subjectIds)
    : { data: [] }
  const slotBySubjDay = new Map<string, { start: string; duration: number; classroom: string | null }>()
  for (const s of (schedRows ?? []) as { subject_id: string | null; day_of_week: number; start_time: string; end_time: string; classroom_id: string | null }[]) {
    if (!s.subject_id) continue
    const key = `${s.subject_id}:${s.day_of_week}`
    if (!slotBySubjDay.has(key)) slotBySubjDay.set(key, { start: s.start_time.slice(0, 5), duration: toMinutes(s.end_time.slice(0, 5)) - toMinutes(s.start_time.slice(0, 5)), classroom: s.classroom_id ?? null })
  }

  let reverted = 0, skipped = 0
  for (const r of rows) {
    if (!r.shifted_from_date) { skipped++; continue }
    const { count } = await supabase.from('batch_planners').select('id', { count: 'exact', head: true }).eq('batch_id', r.batch_id).eq('planned_date', r.shifted_from_date).neq('id', r.id)
    if ((count ?? 0) > 0) { skipped++; continue }
    const dow = new Date(r.shifted_from_date + 'T12:00:00').getDay()
    const slot = r.subject_id ? slotBySubjDay.get(`${r.subject_id}:${dow}`) : undefined
    const { error } = await supabase.from('batch_planners').update({
      planned_date: r.shifted_from_date, start_time: slot?.start ?? null, duration_minutes: slot?.duration ?? 60, classroom_id: slot?.classroom ?? null,
      shifted_for_test_id: null, shifted_from_date: null,
    }).eq('id', r.id)
    if (error) skipped++; else reverted++
  }
  return { reverted, skipped }
}