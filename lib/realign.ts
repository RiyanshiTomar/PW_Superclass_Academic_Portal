import type { SupabaseClient } from '@supabase/supabase-js'
import { toMinutes, weeklySlotActiveOn, WEEKLY_SLOT_COLS } from '@/lib/utils'
import { fetchAll } from '@/lib/supabase/fetch-all'
import { notifyUsers } from '@/lib/notifications'
import { classIdsFromRows } from '@/lib/audit-match'

// ============================================================
// Keep a batch's planner FLOWING on its current timetable.
//
// The timetable (Batch Scheduler) decides WHEN a subject has class; the
// planner decides WHAT is taught, in order. For every subject:
//
//  • Class slots = every running weekly slot of the subject from today to the
//    batch end date (several a day if the timetable has them), minus slots
//    that clash with a test, hold a cancelled/rescheduled marker, or hold a
//    conducted lecture.
//  • The topics still to teach — every lecture not conducted/cancelled from
//    now on — keep their order and fill those slots one after another, with
//    no gaps. Nothing is dropped. A class that already started, or starts
//    within 30 minutes, is never changed; older lectures are history: ones
//    that never got a real class are only COUNTED (pastNotHeld).
//  • Free slots left after the last topic become buffer (spare) classes — so
//    a buffer never sits between topics.
//  • Topics that don't fit before the end date are never deleted: they line
//    up, in order, on the days after the batch end date (no class there — the
//    planner and alerts show them as "doesn't fit") until Central adds classes
//    or extends the batch. Keeping them in order there means re-running the
//    flow never reshuffles the topic order.
//
// Past classes, conducted lectures and cancel markers are never touched.
// Each lecture rides its slot's time, room and teacher (a substitute set for
// that exact class is kept). Every slot was validated by the Batch Scheduler,
// so no batch / faculty / room overlap is created.
// ============================================================

type Row = {
  id: string; subject_id: string | null; faculty_id: string | null; planned_date: string; start_time: string | null
  duration_minutes: number; classroom_id: string | null; status: string; is_buffer: boolean; link_id: string | null
  shifted_for_test_id: string | null; chapter: string | null; topic_name: string | null; substitute_for?: string | null
}
type Seg = { subject_id: string | null; faculty_id: string | null; classroom_id: string | null; day_of_week: number; start_time: string; end_time: string; effective_from: string | null; effective_to: string | null; batches: unknown }
type Slot = { date: string; start: string; end: string; seg: Seg }

export type RealignSubject = { subjectId: string; moved: number; retimed: number; unplaced: number; buffersAdded: number; buffersRemoved: number; recovered: number }
export type RealignResult = {
  ok: boolean
  error?: string
  moved: number          // lectures given a new date
  retimed: number        // lectures kept on their date, time/room/teacher re-synced
  unplaced: number       // topics that don't fit before the batch end date (kept, reported)
  recovered: number      // (kept for compatibility, always 0)
  pastNotHeld: number    // older lectures whose date had no running class — never taught? (not moved)
  buffersAdded: number
  buffersRemoved: number
  subjects: RealignSubject[]
  samples: string[]      // a few human-readable moves, for the preview
}

const dayOf = (d: string) => new Date(d + 'T12:00:00').getDay()
const hm = (t: string | null | undefined) => (t ?? '').slice(0, 5)

/** Chapter of a revision class a substitute takes (their subject's syllabus is
 *  done). It belongs to that exact class: the flow never moves it, and it is
 *  not a syllabus topic. */
export const SUB_REVISION_CHAPTER = 'Revision (substitute class)'
const isSubRevision = (r: { chapter: string | null; is_buffer: boolean }) => !r.is_buffer && r.chapter === SUB_REVISION_CHAPTER

export async function realignBatchPlanner(
  supabase: SupabaseClient,
  batchId: string,
  opts: { dryRun?: boolean; today?: string } = {}
): Promise<RealignResult> {
  const empty: RealignResult = { ok: true, moved: 0, retimed: 0, unplaced: 0, recovered: 0, pastNotHeld: 0, buffersAdded: 0, buffersRemoved: 0, subjects: [], samples: [] }
  const today = opts.today ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())

  const { data: batch } = await supabase.from('batches').select('start_date, end_date, status').eq('id', batchId).single<{ start_date: string; end_date: string; status: string }>()
  if (!batch) return { ...empty, ok: false, error: 'Batch not found.' }
  if (batch.status === 'Merged') return empty
  // A class that already started (or starts within 30 min) is left alone.
  const nowMin = (() => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':').map(Number); return p[0] * 60 + p[1] })()
  const cutoff = opts.today && opts.today !== today ? 0 : nowMin + 30
  const from = batch.start_date > today ? batch.start_date : today
  if (from > batch.end_date) return empty
  const locked = (date: string, time: string | null) => date < today || (date === today && toMinutes(hm(time) || '00:00') < cutoff)

  const baseCols = 'id, subject_id, faculty_id, planned_date, start_time, duration_minutes, classroom_id, status, is_buffer, link_id, shifted_for_test_id, chapter, topic_name'
  const loadRows = (cols: string) => fetchAll<Row>((f, t) => supabase.from('batch_planners').select(cols)
    .eq('batch_id', batchId).order('planned_date').order('start_time').order('id').range(f, t) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>)
  const [segRes, linkRes, mapRes, subRes] = await Promise.all([
    supabase.from('batch_schedules').select(`subject_id, faculty_id, classroom_id, day_of_week, start_time, end_time, ${WEEKLY_SLOT_COLS}`).eq('batch_id', batchId),
    supabase.from('batch_planner_links').select('id, stage').eq('batch_id', batchId).limit(1).maybeSingle<{ id: string; stage: string }>(),
    supabase.from('test_batch_mappings').select('test_id').eq('batch_id', batchId),
    // Lectures where Central approved a substitute teacher keep that teacher.
    supabase.from('reschedule_requests').select('planner_id').eq('status', 'approved').ilike('review_notes', '%Substitute%'),
  ])
  // substitute_for exists once scripts/migration-substitute.sql is run.
  let rowRes = await loadRows(`${baseCols}, substitute_for`)
  if (rowRes.error && /substitute_for/.test(rowRes.error)) rowRes = await loadRows(baseCols)
  if (rowRes.error) return { ...empty, ok: false, error: rowRes.error }
  const substituted = new Set((subRes.data ?? []).map((r) => r.planner_id as string))
  const segs = (segRes.data ?? []) as Seg[]

  // Tests (own + multi-batch) — a lecture never lands on one.
  const mapped = (mapRes.data ?? []).map((r) => r.test_id as string)
  let tq = supabase.from('test_schedules').select('test_date, start_time, duration_minutes').gte('test_date', from).neq('stage', 'Cancelled')
  tq = mapped.length ? tq.or(`batch_id.eq.${batchId},id.in.(${mapped.join(',')})`) : tq.eq('batch_id', batchId)
  const { data: testRows } = await tq
  const testsOn = new Map<string, [number, number][]>()
  for (const t of (testRows ?? []) as { test_date: string; start_time: string | null; duration_minutes: number }[]) {
    if (!t.start_time) continue
    const s = toMinutes(hm(t.start_time))
    testsOn.set(t.test_date, [...(testsOn.get(t.test_date) ?? []), [s, s + (t.duration_minutes || 60)]])
  }

  // Older lectures that were real classes (sat on a running slot) were held;
  // the others never got a class and must be taught again.
  const pastRows = rowRes.data.filter((r) => r.planned_date < today)
  const pastClasses = classIdsFromRows(pastRows.map((r) => ({ ...r, batch_id: batchId })), segs.map((s) => ({ ...s, batch_id: batchId })))

  const out: RealignResult = { ...empty, subjects: [] }
  const updates: { id: string; patch: Record<string, unknown> }[] = []
  const movedFaculty = new Set<string>()
  const deletes: string[] = []
  const inserts: Record<string, unknown>[] = []
  const link = linkRes.data

  const subjectIds = Array.from(new Set(segs.map((s) => s.subject_id).filter((x): x is string => !!x)))
  for (const sid of subjectIds) {
    const mySegs = segs.filter((s) => s.subject_id === sid)
    const rows = rowRes.data.filter((r) => r.subject_id === sid)
    const future = rows.filter((r) => r.planned_date >= from && !locked(r.planned_date, r.start_time))

    // A slot is taken for good by a cancel/reschedule marker or a conducted class at its exact time.
    // (A substitute's revision class also keeps its slot.)
    const fixed = new Set(future.filter((r) => r.status === 'cancelled' || (!r.is_buffer && r.status === 'conducted') || isSubRevision(r)).map((r) => `${r.planned_date}|${hm(r.start_time)}`))

    // The subject's free class slots, in time order.
    const slots: Slot[] = []
    {
      const d = new Date(from + 'T12:00:00'), e = new Date(batch.end_date + 'T12:00:00')
      while (d <= e) {
        const ds = d.toISOString().split('T')[0]
        const seen = new Set<string>()
        for (const sg of mySegs.filter((s) => s.day_of_week === dayOf(ds) && weeklySlotActiveOn(s, ds)).sort((a, b) => a.start_time.localeCompare(b.start_time))) {
          const st = hm(sg.start_time), en = hm(sg.end_time)
          if (seen.has(st)) continue
          seen.add(st)
          const s = toMinutes(st), x = toMinutes(en)
          if ((testsOn.get(ds) ?? []).some(([ts, te]) => s < te && x > ts)) continue
          if (fixed.has(`${ds}|${st}`)) continue
          if (locked(ds, st)) continue
          slots.push({ date: ds, start: st, end: en, seg: sg })
        }
        d.setDate(d.getDate() + 1)
      }
    }

    // Topics still to teach, in their order.
    const missed = rows.filter((r) => r.planned_date < today && !r.is_buffer && r.status !== 'conducted' && r.status !== 'cancelled' && !isSubRevision(r) && !pastClasses.has(r.id))
    const upcoming = future.filter((r) => !r.is_buffer && r.status !== 'conducted' && r.status !== 'cancelled' && !isSubRevision(r))
    const queue = upcoming

    // A substitute belongs to the CLASS (date + time), not to the topic: whichever
    // topic ends up in that class is taught by the substitute.
    const subAt = new Map<string, { fac: string; orig: string | null }>()
    for (const r of future) if (r.faculty_id && r.substitute_for && r.status !== 'cancelled') subAt.set(`${r.planned_date}|${hm(r.start_time)}`, { fac: r.faculty_id, orig: r.substitute_for })

    const stat: RealignSubject = { subjectId: sid, moved: 0, retimed: 0, unplaced: 0, buffersAdded: 0, buffersRemoved: 0, recovered: 0 }
    out.pastNotHeld += missed.length
    const lastDay = slots.length && slots[slots.length - 1].date > batch.end_date ? slots[slots.length - 1].date : batch.end_date
    queue.forEach((r, i) => {
      const sl = slots[i]
      if (!sl) {
        // Doesn't fit: park it, in order, on the days after the batch end.
        stat.unplaced++
        const k = i - slots.length + 1
        const d = new Date(lastDay + 'T12:00:00'); d.setDate(d.getDate() + k)
        const park = d.toISOString().slice(0, 10)
        if (r.planned_date !== park) updates.push({ id: r.id, patch: { planned_date: park, ...(r.shifted_for_test_id ? { shifted_for_test_id: null, shifted_from_date: null } : {}) } })
        return
      }
      const dur = toMinutes(sl.end) - toMinutes(sl.start)
      const sameClass = r.planned_date === sl.date && hm(r.start_time) === sl.start
      const sub = subAt.get(`${sl.date}|${sl.start}`)
      const keepSub = !sub && sameClass && !!r.faculty_id && (!!r.substitute_for || substituted.has(r.id))
      const patch: Record<string, unknown> = {}
      if (r.planned_date !== sl.date) patch.planned_date = sl.date
      if (hm(r.start_time) !== sl.start) patch.start_time = sl.start
      if (r.duration_minutes !== dur) patch.duration_minutes = dur
      if (r.classroom_id !== sl.seg.classroom_id) patch.classroom_id = sl.seg.classroom_id
      if (sub) {
        if (r.faculty_id !== sub.fac) patch.faculty_id = sub.fac
        if ((r.substitute_for ?? null) !== sub.orig) patch.substitute_for = sub.orig
      } else {
        if (!keepSub && sl.seg.faculty_id && r.faculty_id !== sl.seg.faculty_id) patch.faculty_id = sl.seg.faculty_id
        if (!sameClass && r.substitute_for) patch.substitute_for = null
      }
      // A test shift belonged to the old class, not the new one.
      if (!sameClass && r.shifted_for_test_id) { patch.shifted_for_test_id = null; patch.shifted_from_date = null }
      if (!Object.keys(patch).length) return
      updates.push({ id: r.id, patch })
      if (patch.planned_date) {
        stat.moved++
        if (r.faculty_id) movedFaculty.add(r.faculty_id)
        if (out.samples.length < 8) out.samples.push(`“${r.topic_name || r.chapter || 'Lecture'}”: ${r.planned_date} → ${sl.date}`)
      } else stat.retimed++
      if (patch.faculty_id) { movedFaculty.add(patch.faculty_id as string); if (r.faculty_id) movedFaculty.add(r.faculty_id) }
    })

    // Spare slots after the last topic → buffer classes (reuse existing rows).
    const spare = slots.slice(queue.length)
    const oldBuffers = future.filter((r) => r.is_buffer && r.status !== 'cancelled')
    const facultyId = mySegs.find((s) => s.faculty_id)?.faculty_id ?? upcoming.find((r) => r.faculty_id)?.faculty_id ?? null
    spare.forEach((sl, i) => {
      const dur = toMinutes(sl.end) - toMinutes(sl.start)
      const b = oldBuffers[i]
      if (b) {
        const patch: Record<string, unknown> = {}
        if (b.planned_date !== sl.date) patch.planned_date = sl.date
        if (hm(b.start_time) !== sl.start) patch.start_time = sl.start
        if (b.duration_minutes !== dur) patch.duration_minutes = dur
        if (b.classroom_id !== sl.seg.classroom_id) patch.classroom_id = sl.seg.classroom_id
        const sub = subAt.get(`${sl.date}|${sl.start}`)
        const fac = sub?.fac ?? sl.seg.faculty_id
        if (fac && b.faculty_id !== fac) patch.faculty_id = fac
        if (Object.keys(patch).length) updates.push({ id: b.id, patch })
      } else if (link && (sl.seg.faculty_id ?? facultyId)) {
        inserts.push({
          batch_id: batchId, link_id: link.id, subject_id: sid, faculty_id: sl.seg.faculty_id ?? facultyId,
          planned_date: sl.date, start_time: sl.start, duration_minutes: dur, classroom_id: sl.seg.classroom_id,
          is_buffer: true, stage: link.stage || 'Draft', chapter: '', topic_name: '', status: 'planned',
        })
        stat.buffersAdded++
      }
    })
    for (const b of oldBuffers.slice(spare.length)) { deletes.push(b.id); stat.buffersRemoved++ }

    out.moved += stat.moved; out.retimed += stat.retimed; out.unplaced += stat.unplaced; out.recovered += stat.recovered
    out.buffersAdded += stat.buffersAdded; out.buffersRemoved += stat.buffersRemoved
    if (stat.moved || stat.retimed || stat.unplaced || stat.buffersAdded || stat.buffersRemoved) out.subjects.push(stat)
  }

  if (opts.dryRun) return out

  for (const u of updates) {
    const { error } = await supabase.from('batch_planners').update(u.patch).eq('id', u.id)
    if (error) return { ...out, ok: false, error: error.message }
  }
  for (let i = 0; i < deletes.length; i += 150) {
    const { error } = await supabase.from('batch_planners').delete().in('id', deletes.slice(i, i + 150)).eq('is_buffer', true)
    if (error) return { ...out, ok: false, error: error.message }
  }
  for (let i = 0; i < inserts.length; i += 500) {
    const { error } = await supabase.from('batch_planners').insert(inserts.slice(i, i + 500))
    if (error) return { ...out, ok: false, error: error.message }
  }
  if (movedFaculty.size) {
    await notifyUsers(supabase, Array.from(movedFaculty), {
      type: 'planner', title: 'Lecture dates updated',
      body: 'Your upcoming topics were re-arranged in order on the batch’s current timetable (no topic removed). Please check your calendar.',
      link: '/faculty/calendar',
    })
  }
  return out
}
