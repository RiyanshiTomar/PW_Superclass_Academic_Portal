'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getAppUser } from '@/lib/auth'
import { addExtraLecture, preponeChapter, cancelClassAt, moveClassAt, assignSubstituteAt, classInfoAt, substituteOwnSubject } from '@/lib/planners'
import { rescheduleTest } from '@/lib/tests'
import { facultyForSlot, type SlotFaculty } from '@/lib/scheduling'
import { SUB_REVISION_CHAPTER } from '@/lib/realign'
import { notify } from '@/lib/notifications'
import { toMinutes } from '@/lib/utils'
import { Alert, Card, PageHeader } from '@/components/PortalShell'

type RescheduleRequest = {
  id: string
  planner_id?: string
  schedule_id?: string
  request_type: string
  original_date: string
  original_start_time?: string
  requested_date: string | null
  requested_start_time?: string | null
  requested_end_time?: string | null
  extra_topic?: string | null
  extra_chapter?: string | null
  reason: string
  status: string
  review_notes?: string
  created_at: string
  requested_by?: string
  test_id?: string
  app_users?: { full_name: string; role?: string | null; roles?: string[] | null }
  batch_schedules?: { batches?: { name: string }; subjects?: { name: string } }
  batch_planners?: {
    topic_name: string
    chapter?: string
    batches?: { name: string }
    subjects?: { name: string }
  }
  test_schedules?: {
    name: string
    batches?: { name: string }
    subjects?: { name: string }
  }
}

function isTest(req: RescheduleRequest) {
  return req.request_type === 'test' || !!req.test_id
}

function isPrepone(req: RescheduleRequest) {
  return req.request_type === 'prepone'
}

// An old Batch-Manager "change the weekly timing" request (no class date).
function isScheduleChange(req: RescheduleRequest) {
  return req.request_type === 'schedule'
}

function isCancellation(req: RescheduleRequest) {
  return req.request_type === 'cancel' || (req.request_type !== 'extra' && req.request_type !== 'prepone' && !isScheduleChange(req) && !isTest(req) && !req.requested_date)
}

function isExtra(req: RescheduleRequest) {
  return req.request_type === 'extra'
}

function isBM(req: RescheduleRequest) {
  const roles = req.app_users?.roles?.length ? req.app_users.roles : req.app_users?.role ? [req.app_users.role] : []
  return roles.includes('batch_manager') && !roles.includes('faculty')
}

export default function RescheduleRequestsPage() {
  const supabase = createClient()
  const [requests, setRequests] = useState<RescheduleRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending')
  const [reviewingId, setReviewingId] = useState<string | null>(null)
  const [reviewNotes, setReviewNotes] = useState('')
  // Which request the typed notes belong to — kept apart from reviewingId
  // (the "busy" flag), so typing a remark never disables the buttons.
  const [notesFor, setNotesFor] = useState<string | null>(null)
  const notesOf = (id: string) => (notesFor === id ? reviewNotes : '')
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null)
  // Cancel-with-substitute review
  const [cancelReview, setCancelReview] = useState<RescheduleRequest | null>(null)
  const [freeFac, setFreeFac] = useState<SlotFaculty[]>([])
  const [freeLoading, setFreeLoading] = useState(false)
  const [subBusy, setSubBusy] = useState(false)
  // Subject → its next topic in this batch (none = syllabus done → revision class).
  const [nextTopic, setNextTopic] = useState<Map<string, string>>(new Map())
  const [revisionTopic, setRevisionTopic] = useState('')

  useEffect(() => {
    loadRequests()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter])

  async function loadRequests() {
    setLoading(true)
    let query = supabase
      .from('reschedule_requests')
      .select(`
        *,
        app_users!reschedule_requests_requested_by_fkey(full_name, role, roles),
        batch_schedules(batches(name), subjects(name)),
        batch_planners(topic_name, chapter, batches(name), subjects(name)),
        test_schedules(name, batches(name), subjects(name))
      `)
      .order('created_at', { ascending: false })
    if (filter !== 'all') query = query.eq('status', filter)
    const { data } = await query
    setRequests((data || []) as unknown as RescheduleRequest[])
    setLoading(false)
  }

  async function approveRequest(req: RescheduleRequest) {
    setReviewingId(req.id)
    setMessage(null)
    const reviewNotes = notesOf(req.id)
    let cancelInfo = ''
    const { data: { user } } = await supabase.auth.getUser()
    const appUser = user ? await getAppUser(supabase, user) : null
    if (!appUser) { setReviewingId(null); setMessage({ type: 'error', text: 'Session expired.' }); return }

    // A test reschedule re-validates the new slot (room/faculty/batch) then moves it.
    if (isTest(req) && req.test_id) {
      const newTime = (req.requested_start_time ?? req.original_start_time ?? '').slice(0, 5)
      let result = await rescheduleTest(supabase, req.test_id, req.requested_date!, newTime)
      // A reschedule retains the safe date-shift behaviour above, then applies
      // the selected GTT chapter/topic only to the requested lecture.
      if (result.ok && !isExtra(req) && !isPrepone(req) && !isCancellation(req) && !isTest(req) && req.extra_chapter && req.extra_topic) {
        const { error: contentError } = await supabase
          .from('batch_planners')
          .update({ chapter: req.extra_chapter, topic_name: req.extra_topic })
          .eq('id', req.planner_id)
        if (contentError) result = { ok: false, error: contentError.message }
      }
      if (!result.ok) {
        setReviewingId(null)
        setMessage({ type: 'error', text: result.error ?? 'Could not reschedule the test.' })
        return
      }
    }

    // Apply the change to the planner first, so a request is only marked
    // approved once the change really happened. Cancel / reschedule find the
    // class by batch + subject + date + time (lib/planners), so they still work
    // if the lecture row moved since the request was raised.
    if (!isTest(req) && !isScheduleChange(req) && (req.planner_id || req.schedule_id)) {
      if (isPrepone(req) && !req.extra_chapter) {
        setReviewingId(null); setMessage({ type: 'error', text: 'This prepone request has no chapter.' }); return
      }
      if (isExtra(req) && !req.extra_topic) {
        setReviewingId(null); setMessage({ type: 'error', text: 'This request is missing its topic.' }); return
      }
      const ref = { plannerId: req.planner_id ?? null, scheduleId: req.schedule_id ?? null, date: (req.original_date ?? '').slice(0, 10), startTime: req.original_start_time ?? null }
      let result: { ok: boolean; error?: string }
      if (isExtra(req)) {
        const dur = req.requested_start_time && req.requested_end_time
          ? toMinutes(req.requested_end_time.slice(0, 5)) - toMinutes(req.requested_start_time.slice(0, 5))
          : undefined
        result = req.planner_id
          ? await addExtraLecture(supabase, req.planner_id, req.requested_date!, req.requested_start_time ?? null, dur && dur > 0 ? dur : undefined, { topic_name: req.extra_topic ?? null, chapter: req.extra_chapter ?? null })
          : { ok: false, error: 'This extra-class request has no lecture to copy from.' }
      } else if (isCancellation(req)) {
        const c = await cancelClassAt(supabase, ref)
        result = c
        cancelInfo = c.message ?? ''
      } else if (isPrepone(req)) {
        // Prepone the WHOLE chapter from the faculty's chosen start date: its
        // classes move to the front of the subject's class-dates from there.
        const today = new Date().toISOString().split('T')[0]
        const fromDate = req.requested_date || today
        const { data: lec } = await supabase.from('batch_planners').select('batch_id, subject_id, chapter').eq('id', req.planner_id).maybeSingle<{ batch_id: string; subject_id: string | null; chapter: string }>()
        const chapter = req.extra_chapter || lec?.chapter || ''
        if (!lec?.batch_id || !lec?.subject_id || !chapter) {
          result = { ok: false, error: 'Could not find the chapter to prepone.' }
        } else {
          const r = await preponeChapter(supabase, lec.batch_id, lec.subject_id, chapter, fromDate)
          result = r.ok ? { ok: true } : { ok: false, error: r.error }
        }
      } else {
        // Reschedule = move the class to the chosen slot: re-validated, a one-day
        // timetable slot there, the old date marked "rescheduled" (lib/planners).
        result = !req.requested_date || !req.requested_start_time
          ? { ok: false, error: 'Could not find the requested slot.' }
          : await moveClassAt(supabase, ref, req.requested_date, req.requested_start_time, { topic_name: req.extra_topic ?? null, chapter: req.extra_chapter ?? null })
      }
      if (!result.ok) {
        setReviewingId(null)
        setMessage({ type: 'error', text: result.error ?? 'Could not apply the change.' })
        return
      }
    }

    const { error } = await supabase
      .from('reschedule_requests')
      .update({ status: 'approved', reviewed_by: appUser.id, reviewed_at: new Date().toISOString(), review_notes: reviewNotes || null })
      .eq('id', req.id)

    setReviewingId(null)
    setReviewNotes('')
    if (error) { setMessage({ type: 'error', text: 'Failed to record approval: ' + error.message }); return }
    await notify(supabase, req.requested_by, { type: 'reschedule', title: 'Request approved', body: 'Your request was approved by Central.', link: isBM(req) ? '/batch-manager/classes' : isTest(req) ? '/faculty/tests' : '/faculty/calendar' })
    // A Batch Manager's request: the class's faculty must know too.
    if (isBM(req)) {
      const { data: lec } = req.planner_id ? await supabase.from('batch_planners').select('faculty_id').eq('id', req.planner_id).maybeSingle<{ faculty_id: string | null }>() : { data: null }
      const { data: sl } = !lec && req.schedule_id ? await supabase.from('batch_schedules').select('faculty_id').eq('id', req.schedule_id).maybeSingle<{ faculty_id: string | null }>() : { data: null }
      const facultyId = lec?.faculty_id ?? sl?.faculty_id
      const when = `${fmt(req.original_date)}${req.original_start_time ? ` ${req.original_start_time.slice(0, 5)}` : ''}`
      await notify(supabase, facultyId, { type: 'reschedule', title: isCancellation(req) ? 'Class cancelled' : 'Class rescheduled', body: isCancellation(req) ? `Your class on ${when} is cancelled.` : `Your class on ${when} moves to ${fmt(req.requested_date)}${req.requested_start_time ? ` ${req.requested_start_time.slice(0, 5)}` : ''}.`, link: '/faculty/calendar' })
    }
    setMessage({ type: 'success', text: isTest(req) ? 'Approved — test moved to the new slot.' : isExtra(req) ? 'Approved — extra class added to the faculty calendar.' : isPrepone(req) ? 'Approved — chapter preponed; other chapters slid after it.' : isCancellation(req) ? (cancelInfo || 'Class cancelled.') : isScheduleChange(req) ? 'Approved — now change the weekly timing in Batch Scheduler (it applies from today on).' : 'Approved — class moved to the requested slot.' })
    loadRequests()
  }

  // Cancel request → first show who's free for that slot (optional substitute).
  const refOf = (req: RescheduleRequest) => ({ plannerId: req.planner_id ?? null, scheduleId: req.schedule_id ?? null, date: (req.original_date ?? '').slice(0, 10), startTime: req.original_start_time ?? null })
  async function openCancelReview(req: RescheduleRequest) {
    setCancelReview(req); setFreeFac([]); setNextTopic(new Map()); setRevisionTopic(''); setFreeLoading(true); setMessage(null)
    const info = await classInfoAt(supabase, refOf(req))
    // A substitute only makes sense for a class that is still ahead (today or later).
    if (!info || info.cancelled || !info.centreId || !info.startTime || info.date < new Date().toISOString().slice(0, 10)) { setFreeLoading(false); return }
    const [all, { data: up }] = await Promise.all([
      facultyForSlot(supabase, { centreId: info.centreId, batchId: info.batchId, subjectId: info.subjectId, date: info.date, startTime: info.startTime, durationMinutes: info.durationMinutes, excludeFacultyId: info.facultyId }),
      supabase.from('batch_planners').select('subject_id, chapter, topic_name')
        .eq('batch_id', info.batchId).eq('is_buffer', false).not('status', 'in', '(conducted,cancelled)').gte('planned_date', info.date)
        .order('planned_date').order('start_time').limit(5000),
    ])
    const nt = new Map<string, string>()
    for (const r of (up ?? []) as { subject_id: string | null; chapter: string | null; topic_name: string | null }[]) {
      if (!r.subject_id || nt.has(r.subject_id) || r.chapter === SUB_REVISION_CHAPTER) continue
      nt.set(r.subject_id, [r.chapter, r.topic_name].filter(Boolean).join(' · ') || 'next lecture')
    }
    setNextTopic(nt)
    setFreeFac(all); setFreeLoading(false)
  }

  // Keep the class, just swap in a free substitute faculty (no cancellation).
  async function assignSubstitute(req: RescheduleRequest, facultyId: string, facultyName: string) {
    const reviewNotes = notesOf(req.id)
    setSubBusy(true); setMessage(null)
    const { data: { user } } = await supabase.auth.getUser()
    const appUser = user ? await getAppUser(supabase, user) : null
    if (!appUser) { setSubBusy(false); setMessage({ type: 'error', text: 'Session expired.' }); return }
    const res = await assignSubstituteAt(supabase, refOf(req), facultyId)
    if (!res.ok) { setSubBusy(false); setMessage({ type: 'error', text: 'Could not assign substitute: ' + (res.error ?? '') }); return }
    await supabase.from('reschedule_requests').update({ status: 'approved', reviewed_by: appUser.id, reviewed_at: new Date().toISOString(), review_notes: `${reviewNotes ? reviewNotes + ' · ' : ''}Substitute: ${facultyName}` }).eq('id', req.id)
    await notify(supabase, req.requested_by, { type: 'reschedule', title: 'Cancellation handled', body: `Central kept the class with a substitute (${facultyName}).`, link: isBM(req) ? '/batch-manager/classes' : '/faculty/calendar' })
    await notify(supabase, facultyId, { type: 'planner', title: 'Substitute class assigned to you', body: `You take the class on ${fmt(req.original_date)}${req.original_start_time ? ` at ${req.original_start_time.slice(0, 5)}` : ''} — check your calendar.`, link: '/faculty/calendar' })
    setSubBusy(false); setCancelReview(null); setReviewNotes('')
    setMessage({ type: 'success', text: `Class kept — ${facultyName} assigned as substitute. It shows on the calendar with a Substitute tag.` })
    loadRequests()
  }

  // The substitute teaches THEIR subject's next topic in this slot.
  async function assignOwnSubject(req: RescheduleRequest, facultyId: string, facultyName: string, subj: { id: string; name: string }) {
    const reviewNotes = notesOf(req.id)
    setSubBusy(true); setMessage(null)
    const { data: { user } } = await supabase.auth.getUser()
    const appUser = user ? await getAppUser(supabase, user) : null
    if (!appUser) { setSubBusy(false); setMessage({ type: 'error', text: 'Session expired.' }); return }
    const res = await substituteOwnSubject(supabase, refOf(req), facultyId, subj.id, revisionTopic)
    if (!res.ok) { setSubBusy(false); setMessage({ type: 'error', text: 'Could not assign substitute: ' + (res.error ?? '') }); return }
    await supabase.from('reschedule_requests').update({ status: 'approved', reviewed_by: appUser.id, reviewed_at: new Date().toISOString(), review_notes: `${reviewNotes ? reviewNotes + ' · ' : ''}Substitute: ${facultyName} (own subject ${subj.name}${res.revision ? ' — revision class' : ''})` }).eq('id', req.id)
    const when = `${fmt(req.original_date)}${req.original_start_time ? ` at ${req.original_start_time.slice(0, 5)}` : ''}`
    await notify(supabase, req.requested_by, { type: 'reschedule', title: 'Cancellation handled', body: `Your class on ${when} is cancelled; ${facultyName} takes the slot with ${subj.name}. Your topics moved to your next classes.`, link: isBM(req) ? '/batch-manager/classes' : '/faculty/calendar' })
    await notify(supabase, facultyId, { type: 'planner', title: 'Extra class for you', body: res.revision ? `You take the class on ${when} — a ${subj.name} revision class: ${res.topic}.` : `You take the class on ${when} — your next ${subj.name} topic${res.topic ? `: ${res.topic}` : ''}.`, link: '/faculty/calendar' })
    setSubBusy(false); setCancelReview(null); setReviewNotes('')
    setMessage({ type: 'success', text: res.revision
      ? `Done — ${facultyName} takes this slot with a ${subj.name} revision class (“${res.topic}”). It is in the planner as their lecture and on the calendars; the cancelled subject's topics moved to its next classes.`
      : `Done — ${facultyName} teaches ${subj.name}${res.topic ? ` (“${res.topic}”)` : ''} in this slot; the cancelled subject's topics moved to its next classes.` })
    loadRequests()
  }

  async function rejectRequest(req: RescheduleRequest) {
    const reviewNotes = notesOf(req.id)
    setReviewingId(req.id)
    setMessage(null)
    const { data: { user } } = await supabase.auth.getUser()
    const appUser = user ? await getAppUser(supabase, user) : null
    if (!appUser) { setReviewingId(null); setMessage({ type: 'error', text: 'Session expired.' }); return }

    const { error } = await supabase
      .from('reschedule_requests')
      .update({ status: 'rejected', reviewed_by: appUser.id, reviewed_at: new Date().toISOString(), review_notes: reviewNotes || null })
      .eq('id', req.id)

    setReviewingId(null)
    setReviewNotes('')
    if (error) { setMessage({ type: 'error', text: 'Failed to reject: ' + error.message }); return }
    await notify(supabase, req.requested_by, { type: 'reschedule', title: 'Request rejected', body: reviewNotes ? `Central: ${reviewNotes}` : 'Your request was rejected by Central.', link: isBM(req) ? '/batch-manager/classes' : isTest(req) ? '/faculty/tests' : '/faculty/calendar' })
    setMessage({ type: 'success', text: 'Request rejected.' })
    loadRequests()
  }

  const fmt = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—')

  return (
    <div className="max-w-4xl mx-auto">
      <PageHeader title="Reschedule Requests" description="Approve or reject faculty reschedule and cancellation requests. Approving cascades the change through the planner." />

      {message && <Alert type={message.type === 'info' ? 'info' : message.type}>{message.text}</Alert>}

      <div className="flex gap-2 mb-4">
        {(['pending', 'approved', 'rejected', 'all'] as const).map((f) => (
          <button key={f} onClick={() => setFilter(f)} className={`px-3 py-1.5 rounded-lg text-sm font-medium ${filter === f ? 'bg-violet-500 text-white' : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'}`}>
            {f.charAt(0).toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      {loading ? (
        <p className="text-neutral-400">Loading…</p>
      ) : requests.length === 0 ? (
        <p className="text-neutral-400">No {filter} requests.</p>
      ) : (
        <div className="space-y-3">
          {requests.map((req) => {
            const test = isTest(req)
            const cancel = isCancellation(req)
            const extra = isExtra(req)
            const prepone = isPrepone(req)
            return (
              <Card key={req.id} className="p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-neutral-900">
                        {test
                          ? `${req.test_schedules?.batches?.name || 'Batch'} — ${req.test_schedules?.name || 'Test'}`
                          : `${req.batch_planners?.batches?.name || req.batch_schedules?.batches?.name || 'Batch'} — ${req.batch_planners?.subjects?.name || req.batch_schedules?.subjects?.name || 'Subject'}`}
                      </p>
                      {test && <span className="text-[10px] font-bold uppercase tracking-wider bg-indigo-50 text-indigo-700 px-2 py-0.5 rounded-full">Test</span>}
                      {cancel && <span className="text-[10px] font-bold uppercase tracking-wider bg-red-50 text-red-700 px-2 py-0.5 rounded-full">Cancellation</span>}
                      {extra && <span className="text-[10px] font-bold uppercase tracking-wider bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full">Extra Class</span>}
                      {prepone && <span className="text-[10px] font-bold uppercase tracking-wider bg-sky-50 text-sky-700 px-2 py-0.5 rounded-full">Prepone Chapter</span>}
                    </div>
                    <p className="text-xs text-neutral-500 mt-1">Requested by: {req.app_users?.full_name || 'Unknown'}{isBM(req) && <span className="ml-1.5 text-[10px] font-bold uppercase tracking-wider bg-amber-50 text-amber-700 px-1.5 py-0.5 rounded">Batch Manager</span>}</p>
                    {req.batch_planners?.topic_name && !req.batch_planners.topic_name.startsWith('Class ') && <p className="text-xs text-neutral-500">Topic: {req.batch_planners.topic_name}</p>}
                    <p className="text-xs text-neutral-500 mt-1">
                      {prepone ? (
                        <>Prepone the whole chapter <b>“{req.extra_chapter || req.batch_planners?.chapter || '—'}”</b> to the front of {req.batch_planners?.subjects?.name || 'the subject'}&apos;s upcoming classes.</>
                      ) : cancel ? (
                        <>Cancel lecture on {fmt(req.original_date)}{req.original_start_time && ` at ${req.original_start_time.slice(0, 5)}`}</>
                      ) : extra ? (
                        <>Add an extra class on {fmt(req.requested_date)}{req.requested_start_time && ` at ${req.requested_start_time.slice(0, 5)}`}{req.requested_end_time && `–${req.requested_end_time.slice(0, 5)}`}{req.extra_topic ? ` — “${req.extra_topic}”${req.extra_chapter ? ` (Ch ${req.extra_chapter})` : ''}` : ''}</>
                      ) : (
                        <>Original: {fmt(req.original_date)}{req.original_start_time && ` at ${req.original_start_time.slice(0, 5)}`} → New: {fmt(req.requested_date)}{req.requested_start_time && ` at ${req.requested_start_time.slice(0, 5)}`}</>
                      )}
                    </p>
                    <p className="text-sm text-neutral-700 mt-2"><span className="font-medium">Reason:</span> {req.reason}</p>
                    {req.review_notes && <p className="text-xs text-neutral-500 mt-1"><span className="font-medium">Notes:</span> {req.review_notes}</p>}
                    <p className="text-xs text-neutral-400 mt-2">
                      Status: <span className={`font-medium ${req.status === 'approved' ? 'text-emerald-600' : req.status === 'rejected' ? 'text-red-600' : 'text-amber-600'}`}>{req.status}</span>
                    </p>
                  </div>
                  {req.status === 'pending' && (
                    <div className="w-52 shrink-0">
                      <textarea value={notesFor === req.id ? reviewNotes : ''} onChange={(e) => { if (notesFor !== req.id) setNotesFor(req.id); setReviewNotes(e.target.value) }} placeholder="Notes (optional)" rows={2} className="w-full px-2 py-1 border border-neutral-300 rounded text-xs mb-2" />
                      <div className="flex gap-2">
                        <button onClick={() => (isCancellation(req) ? openCancelReview(req) : approveRequest(req))} disabled={reviewingId === req.id} className="h-8 px-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-neutral-300 text-white text-xs font-semibold rounded-lg">{isCancellation(req) ? 'Review & Approve' : 'Approve'}</button>
                        <button onClick={() => rejectRequest(req)} disabled={reviewingId === req.id} className="h-8 px-3 bg-red-600 hover:bg-red-700 disabled:bg-neutral-300 text-white text-xs font-semibold rounded-lg">Reject</button>
                      </div>
                    </div>
                  )}
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {cancelReview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => !subBusy && setCancelReview(null)}>
          <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl border border-neutral-200 max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-5 border-b border-neutral-100">
              <h3 className="font-bold text-neutral-950">Cancel — assign a substitute?</h3>
              <p className="text-sm text-neutral-500 mt-1">
                {cancelReview.batch_planners?.batches?.name || 'Batch'} — {cancelReview.batch_planners?.subjects?.name || 'Subject'} · {fmt(cancelReview.original_date)}{cancelReview.original_start_time && ` at ${cancelReview.original_start_time.slice(0, 5)}`}
              </p>
              <p className="text-xs text-neutral-400 mt-1">All teachers of this centre and this batch. Free ones can be assigned to <b>keep the slot</b>; busy ones are shown with the reason. Or just cancel it.</p>
            </div>
            <div className="p-4 overflow-y-auto flex-1">
              {freeLoading ? (
                <p className="text-sm text-neutral-400 text-center py-6">Checking who&apos;s free…</p>
              ) : freeFac.length === 0 ? (
                <p className="text-sm text-neutral-500 text-center py-6">No teachers found for this centre / batch. You can still cancel below.</p>
              ) : (
                <div className="space-y-1.5">
                  {freeFac.some((f) => f.free && f.batchSubjects.some((s) => !nextTopic.has(s.id))) && (
                    <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 mb-2">
                      <label className="block text-[11px] font-semibold text-amber-900 mb-1">Revision class — what will they take? (optional)</label>
                      <input value={revisionTopic} onChange={(e) => setRevisionTopic(e.target.value)} placeholder="Revision / doubt class"
                        className="w-full h-8 px-2 border border-amber-200 rounded-md text-xs bg-white focus:outline-none focus:ring-2 focus:ring-amber-300" />
                      <p className="text-[10px] text-amber-800 mt-1">Used when a teacher&apos;s syllabus in this batch is done — the class goes in the planner as their revision lecture.</p>
                    </div>
                  )}
                  {freeFac.map((f) => (
                    <div key={f.id} className={`flex items-center justify-between gap-2 p-2.5 rounded-lg border ${!f.free ? 'bg-neutral-50 border-neutral-200 opacity-70' : f.batchSubjects.length || f.teachesSubject ? 'bg-emerald-50/60 border-emerald-200' : 'bg-white border-neutral-200'}`}>
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-neutral-900 truncate">{f.full_name}</div>
                        <div className="text-[11px] text-neutral-500">
                          {f.free ? 'Free at this slot' : 'Busy at this time'}
                          {f.teachesSubject ? ' · teaches this subject' : ''}
                          {f.batchSubjects.length ? ` · teaches ${f.batchSubjects.map((s) => s.name).join(', ')} in this batch` : ''}
                        </div>
                        {!f.free && f.busy && <div className="text-[10px] text-red-600 mt-0.5 line-clamp-2">{f.busy}</div>}
                      </div>
                      {f.free && (
                        <div className="shrink-0 flex flex-col gap-1 max-w-[220px]">
                          {f.batchSubjects.map((s) => {
                            const nxt = nextTopic.get(s.id)
                            return nxt ? (
                              <button key={s.id} onClick={() => assignOwnSubject(cancelReview, f.id, f.full_name, s)} disabled={subBusy} title={`Next topic: ${nxt}. The cancelled subject's topics move to its next classes.`} className="h-8 px-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-neutral-300 text-white text-xs font-semibold rounded-lg truncate">Own subject ({s.name}) — next topic</button>
                            ) : (
                              <button key={s.id} onClick={() => assignOwnSubject(cancelReview, f.id, f.full_name, s)} disabled={subBusy} title={`${s.name} syllabus is done in this batch — they take a revision class (recorded in the planner as their lecture).`} className="h-8 px-3 bg-amber-500 hover:bg-amber-600 disabled:bg-neutral-300 text-white text-xs font-semibold rounded-lg truncate">Own subject ({s.name}) — revision class</button>
                            )
                          })}
                          <button onClick={() => assignSubstitute(cancelReview, f.id, f.full_name)} disabled={subBusy} title="They teach the same topic in place of the original teacher." className="h-8 px-3 bg-violet-600 hover:bg-violet-700 disabled:bg-neutral-300 text-white text-xs font-semibold rounded-lg">Same topic</button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="p-4 border-t border-neutral-100 flex gap-2">
              <button onClick={() => { const req = cancelReview; setCancelReview(null); if (req) approveRequest(req) }} disabled={subBusy} className="flex-1 h-10 px-4 bg-red-600 hover:bg-red-700 disabled:bg-neutral-300 text-white text-sm font-semibold rounded-lg">Just cancel (no substitute)</button>
              <button onClick={() => setCancelReview(null)} disabled={subBusy} className="h-10 px-4 border border-neutral-300 rounded-lg text-sm font-medium text-neutral-700">Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
