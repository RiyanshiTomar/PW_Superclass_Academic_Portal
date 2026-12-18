'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { rematerialiseLink } from '@/lib/planners'
import { realignBatchPlanner } from '@/lib/realign'
import PlannerTools from '@/components/central/PlannerTools'
import { fetchMaster, type Master } from '@/lib/syllabus'
import { toMinutes, DAYS } from '@/lib/utils'
import { getTestsForBatch, type PlannerTest } from '@/lib/tests'
import { fetchAll } from '@/lib/supabase/fetch-all'
import { Alert, BtnPrimary, BtnSecondary, Card } from '@/components/PortalShell'

type Planner = { id: string; name: string; program_id: string | null }
type Subject = { id: string; name: string; program_id: string | null }
type Faculty = { id: string; full_name: string; email: string }
type LinkLite = { id: string; stage: string; batch_id?: string; batches: { name: string } | { name: string }[] | null }
type Status = 'planned' | 'confirmed' | 'conducted'
type EditRow = {
  key: string
  subject_id: string
  faculty_id: string
  chapter: string       // locked (concept tag)
  topic_name: string    // editable
  planned_date: string
  duration_minutes: number
  status: Status
  db_id?: string          // batch_planners row id — set only in LIVE (batch) mode
  stage?: string          // batch_planners.stage — shown read-only in LIVE mode
  start_time?: string | null   // LIVE mode: the row's inherited slot time
  classroom_id?: string | null // LIVE mode: the row's inherited room
}
// Buffer / empty template rows are preserved untouched (not shown in this board).
type Keep = { subject_id: string | null; faculty_id: string | null; chapter: string; topic_name: string; planned_date: string; start_time: string | null; duration_minutes: number; is_buffer: boolean; status: string }

function batchName(v: LinkLite['batches']): string {
  if (!v) return 'Batch'
  return Array.isArray(v) ? v[0]?.name ?? 'Batch' : v.name ?? 'Batch'
}

const norm = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim().replace(/s$/, '')
const fmtDate = (d: string) => (d ? new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '—')
// Edit Planner shows the COMPLETE planner with its real dates (past + future);
// central marks each class Scheduled / Already-conducted (with its final date).

export default function EditPlanner() {
  const supabase = createClient()
  const keySeq = useRef(0)
  const nextKey = () => `r${keySeq.current++}`

  const [planners, setPlanners] = useState<Planner[]>([])
  const [subjects, setSubjects] = useState<Subject[]>([])
  const [faculty, setFaculty] = useState<Faculty[]>([])
  const [centres, setCentres] = useState<{ id: string; name: string }[]>([])
  const [batchList, setBatchList] = useState<{ id: string; name: string; centre_id: string }[]>([])
  const [plannerLinks, setPlannerLinks] = useState<{ planner_id: string; batch_id: string }[]>([])
  const [filterCentre, setFilterCentre] = useState('')
  const [filterBatch, setFilterBatch] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [rows, setRows] = useState<EditRow[]>([])
  const [keptBuffers, setKeptBuffers] = useState<Keep[]>([])
  const [links, setLinks] = useState<LinkLite[]>([])
  const [loading, setLoading] = useState(true)
  const [selecting, setSelecting] = useState(false)
  const [liveSlotTotal, setLiveSlotTotal] = useState(0) // rows loaded in live mode (incl. buffers)
  const [saving, setSaving] = useState(false)
  const [master, setMaster] = useState<Master | null>(null)
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null)
  const [tests, setTests] = useState<PlannerTest[]>([])  // Tests for the selected batch

  // LIVE (per-batch) mode: when a batch is picked, we edit that batch's
  // materialised planner (batch_planners) — which reflects faculty-approved
  // reschedules / prepones / cancellations — instead of the shared template.
  const [liveLinkId, setLiveLinkId] = useState('')
  const [liveStage, setLiveStage] = useState('')
  const [liveBatchLabel, setLiveBatchLabel] = useState('')
  const [liveHasStatus, setLiveHasStatus] = useState(false)
  const liveOrigIdsRef = useRef<Set<string>>(new Set())
  // IDs the user EXPLICITLY removed (× button) this session — the ONLY rows a
  // live save is ever allowed to delete. A row never leaves the schedule unless
  // it was deliberately removed, so a save can't silently drop anyone's work.
  const removedIdsRef = useRef<Set<string>>(new Set())
  // For safe "+ add row" in live mode: the batch's weekly slots per subject,
  // its date bounds, and the dates/times tests occupy — so a new row lands on a
  // genuinely free class-date (no lecture, no test) and never overlaps.
  // subject → weekday → that weekday's slot segments (timing can change mid-batch)
  const liveSchedRef = useRef<Map<string, Map<number, { start: string; duration: number; classroom: string | null; from: string | null; to: string | null }[]>>>(new Map())
  const liveTestsRef = useRef<Map<string, [number, number][]>>(new Map())
  const liveBoundsRef = useRef<{ start: string; end: string }>({ start: '', end: '' })
  // Buffer slots per subject (sorted by date) — used by liveAddRow to consume
  // the next available buffer when central team adds a new class.
  type LiveBuffer = { id: string; planned_date: string; start_time: string | null; duration_minutes: number; classroom_id: string | null; subject_id: string | null }
  const liveBuffersRef = useRef<LiveBuffer[]>([])
  // Same list as state, so the summary card re-renders when it changes.
  const [liveBuffers, setLiveBuffers] = useState<LiveBuffer[]>([])
  const [addLectureChapter, setAddLectureChapter] = useState('')

  const [activeSubject, setActiveSubject] = useState('')
  const [search, setSearch] = useState('')
  // Column filters (on top of the free-text search) — narrow the board to the
  // rows the team wants to check or edit.
  const [fFaculty, setFFaculty] = useState('')
  const [fStatus, setFStatus] = useState('')
  const [fChapter, setFChapter] = useState('')
  const [fFrom, setFFrom] = useState('')
  const [fTo, setFTo] = useState('')
  const filtersOn = !!(search || fFaculty || fStatus || fChapter || fFrom || fTo)
  const clearFilters = () => { setSearch(''); setFFaculty(''); setFStatus(''); setFChapter(''); setFFrom(''); setFTo('') }
  const [reorderMode, setReorderMode] = useState<'rows' | 'chapters'>('rows')
  const [viewMode, setViewMode] = useState<'chapter' | 'date'>('date')
  const dragKeyRef = useRef<string | null>(null)
  const dragChapterRef = useRef<string | null>(null)
  // "Already conducted" date dialog
  const [conductKey, setConductKey] = useState<string | null>(null)
  const [conductDate, setConductDate] = useState('')

  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [confirmDate, setConfirmDate] = useState('')
  // "Whole chapter conducted" — one past date for every topic of a chapter.
  const [conductChap, setConductChap] = useState<{ subjectId: string; chapter: string } | null>(null)
  const [conductChapDate, setConductChapDate] = useState('')
  const [addChapterOpen, setAddChapterOpen] = useState(false)
  const [addChapterName, setAddChapterName] = useState('')

  const selected = planners.find((p) => p.id === selectedId) ?? null
  const todayISO = new Date().toISOString().split('T')[0]

  const topicOptions = useMemo(() => (master ? Array.from(new Set(master.subjects.flatMap((s) => s.chapters.flatMap((c) => c.topics)))) : []), [master])
  const masterMap = useMemo(() => {
    const m = new Map<string, Map<string, Set<string>>>()
    for (const s of master?.subjects ?? []) {
      const cm = new Map<string, Set<string>>()
      for (const c of s.chapters) cm.set(norm(c.name), new Set(c.topics.map((t) => norm(t))))
      m.set(s.id, cm)
    }
    return m
  }, [master])

  const subjName = (id: string) => (id ? subjects.find((s) => s.id === id)?.name ?? 'Unknown subject' : 'No subject')
  const facName = (id: string) => faculty.find((f) => f.id === id)?.full_name ?? ''

  // Centre → batch → planner filtering (only that batch's planner in the picker).
  const batchesForCentre = useMemo(() => (filterCentre ? batchList.filter((b) => b.centre_id === filterCentre) : batchList), [batchList, filterCentre])
  const centreOfBatch = useMemo(() => new Map(batchList.map((b) => [b.id, b.centre_id])), [batchList])
  const batchesByPlanner = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const l of plannerLinks) { if (!m.has(l.planner_id)) m.set(l.planner_id, new Set()); m.get(l.planner_id)!.add(l.batch_id) }
    return m
  }, [plannerLinks])
  const plannersShown = useMemo(() => planners.filter((p) => {
    const bs = batchesByPlanner.get(p.id) ?? new Set<string>()
    if (filterBatch) return bs.has(filterBatch)
    if (filterCentre) return Array.from(bs).some((bid) => centreOfBatch.get(bid) === filterCentre)
    return true
  }), [planners, batchesByPlanner, filterBatch, filterCentre, centreOfBatch])

  useEffect(() => {
    async function load() {
      setLoading(true)
      const [planRes, subjRes, facRes, centRes, batchRes, linkRes] = await Promise.all([
        supabase.from('planners').select('id, name, program_id').order('created_at', { ascending: false }),
        supabase.from('subjects').select('id, name, program_id').order('name'),
        supabase.rpc('list_active_faculty', { p_centre_id: null }),
        supabase.from('centres').select('id, name').order('name'),
        supabase.from('batches').select('id, name, centre_id').neq('status', 'Merged').order('name'),
        supabase.from('batch_planner_links').select('planner_id, batch_id'),
      ])
      if (planRes.data) setPlanners(planRes.data as Planner[])
      if (subjRes.data) setSubjects(subjRes.data as Subject[])
      if (facRes.data) setFaculty(Array.from(new Map((facRes.data as Faculty[]).map((f) => [f.id, f])).values()) as Faculty[])
      if (centRes.data) setCentres(centRes.data as { id: string; name: string }[])
      if (batchRes.data) setBatchList(batchRes.data as { id: string; name: string; centre_id: string }[])
      if (linkRes.data) setPlannerLinks(linkRes.data as { planner_id: string; batch_id: string }[])
      setLoading(false)
    }
    load()
  }, [])

  const selectPlanner = async (id: string) => {
    setSelectedId(id); setMessage(null); setSearch(''); setRows([]); setLiveSlotTotal(0)
    if (!id) { setKeptBuffers([]); setLinks([]); setMaster(null); setActiveSubject(''); setLiveLinkId(''); setLiveStage(''); setLiveBatchLabel(''); return }
    setSelecting(true)
    try {
      const prog = planners.find((p) => p.id === id)?.program_id ?? null
      fetchMaster(supabase, prog ?? '').then(setMaster)
      const linkRes = await supabase.from('batch_planner_links').select('id, stage, batch_id, batches(name)').eq('planner_id', id)
      const linksData = (linkRes.data ?? []) as unknown as LinkLite[]
      setLinks(linksData)

      // If a specific batch is chosen and this planner is linked to it → LIVE mode.
      const liveLink = filterBatch ? linksData.find((l) => l.batch_id === filterBatch) : undefined
      if (liveLink) {
        setLiveLinkId(liveLink.id); setLiveStage(liveLink.stage); setLiveBatchLabel(batchName(liveLink.batches))
        await loadLiveRows(liveLink.id)
      } else {
        setLiveLinkId(''); setLiveStage(''); setLiveBatchLabel('')
        await loadTemplateRows(id)
      }
    } finally {
      setSelecting(false)
    }
  }

  // Paginate a select, falling back to a column set without `status` if absent.
  type PgRes = { data: unknown[] | null; error: { message: string } | null }
  const paginate = async (table: string, cols: string, colsNoStatus: string, plannerCol: string, plannerVal: string): Promise<{ rows: Record<string, unknown>[]; hasStatus: boolean; error?: string }> => {
    let useCols = cols
    let hasStatus = true
    const out: Record<string, unknown>[] = []
    const fetchPage = (c: string, from: number) => supabase.from(table).select(c).eq(plannerCol, plannerVal).order('planned_date', { ascending: true }).range(from, from + 999) as unknown as Promise<PgRes>
    for (let from = 0; from < 20000; from += 1000) {
      let res = await fetchPage(useCols, from)
      if (res.error && useCols === cols) { useCols = colsNoStatus; hasStatus = false; res = await fetchPage(colsNoStatus, from) }
      if (res.error) { if (from === 0) return { rows: [], hasStatus: false, error: res.error.message }; break }
      const chunk = (res.data ?? []) as Record<string, unknown>[]
      out.push(...chunk)
      if (chunk.length < 1000) break
    }
    return { rows: out, hasStatus }
  }

  // TEMPLATE mode — the shared blueprint (planner_lectures).
  const loadTemplateRows = async (id: string) => {
    const { rows: lecData, error } = await paginate('planner_lectures', 'subject_id, faculty_id, chapter, topic_name, planned_date, duration_minutes, is_buffer, status', 'subject_id, faculty_id, chapter, topic_name, planned_date, duration_minutes, is_buffer', 'planner_id', id)
    if (error) { setMessage({ type: 'error', text: `Could not load the planner: ${error}` }); return }
    const real: EditRow[] = []
    const buffers: Keep[] = []
    for (const l of lecData) {
      const chapter = (l.chapter as string) ?? ''
      const topic = (l.topic_name as string) ?? ''
      if (chapter.trim() && topic.trim()) {
        real.push({
          key: nextKey(),
          subject_id: (l.subject_id as string) ?? '',
          faculty_id: (l.faculty_id as string) ?? '',
          chapter, topic_name: topic,
          planned_date: (l.planned_date as string) ?? '',
          duration_minutes: (l.duration_minutes as number) ?? 60,
          status: (['planned', 'confirmed', 'conducted'].includes(l.status as string) ? l.status : 'planned') as Status,
        })
      } else {
        buffers.push({ subject_id: (l.subject_id as string) ?? null, faculty_id: (l.faculty_id as string) ?? null, chapter, topic_name: topic, planned_date: (l.planned_date as string) ?? '', start_time: null, duration_minutes: (l.duration_minutes as number) ?? 60, is_buffer: (l.is_buffer as boolean) ?? true, status: (l.status as string) ?? 'planned' })
      }
    }
    liveOrigIdsRef.current = new Set()
    setRows(real); setKeptBuffers(buffers)
    setActiveSubject(real[0]?.subject_id ?? '')
  }

  // LIVE mode — this batch's materialised planner (batch_planners), which
  // already reflects faculty-approved reschedules / prepones / cancellations.
  const loadLiveRows = async (linkId: string) => {
    const { rows: lecData, hasStatus, error } = await paginate('batch_planners', 'id, subject_id, faculty_id, chapter, topic_name, planned_date, start_time, duration_minutes, is_buffer, classroom_id, stage, status', 'id, subject_id, faculty_id, chapter, topic_name, planned_date, start_time, duration_minutes, is_buffer, classroom_id, stage', 'link_id', linkId)
    if (error) { setMessage({ type: 'error', text: `Could not load the batch schedule: ${error}` }); return }
    setLiveHasStatus(hasStatus)
    setLiveSlotTotal(lecData.length)
    const real: EditRow[] = []
    const origIds = new Set<string>()
    for (const l of lecData) {
      const date = (l.planned_date as string) ?? ''
      const chapter = (l.chapter as string) ?? ''
      const topic = (l.topic_name as string) ?? ''
      const isBuffer = (l.is_buffer as boolean) ?? false
      // Buffers stay untouched in the DB (we never load them for edit, so a
      // per-row save can't disturb them).
      // Cancelled classes are history, not editable lectures.
      if (isBuffer || !chapter.trim() || l.status === 'cancelled') continue
      const id = l.id as string
      origIds.add(id)
      // Each row keeps its OWN inherited time/room (two subjects can share a
      // date at different times — so the slot lives on the row, not the date).
      real.push({
        key: nextKey(), db_id: id,
        subject_id: (l.subject_id as string) ?? '',
        faculty_id: (l.faculty_id as string) ?? '',
        chapter, topic_name: topic,
        planned_date: date,
        duration_minutes: (l.duration_minutes as number) ?? 60,
        // If the table has an explicit status column, use it and do not infer
        // Conducted from the date. If the column is absent, fall back to date
        // inference so older schemas still show past-history as conducted.
        status: (hasStatus
          ? (['planned', 'confirmed', 'conducted'].includes(l.status as string) ? l.status : 'planned')
          : ((date && date < todayISO) ? 'conducted' : 'planned')) as Status,
        stage: (l.stage as string) ?? '',
        start_time: (l.start_time as string) ?? null,
        classroom_id: (l.classroom_id as string) ?? null,
      })
    }
    liveOrigIdsRef.current = origIds
    removedIdsRef.current = new Set()

    // Extra context for safe "+ add row": weekly slots per subject, test-busy
    // dates, and the batch's date bounds.
    const [schedRes, testRes, batchRes] = await Promise.all([
      supabase.from('batch_schedules').select('subject_id, day_of_week, start_time, end_time, classroom_id, effective_from, effective_to').eq('batch_id', filterBatch),
      // Own + multi-batch tests; a cancelled test frees its slot.
      getTestsForBatch(supabase, filterBatch),
      supabase.from('batches').select('start_date, end_date').eq('id', filterBatch).single<{ start_date: string; end_date: string }>(),
    ])
    const sched = new Map<string, Map<number, { start: string; duration: number; classroom: string | null; from: string | null; to: string | null }[]>>()
    for (const s of (schedRes.data ?? []) as { subject_id: string | null; day_of_week: number; start_time: string; end_time: string; classroom_id: string | null; effective_from: string | null; effective_to: string | null }[]) {
      if (!s.subject_id) continue
      if (!sched.has(s.subject_id)) sched.set(s.subject_id, new Map())
      const m = sched.get(s.subject_id)!
      const segs = m.get(s.day_of_week) ?? []
      segs.push({ start: s.start_time.slice(0, 5), duration: toMinutes(s.end_time.slice(0, 5)) - toMinutes(s.start_time.slice(0, 5)), classroom: s.classroom_id ?? null, from: s.effective_from ?? null, to: s.effective_to ?? null })
      m.set(s.day_of_week, segs)
    }
    const testsByDate = new Map<string, [number, number][]>()
    for (const t of testRes) {
      if (t.stage === 'Cancelled' || !t.start_time) continue
      const ts = toMinutes(t.start_time.slice(0, 5)); const arr = testsByDate.get(t.test_date) ?? []
      arr.push([ts, ts + t.duration_minutes]); testsByDate.set(t.test_date, arr)
    }
    liveSchedRef.current = sched
    liveTestsRef.current = testsByDate
    liveBoundsRef.current = { start: batchRes.data?.start_date ?? todayISO, end: batchRes.data?.end_date ?? todayISO }

    // Load tests for this batch
    setTests(testRes)

    // Load buffer slots for this batch — sorted by date so liveAddRow always
    // picks the nearest future buffer first.
    const { data: bufferData } = await fetchAll<LiveBuffer>((from, to) => supabase
      .from('batch_planners')
      .select('id, subject_id, planned_date, start_time, duration_minutes, classroom_id')
      .eq('link_id', linkId)
      .eq('is_buffer', true)
      .gte('planned_date', todayISO)
      .order('planned_date', { ascending: true }).order('id')
      .range(from, to))
    liveBuffersRef.current = bufferData
    setLiveBuffers(bufferData)

    setRows(real); setKeptBuffers([])
    setActiveSubject(real[0]?.subject_id ?? '')
  }


  // Subjects present in the planner (tabs).
  const subjectTabs = useMemo(() => {
    const ids = Array.from(new Set(rows.map((r) => r.subject_id)))
    return ids.map((id) => ({ id, name: subjName(id) })).sort((a, b) => a.name.localeCompare(b.name))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, subjects])

  useEffect(() => {
    if (subjectTabs.length && !subjectTabs.some((t) => t.id === activeSubject)) setActiveSubject(subjectTabs[0].id)
  }, [subjectTabs, activeSubject])

  // After-today summary for the active subject.
  const summary = useMemo(() => {
    const left = rows.filter((r) => r.subject_id === activeSubject && r.status !== 'conducted' && r.planned_date >= todayISO)
    const mins = left.reduce((a, r) => a + (r.duration_minutes || 60), 0)
    const done = rows.filter((r) => r.subject_id === activeSubject && r.status === 'conducted').length
    // Free buffer slots of this subject from today to the batch end date (a
    // buffer already taken by a row on the board doesn't count).
    const taken = new Set(rows.map((r) => r.db_id).filter(Boolean))
    const end = liveBoundsRef.current.end
    const free = liveBuffers.filter((b) => b.subject_id === activeSubject && !taken.has(b.id) && b.planned_date >= todayISO && (!end || b.planned_date <= end))
    return { lecturesLeft: left.length, hoursLeft: mins / 60, conducted: done, buffersLeft: free.length, nextBuffer: free[0]?.planned_date ?? null, endDate: end || null, free }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, activeSubject, liveBuffers])

  // Rows for the active subject, filtered by search (teacher / topic / chapter),
  // grouped by chapter; chapters ordered by their earliest date, rows by date.
  // Tests are shown inline with lectures on their scheduled dates.
  const rowMatches = (r: EditRow) => {
    if (r.subject_id !== activeSubject) return false
    const q = search.toLowerCase().trim()
    if (q && !(facName(r.faculty_id).toLowerCase().includes(q) || r.topic_name.toLowerCase().includes(q) || r.chapter.toLowerCase().includes(q))) return false
    if (fFaculty && (fFaculty === '__none' ? !!r.faculty_id : r.faculty_id !== fFaculty)) return false
    if (fStatus && r.status !== fStatus) return false
    if (fChapter && r.chapter !== fChapter) return false
    if (fFrom && r.planned_date < fFrom) return false
    if (fTo && r.planned_date > fTo) return false
    return true
  }
  // A test belongs on this subject's board when it is Full, or when the active
  // subject is its own subject or one of its chapters' (multi-subject Part tests).
  const testOnBoard = (t: PlannerTest) => {
    if (!liveLinkId) return false
    if (t.stage === 'Cancelled') return false
    if (fFrom && t.test_date < fFrom) return false
    if (fTo && t.test_date > fTo) return false
    if (t.part_type === 'Full') return true
    return t.subject_id === activeSubject || t.chapters.some((c) => c.subject_id === activeSubject)
  }

  // A test's syllabus for this board: its chapters in the active subject (all
  // chapters for a Full test), or "Full syllabus" when none are tagged.
  const testSyllabus = (t: PlannerTest) => {
    const mine = t.chapters.filter((c) => !c.subject_id || c.subject_id === activeSubject || t.part_type === 'Full')
    if (mine.length) return mine.map((c) => c.name).join(', ')
    return t.part_type === 'Full' ? 'Full syllabus' : ''
  }

  const chapterGroups = useMemo(() => {
    const list = rows.filter(rowMatches)
    
    const relevantTests = tests.filter(testOnBoard)
    
    const byChap = new Map<string, EditRow[]>()
    for (const r of list) { if (!byChap.has(r.chapter)) byChap.set(r.chapter, []); byChap.get(r.chapter)!.push(r) }
    const groups = Array.from(byChap.entries()).map(([chapter, rs]) => ({ chapter, rows: [...rs].sort((a, b) => a.planned_date.localeCompare(b.planned_date)) }))
    groups.sort((a, b) => (a.rows[0]?.planned_date ?? '').localeCompare(b.rows[0]?.planned_date ?? ''))
    
    return { groups, tests: relevantTests }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, activeSubject, search, faculty, tests, liveLinkId, fFaculty, fStatus, fChapter, fFrom, fTo])

  // Flat date-wise view: all rows + tests for the active subject sorted by date
  const dateSortedRows = useMemo(() => {
    const lectures = rows
      .filter(rowMatches)
      .sort((a, b) => a.planned_date.localeCompare(b.planned_date) || (a.start_time ?? '').localeCompare(b.start_time ?? ''))
    // Relevant tests for date view (same filter as chapterGroups)
    // Tests are hidden while a row-only filter (faculty/status/chapter/search) is on.
    const rowOnly = !!(search || fFaculty || fStatus || fChapter)
    const relevantTests = rowOnly ? [] : tests.filter(testOnBoard)
    return { lectures, tests: relevantTests }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, activeSubject, search, faculty, tests, liveLinkId, fFaculty, fStatus, fChapter, fFrom, fTo])

  // Options for the filter dropdowns (active subject only).
  const filterOptions = useMemo(() => {
    const subjRows = rows.filter((r) => r.subject_id === activeSubject)
    const chapters = Array.from(new Set(subjRows.map((r) => r.chapter).filter(Boolean)))
    const facIds = Array.from(new Set(rows.map((r) => r.faculty_id).filter(Boolean)))
    return {
      chapters,
      faculty: facIds.map((id) => ({ id, name: facName(id) || 'Unknown' })).sort((a, b) => a.name.localeCompare(b.name)),
      hasUnassigned: subjRows.some((r) => !r.faculty_id),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, activeSubject, faculty])
  const availableChaptersToAdd = useMemo(() => {
    const subj = master?.subjects.find((s) => s.id === activeSubject)
    if (!subj) return []
    const used = new Set(rows.filter((r) => r.subject_id === activeSubject).map((r) => norm(r.chapter)))
    return subj.chapters.map((c) => c.name).filter((name) => !used.has(norm(name)))
  }, [master, activeSubject, rows])

  // Re-assign the subject's upcoming (non-conducted) dates in ascending order to
  // the rows in their current array order — so date always follows position.
  // Re-assign the subject's upcoming (non-conducted) dates in ascending order to
  // the rows in their current array order — so date follows drag position. SAFE:
  // only PERMUTES the existing dates (never invents new far-future dates, which
  // used to scramble the plan). If a row has no slot (after Add), it reuses the
  // last existing date (a harmless duplicate) rather than drifting by a month.
  const relayer = (all: EditRow[], subjectId: string): EditRow[] => {
    const upcoming = all.filter((r) => r.subject_id === subjectId && r.status !== 'conducted')
    const slots = upcoming.map((r) => r.planned_date).filter(Boolean).sort()
    while (slots.length < upcoming.length) slots.push(slots[slots.length - 1] || todayISO)
    let i = 0
    const dateByKey = new Map<string, string>()
    for (const r of upcoming) { dateByKey.set(r.key, slots[i] ?? todayISO); i++ }
    return all.map((r) => (dateByKey.has(r.key) ? withLiveSlot({ ...r, planned_date: dateByKey.get(r.key)! }) : r))
  }

  const updateRow = (key: string, patch: Partial<EditRow>) => setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)))

  const addRowToChapter = (subjectId: string, chapter: string) => {
    setRows((prev) => {
      const sample = prev.find((r) => r.subject_id === subjectId && r.chapter === chapter)
      // New row takes the chapter's last date (or the subject's last) — a harmless
      // duplicate that sorts adjacent. NO month-gap invention (that scrambled plans).
      const chapDates = prev.filter((r) => r.subject_id === subjectId && r.chapter === chapter).map((r) => r.planned_date).filter(Boolean).sort()
      const upDates = prev.filter((r) => r.subject_id === subjectId && r.status !== 'conducted').map((r) => r.planned_date).filter(Boolean).sort()
      const newDate = chapDates[chapDates.length - 1] || upDates[upDates.length - 1] || todayISO
      const newRow: EditRow = { key: nextKey(), subject_id: subjectId, faculty_id: sample?.faculty_id ?? '', chapter, topic_name: '', planned_date: newDate, duration_minutes: sample?.duration_minutes ?? 60, status: 'planned' }
      // insert after the chapter's last row (no re-shuffle of other dates)
      let idx = -1
      prev.forEach((r, i) => { if (r.subject_id === subjectId && r.chapter === chapter) idx = i })
      const next = [...prev]
      next.splice(idx + 1, 0, newRow)
      return next
    })
  }

  // LIVE mode add: convert the NEXT available buffer slot for this subject into
  // a real lecture. If no pre-existing buffer is found (incomplete materialisation),
  // we auto-generate one from the batch schedule on the fly — so +Add Row
  // NEVER fails as long as the subject has a weekly slot and the batch hasn't ended.
  const liveAddRow = async (subjectId: string, chapter: string) => {
    const allBuffers = liveBuffersRef.current
    const usedBufferIds = new Set(rows.filter((r) => r.db_id && r.status !== 'conducted').map((r) => r.db_id!))
    const usedDates = new Set(rows.filter((r) => r.subject_id === subjectId).map((r) => r.planned_date))

    const subjectBuffer = allBuffers.find(
      (b) => b.subject_id === subjectId && !usedBufferIds.has(b.id)
    )
    let anyBuffer = subjectBuffer ?? allBuffers.find(
      (b) => (!b.subject_id || b.subject_id === subjectId) && !usedBufferIds.has(b.id)
    )

    // ── Fallback: no buffer found → generate one from batch_schedules ──────
    // This handles incomplete materialisation (some subjects got fewer rows than
    // the schedule implies). Walk future dates, find the next free slot for this
    // subject, insert a buffer row into batch_planners, reload the buffer ref.
    if (!anyBuffer) {
      const sched = liveSchedRef.current.get(subjectId)
      if (!sched || sched.size === 0) {
        setMessage({ type: 'info', text: `${subjName(subjectId)} has no weekly schedule slot — add one in Batch Scheduler first.` })
        return
      }
      const from = liveBoundsRef.current.start > todayISO ? liveBoundsRef.current.start : todayISO
      const batchEndDate = liveBoundsRef.current.end
      // Never search beyond the batch's end date
      const searchEnd = new Date((batchEndDate && batchEndDate > from ? batchEndDate : from) + 'T12:00:00')
      const d = new Date(from + 'T12:00:00')
      let newDate = '', newSlot: { start: string; duration: number; classroom: string | null } | null = null
      while (d <= searchEnd) {
        const dateStr = d.toISOString().split('T')[0]
        const slot = liveSlotFor(subjectId, dateStr)
        if (slot && !usedDates.has(dateStr)) { newDate = dateStr; newSlot = slot; break }
        d.setDate(d.getDate() + 1)
      }
      if (!newDate || !newSlot) {
        setMessage({ type: 'info', text: `No free class date found for ${subjName(subjectId)} within the batch window.` })
        return
      }
      // Get faculty from an existing row for this subject
      const facultyIdForSlot = rows.find((r) => r.subject_id === subjectId && r.faculty_id)?.faculty_id ?? ''
      // Insert a real buffer row into DB
      const { data: inserted, error: insErr } = await supabase
        .from('batch_planners')
        .insert({
          batch_id: filterBatch,
          link_id: liveLinkId,
          subject_id: subjectId,
          faculty_id: facultyIdForSlot || null,
          planned_date: newDate,
          start_time: newSlot.start,
          duration_minutes: newSlot.duration,
          classroom_id: newSlot.classroom,
          is_buffer: true,
          stage: liveStage || 'Draft',
          chapter: '',
          topic_name: '',
        })
        .select('id, subject_id, planned_date, start_time, duration_minutes, classroom_id')
        .single()
      if (insErr || !inserted) {
        setMessage({ type: 'error', text: `Could not create a slot: ${insErr?.message ?? 'unknown error'}` })
        return
      }
      // Add to ref so save logic knows it was a buffer
      liveBuffersRef.current = [...liveBuffersRef.current, inserted as LiveBuffer]
      setLiveBuffers(liveBuffersRef.current)
      anyBuffer = inserted as LiveBuffer
    }

    // Convert the buffer slot into a new real lecture row.
    setRows((prev) => {
      const sample = prev.find((r) => r.subject_id === subjectId && r.chapter === chapter)
      const newRow: EditRow = {
        key: nextKey(),
        db_id: anyBuffer!.id,
        subject_id: subjectId,
        faculty_id: sample?.faculty_id ?? '',
        chapter,
        topic_name: '',
        planned_date: anyBuffer!.planned_date,
        duration_minutes: anyBuffer.duration_minutes || sample?.duration_minutes || 60,
        status: 'planned',
        start_time: anyBuffer.start_time,
        classroom_id: anyBuffer.classroom_id,
      }
      // Insert after the chapter's last row so the chapter stays grouped.
      let idx = -1
      prev.forEach((r, i) => { if (r.subject_id === subjectId && r.chapter === chapter) idx = i })
      const next = [...prev]
      next.splice(idx + 1, 0, newRow)
      return next
    })

    setMessage({
      type: 'success',
      text: `Added a class on ${fmtDate(anyBuffer.planned_date)}${anyBuffer.start_time ? ` at ${anyBuffer.start_time.slice(0, 5)}` : ''} — buffer slot converted to a real lecture.`,
    })
  }
  // Adds a brand-new chapter to the active subject, sourced ONLY from Concept
  // Tags — reuses the exact same row-creation path as an existing chapter's
  // "+ add row" (liveAddRow / addRowToChapter), so save, faculty-send, and
  // everything else works identically — nothing new to break.
  const addChapter = () => {
    const chapter = addChapterName.trim()
    if (!chapter) return
    if (liveLinkId) void liveAddRow(activeSubject, chapter)
    else addRowToChapter(activeSubject, chapter)
    setAddChapterOpen(false); setAddChapterName('')
  }

  const removeRow = (key: string) => setRows((prev) => {
    const r = prev.find((x) => x.key === key)
    if (r?.db_id) removedIdsRef.current.add(r.db_id) // only an explicit × can delete a live row
    return prev.filter((x) => x.key !== key)
  })

  const setStatus = (key: string, status: Status) => {
    if (status === 'conducted') {
      const r = rows.find((x) => x.key === key)
      setConductKey(key); setConductDate(r?.planned_date && r.planned_date <= todayISO ? r.planned_date : todayISO)
      return
    }
    if (status === 'confirmed') {
      const r = rows.find((x) => x.key === key)
      setConfirmKey(key); setConfirmDate(r?.planned_date ?? todayISO)
      return
    }
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, status } : r)))
  }

  // The subject's weekly slot that is actually running on `date` (its segment).
  const liveSlotFor = (subjectId: string, date: string) =>
    (liveSchedRef.current.get(subjectId)?.get(new Date(date + 'T12:00:00').getDay()) ?? [])
      .find((g) => (!g.from || date >= g.from) && (!g.to || date <= g.to)) ?? null

  // Validate a live (batch) date for a row. Past/conducted dates are history and
  // are never blocked. For TODAY ONWARDS the date must have a weekly slot for the
  // subject AND be free of every other upcoming class and every test — so a live
  // edit can never create an overlap.
  // The subject's timetable from the Batch Scheduler, as readable lines:
  // "Tue, Thu · 17:05–18:05 · 18 May 2026 → 30 Apr 2027" (one per segment).
  const scheduleLines = (subjectId: string): string[] => {
    const byDow = liveSchedRef.current.get(subjectId)
    if (!byDow) return []
    const groups = new Map<string, number[]>()
    for (const [dow, segs] of byDow) {
      for (const g of segs) {
        const k = `${g.start}|${g.duration}|${g.from ?? ''}|${g.to ?? ''}`
        groups.set(k, [...(groups.get(k) ?? []), dow])
      }
    }
    const b = liveBoundsRef.current
    const short = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
    return Array.from(groups.entries())
      .sort(([a], [z]) => a.split('|')[2].localeCompare(z.split('|')[2]))
      .map(([k, dows]) => {
        const [start, dur, from, to] = k.split('|')
        const end = (() => { const m = toMinutes(start) + Number(dur); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` })()
        const days = [...new Set(dows)].sort((x, y) => ((x + 6) % 7) - ((y + 6) % 7)).map((d) => DAYS[d]).join(', ')
        return `${days} · ${start}–${end} · ${short(from || b.start)} → ${short(to || b.end)}`
      })
  }

  // First date on/after `from` (up to the batch end) that has this subject's class.
  const nextClassDate = (subjectId: string, from: string): string | null => {
    const end = liveBoundsRef.current.end
    const d = new Date(from + 'T12:00:00')
    for (let i = 0; i < 400; i++) {
      const ds = d.toISOString().split('T')[0]
      if (end && ds > end) return null
      if (liveSlotFor(subjectId, ds)) return ds
      d.setDate(d.getDate() + 1)
    }
    return null
  }

  // Why an upcoming lecture is not on a scheduled class (or null if it is).
  // Such lectures don't show in the Calendar or the Daily Lecture Audit until
  // they are moved onto a class date of their subject.
  const offSchedule = (r: EditRow): string | null => {
    if (!liveLinkId || r.status === 'conducted' || r.planned_date < todayISO) return null
    if (!r.subject_id) return 'No subject — its subject was deleted'
    const end = liveBoundsRef.current.end
    if (end && r.planned_date > end) return `After the batch end date (${fmtDate(end)})`
    const slot = liveSlotFor(r.subject_id, r.planned_date)
    if (!slot) return `No ${subjName(r.subject_id)} class on ${DAYS[new Date(r.planned_date + 'T12:00:00').getDay()]} in the Batch Scheduler`
    if (r.start_time && r.start_time.slice(0, 5) !== slot.start) return `Time ${r.start_time.slice(0, 5)} differs from the schedule (${slot.start})`
    return null
  }
  const offCountBySubject = (() => {
    const m = new Map<string, number>()
    for (const r of rows) if (offSchedule(r)) m.set(r.subject_id, (m.get(r.subject_id) ?? 0) + 1)
    return m
  })()
  const offTotal = Array.from(offCountBySubject.values()).reduce((a, b) => a + b, 0)

  const resolveLiveSlot = (subjectId: string, date: string, selfKey?: string): { ok: boolean; error?: string; clashKey?: string; slot?: { start: string; duration: number; classroom: string | null } } => {
    if (!liveLinkId) return { ok: true }
    if (date < todayISO) return { ok: true } // past = already conducted → allowed as-is
    const weekly = liveSlotFor(subjectId, date)
    if (!weekly) {
      const lines = scheduleLines(subjectId)
      const next = nextClassDate(subjectId, date)
      return { ok: false, error: `${subjName(subjectId)} has no class on ${fmtDate(date)}. As per the Batch Scheduler it runs only on: ${lines.length ? lines.join('; ') : 'no days yet'}.${next ? ` Next ${subjName(subjectId)} class date: ${fmtDate(next)}.` : ' No class date is left before the batch end.'} To use another day, change the schedule in Batch Scheduler first.` }
    }
    const s = toMinutes(weekly.start), e = s + weekly.duration
    // Another upcoming class of THIS batch at the same date/time?
    for (const or of rows) {
      if (or.key === selfKey || or.planned_date !== date || or.status === 'conducted') continue
      if (!or.start_time) continue
      // Two classes of the batch in DIFFERENT halls at once is allowed (the
      // batch is split into groups); only the same hall clashes.
      if (weekly.classroom && or.classroom_id && or.classroom_id !== weekly.classroom) continue
      const os = toMinutes(or.start_time.slice(0, 5))
      if (s < os + (or.duration_minutes || 60) && e > os) {
        return { ok: false, clashKey: or.key, error: `Clashes with ${subjName(or.subject_id)} “${or.topic_name || 'class'}” already at that time on ${fmtDate(date)}.` }
      }
    }
    // A test that day at the same time?
    if ((liveTestsRef.current.get(date) ?? []).some(([ts, te]) => s < te && e > ts)) {
      return { ok: false, error: `A test is scheduled at that time on ${fmtDate(date)} — pick another slot.` }
    }
    return { ok: true, slot: weekly }
  }

  // After a live reorder a row can sit on a new date — re-inherit that date's
  // weekly slot (two weekday slots of one subject can differ in time/room).
  const withLiveSlot = (r: EditRow): EditRow => {
    if (!liveLinkId || r.status === 'conducted' || r.planned_date < todayISO) return r
    const slot = liveSlotFor(r.subject_id, r.planned_date)
    return slot ? { ...r, start_time: slot.start, classroom_id: slot.classroom, duration_minutes: slot.duration } : r
  }

  const applyConducted = () => {
    if (!conductKey || !conductDate) return
    // Conducted = already-happened history: it's logged as-is, never overlap-checked.
    setRows((prev) => prev.map((row) => (row.key === conductKey ? { ...row, status: 'conducted' as Status, planned_date: conductDate, stage: 'Confirmed' } : row)))
    setConductKey(null); setConductDate('')
  }

  // Mark an ENTIRE chapter conducted on one past date — every topic of that
  // chapter gets the same date + 'conducted' status.
  const applyChapterConducted = () => {
    if (!conductChap || !conductChapDate) return
    if (conductChapDate > todayISO) { setMessage({ type: 'error', text: 'A conducted date must be today or in the past.' }); return }
    setRows((prev) => prev.map((row) => (row.subject_id === conductChap.subjectId && row.chapter === conductChap.chapter
      ? { ...row, status: 'conducted' as Status, planned_date: conductChapDate, stage: 'Confirmed' }
      : row)))
    setConductChap(null); setConductChapDate('')
  }

  const applyConfirmed = () => {
    if (!confirmKey || !confirmDate) return
    const r = rows.find((x) => x.key === confirmKey)
    const check = resolveLiveSlot(r?.subject_id ?? '', confirmDate, confirmKey)
    if (!check.ok) { setMessage({ type: 'error', text: check.error ?? 'That date conflicts with an existing class.' }); return }
    setRows((prev) => prev.map((row) => (row.key === confirmKey
      ? { ...row, status: 'confirmed' as Status, stage: 'Faculty Assigned', planned_date: confirmDate, ...(check.slot ? { start_time: check.slot.start, classroom_id: check.slot.classroom, duration_minutes: check.slot.duration } : {}) }
      : row)))
    setConfirmKey(null); setConfirmDate('')
  }

  // --- Drag reorder ---
  const onRowDrop = (targetKey: string) => {
    const dragKey = dragKeyRef.current
    dragKeyRef.current = null
    if (!dragKey || dragKey === targetKey) return
    setRows((prev) => {
      const drag = prev.find((r) => r.key === dragKey)
      const target = prev.find((r) => r.key === targetKey)
      if (!drag || !target || drag.subject_id !== target.subject_id || drag.chapter !== target.chapter || drag.status === 'conducted' || target.status === 'conducted') return prev
      // Reorder ONLY within this chapter's non-conducted rows, and permute their
      // OWN dates onto the new order (never touches other chapters/subjects, never
      // invents dates). This is the safe replacement for the old subject-wide relayer.
      const chapRows = prev.filter((r) => r.subject_id === drag.subject_id && r.chapter === drag.chapter && r.status !== 'conducted').sort((a, b) => a.planned_date.localeCompare(b.planned_date))
      const order = chapRows.map((r) => r.key).filter((k) => k !== dragKey)
      const ti = order.indexOf(targetKey)
      order.splice(ti < 0 ? order.length : ti, 0, dragKey)
      const dates = chapRows.map((r) => r.planned_date).sort()
      const dateByKey = new Map(order.map((k, i) => [k, dates[i] ?? dates[dates.length - 1]]))
      return prev.map((r) => (dateByKey.has(r.key) ? withLiveSlot({ ...r, planned_date: dateByKey.get(r.key)! }) : r))
    })
  }

  const onChapterDrop = (targetChapter: string) => {
    const dragChap = dragChapterRef.current
    dragChapterRef.current = null
    if (!dragChap || dragChap === targetChapter) return
    setRows((prev) => {
      const moving = prev.filter((r) => r.subject_id === activeSubject && r.chapter === dragChap)
      if (moving.length === 0) return prev
      const rest = prev.filter((r) => !(r.subject_id === activeSubject && r.chapter === dragChap))
      // insert moving block before the first row of the target chapter
      const ti = rest.findIndex((r) => r.subject_id === activeSubject && r.chapter === targetChapter)
      if (ti < 0) return prev
      rest.splice(ti, 0, ...moving)
      return relayer(rest, activeSubject)
    })
  }

  const handleSave = async () => {
    if (!selectedId) return
    setMessage(null)
    // Only a presence check (subject/faculty/chapter/topic/date). Topics are NOT
    // validated against Concept Tags — faculty type what they actually taught.
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      const where = `"${subjName(r.subject_id)}" · ${r.chapter || 'chapter?'} (row ${i + 1})`
      if (!r.subject_id) return setMessage({ type: 'error', text: `${where}: subject missing.` })
      if (!r.faculty_id) return setMessage({ type: 'error', text: `${where}: assign a faculty.` })
      if (!r.chapter.trim()) return setMessage({ type: 'error', text: `${where}: chapter missing.` })
      if (!r.topic_name.trim()) return setMessage({ type: 'error', text: `${where}: topic is required.` })
      if (!r.planned_date) return setMessage({ type: 'error', text: `${where}: date required.` })
    }
    // ---- LIVE (per-batch) save — write straight to batch_planners, per row.
    // No delete-all + rebuild: we UPDATE each row by id, INSERT added rows, and
    // DELETE removed ones. This preserves faculty-approved reschedules and can
    // never scramble the plan the way a full rebuild could.
    if (liveLinkId) {
      setSaving(true)
      const batchId = filterBatch // live mode is only entered when this === link.batch_id
      const keptIds = new Set<string>()
      let updated = 0, inserted = 0
      for (const r of rows) {
        // Each row already carries its own inherited slot (set on load, on a
        // date change, on add, or after a reorder) — no date-keyed guessing.
        const patch: Record<string, unknown> = {
          subject_id: r.subject_id || null, faculty_id: r.faculty_id, chapter: r.chapter.trim(), topic_name: r.topic_name.trim(),
          planned_date: r.planned_date, duration_minutes: r.duration_minutes ?? 60,
          start_time: r.start_time ?? null, classroom_id: r.classroom_id ?? null,
          stage: (r.stage ?? liveStage) || 'Draft',
        }
        // Persist status only if batch_planners actually has the column (migration
        // optional — the tracking board still works on dates without it).
        if (liveHasStatus) patch.status = r.status
        if (r.db_id) {
          keptIds.add(r.db_id)
          // If this db_id came from a buffer slot (liveBuffersRef), mark it as
          // a real lecture now — the buffer is being consumed.
          const wasBuffer = liveBuffersRef.current.some((b) => b.id === r.db_id)
          if (wasBuffer) patch.is_buffer = false
          const { error } = await supabase.from('batch_planners').update(patch).eq('id', r.db_id)
          if (error) { setSaving(false); setMessage({ type: 'error', text: `Save failed: ${error.message}` }); return }
          updated++
        } else {
          const { error } = await supabase.from('batch_planners').insert({ ...patch, batch_id: batchId, link_id: liveLinkId, is_buffer: false, stage: liveStage || 'Draft' })
          if (error) { setSaving(false); setMessage({ type: 'error', text: `Add failed: ${error.message}` }); return }
          inserted++
        }
      }
      // Delete ONLY the rows the user explicitly removed via × (and that weren't
      // re-added). We never infer deletions from "what's missing from the board"
      // — so a stale/partial board state can never silently wipe saved classes.
      const toDelete = [...removedIdsRef.current].filter((id) => !keptIds.has(id) && liveOrigIdsRef.current.has(id))
      let deleted = 0
      if (toDelete.length) { const { error } = await supabase.from('batch_planners').delete().in('id', toDelete); if (!error) { deleted = toDelete.length; removedIdsRef.current = new Set() } }
      // Keep the planner flowing: topics fill the class slots in order, no gaps.
      const flow = await realignBatchPlanner(supabase, batchId)
      setSaving(false)
      setMessage({ type: 'success', text: `Batch schedule saved — ${updated} updated${inserted ? `, ${inserted} added` : ''}${deleted ? `, ${deleted} removed` : ''}.${flow.ok && flow.moved ? ` ${flow.moved} lecture(s) re-flowed onto the class dates in order.` : ''} This is the live plan for ${liveBatchLabel}.` })
      await loadLiveRows(liveLinkId)
      return
    }

    // ---- TEMPLATE save — the shared blueprint (planner_lectures) + rebuild
    // of Draft/Rework links.
    if (rows.length === 0 && keptBuffers.length === 0) return setMessage({ type: 'error', text: 'A planner needs at least one lecture.' })

    // Order everything by date, then persist with fresh sequence numbers.
    const realClean: Keep[] = rows.map((r) => ({ subject_id: r.subject_id || null, faculty_id: r.faculty_id, chapter: r.chapter.trim(), topic_name: r.topic_name.trim(), planned_date: r.planned_date, start_time: null, duration_minutes: r.duration_minutes || 60, is_buffer: false, status: r.status }))
    const all = [...realClean, ...keptBuffers].sort((a, b) => a.planned_date.localeCompare(b.planned_date))

    setSaving(true)
    await supabase.from('planner_lectures').delete().eq('planner_id', selectedId)
    const { error } = await supabase.from('planner_lectures').insert(all.map((c, i) => ({ ...c, planner_id: selectedId, sequence_no: i })))
    if (error) { setSaving(false); setMessage({ type: 'error', text: error.message }); return }

    const editable = links.filter((l) => l.stage === 'Draft' || l.stage === 'Rework')
    const skipped = links.filter((l) => l.stage === 'Faculty Assigned' || l.stage === 'Confirmed')
    const remErrors: string[] = []
    const protectedLinks: string[] = []
    let rebuilt = 0
    for (const l of editable) {
      // NEVER rebuild a batch that already has real live progress — any class
      // marked conducted means the team is actively running this batch, and a
      // template rebuild would wipe their live edits (dates, conducted marks).
      // Its LIVE schedule is the source of truth; leave it untouched.
      const { count } = await supabase.from('batch_planners').select('id', { count: 'exact', head: true }).eq('link_id', l.id).eq('status', 'conducted')
      if ((count ?? 0) > 0) { protectedLinks.push(batchName(l.batches)); continue }
      const res = await rematerialiseLink(supabase, l.id)
      if (res.errors.length) remErrors.push(`${batchName(l.batches)}: ${res.errors.slice(0, 1).join('')}`)
      rebuilt++
    }
    setSaving(false)

    let msg = `Planner saved (${realClean.length} lecture(s)).`
    if (rebuilt) msg += ` Re-built ${rebuilt} draft link(s).`
    if (protectedLinks.length) msg += ` Left ${protectedLinks.length} live batch(es) untouched (they have conducted classes — edit those in live mode): ${protectedLinks.slice(0, 2).join(', ')}.`
    if (skipped.length) msg += ` ${skipped.length} sent/confirmed link(s) left unchanged (recall to re-edit).`
    if (remErrors.length) msg += ` Warnings: ${remErrors.slice(0, 2).join('; ')}`
    setMessage({ type: remErrors.length ? 'info' : 'success', text: msg })
    await selectPlanner(selectedId)
  }

  const statusPill = (s: Status) =>
    s === 'conducted' ? 'bg-neutral-200 text-neutral-700 border-neutral-300'
      : s === 'confirmed' ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
        : 'bg-white text-neutral-500 border-neutral-200'
  const rowTint = (s: Status) => (s === 'confirmed' ? 'bg-emerald-50/60 border-emerald-200' : s === 'conducted' ? 'bg-neutral-100/70 border-neutral-200' : 'bg-white border-neutral-200')

  return (
    <div className="space-y-5">
      <datalist id="ep-topics">{topicOptions.map((t) => <option key={t} value={t} />)}</datalist>
      {message && <Alert type={message.type === 'info' ? 'info' : message.type}>{message.text}</Alert>}

      <Card className="p-5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Centre</label>
            <select value={filterCentre} onChange={(e) => { setFilterCentre(e.target.value); setFilterBatch(''); if (selectedId) selectPlanner('') }} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" disabled={loading}>
              <option value="">All centres</option>
              {centres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Batch</label>
            <select value={filterBatch} onChange={(e) => { setFilterBatch(e.target.value); if (selectedId) selectPlanner('') }} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" disabled={loading}>
              <option value="">{filterCentre ? 'All batches at this centre' : 'All batches'}</option>
              {batchesForCentre.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Planner to edit</label>
            <select value={selectedId} onChange={(e) => selectPlanner(e.target.value)} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" disabled={loading}>
              <option value="">{loading ? 'Loading…' : plannersShown.length ? 'Choose a planner' : 'No planner for this filter'}</option>
              {plannersShown.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        </div>
        <p className="text-xs text-neutral-400 mt-3">Filter by centre &amp; batch to find that batch&rsquo;s planner. Chapters are locked (concept tags); edit the <b>topic</b>{!liveLinkId && <>, mark each class <b>Scheduled</b> or <b>Already conducted</b> (with its final date)</>}, and drag to reorder. Dates always stay in order. {liveLinkId ? 'You are editing this batch’s LIVE schedule.' : 'Pick a Batch too to edit that batch’s live schedule; without a batch you edit the shared template (re-builds Draft/Rework links).'}</p>
      </Card>

      {selected && liveLinkId && (
        <Alert type="info">
          <b>Live batch schedule — {liveBatchLabel}.</b> This is the actual materialised plan for this batch and <b>includes every faculty-approved reschedule, prepone and cancellation</b>. Edits (topic, faculty, order) save straight to this batch only — the shared template and other batches are untouched.
        </Alert>
      )}

      {selected && selecting && (
        <Card className="p-8 text-center text-sm text-neutral-400">Loading planner…</Card>
      )}

      {selected && !selecting && subjectTabs.length === 0 && (
        <Card className="p-8 text-center">
          <p className="text-neutral-700 font-semibold mb-1">Nothing to edit for this planner</p>
          <p className="text-sm text-neutral-500 max-w-xl mx-auto">
            {liveLinkId
              ? liveSlotTotal > 0
                ? `This batch’s planner has ${liveSlotTotal} empty/buffer slot(s) but no classes with a chapter filled in yet — so there’s nothing to edit here. Fill it in Create Planner. Tip: batches with the same name exist at other centres — make sure you picked the right centre (the filled planner may be under a different one).`
                : 'This batch has no materialised classes yet. Assign/send the planner to this batch first, or pick another centre — the same batch name may exist at another centre with the filled planner.'
              : 'This planner has no lectures yet.'}
          </p>
        </Card>
      )}

      {selected && !selecting && subjectTabs.length > 0 && (
        <>
          {/* Subject tabs */}
          <div className="flex flex-wrap gap-2">
            {subjectTabs.map((t) => (
              <button key={t.id} onClick={() => setActiveSubject(t.id)} className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition-colors ${!t.id ? (activeSubject === t.id ? 'bg-amber-500 text-white' : 'bg-amber-100 text-amber-800 hover:bg-amber-200') : activeSubject === t.id ? 'bg-violet-600 text-white' : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'}`}>{!t.id ? '⚠ No subject' : t.name}{t.id && offCountBySubject.get(t.id) ? <span className="ml-1.5 px-1.5 rounded bg-red-100 text-red-700 text-[11px]">⚠ {offCountBySubject.get(t.id)}</span> : null}</button>
            ))}
          </div>
          {offTotal > 0 && (
            <Alert type="error">
              <b>{offTotal} upcoming lecture{offTotal === 1 ? ' is' : 's are'} not on a scheduled class</b> — the day, time or date doesn&apos;t match this batch&apos;s timetable in the Batch Scheduler (marked ⚠ below). They will <b>not show in the Calendar or the Daily Lecture Audit</b> until each is moved to a class date of its subject (the subject&apos;s class days are listed in the summary card). Use the date box on each ⚠ row, then Save.
            </Alert>
          )}
          {subjectTabs.some((t) => !t.id) && (
            <Alert type="error">
              Some lectures of this batch have <b>no subject</b> — their subject was deleted from Admin → Programs / Syllabus, which blanks it on every lecture and schedule slot that used it. They are listed under <b>⚠ No subject</b>. Ask the admin to restore the subject; until then these lectures can&apos;t follow the schedule or show under the right subject.
            </Alert>
          )}

          {/* Summary for the active subject */}
          <Card className="p-4">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <div><div className="text-xs text-neutral-400 uppercase tracking-wider">After today</div><div className="text-lg font-bold text-neutral-950">{summary.lecturesLeft} lecture{summary.lecturesLeft === 1 ? '' : 's'} left</div></div>
              <div><div className="text-xs text-neutral-400 uppercase tracking-wider">Hours left</div><div className="text-lg font-bold text-violet-700">{summary.hoursLeft.toFixed(summary.hoursLeft % 1 === 0 ? 0 : 1)} hrs</div></div>
              <div><div className="text-xs text-neutral-400 uppercase tracking-wider">Conducted</div><div className="text-lg font-bold text-neutral-500">{summary.conducted}</div></div>
              {liveLinkId && (
                <>
                  <div title="Free class slots of this subject (from today to the batch end) that an extra or shifted lecture can use">
                    <div className="text-xs text-neutral-400 uppercase tracking-wider">Buffer slots left</div>
                    <div className={`text-lg font-bold ${summary.buffersLeft === 0 ? 'text-red-600' : summary.buffersLeft < 3 ? 'text-amber-600' : 'text-emerald-600'}`}>{summary.buffersLeft}</div>
                  </div>
                  <div><div className="text-xs text-neutral-400 uppercase tracking-wider">Next buffer</div><div className="text-sm font-semibold text-neutral-700 mt-1">{summary.nextBuffer ? fmtDate(summary.nextBuffer) : '—'}</div></div>
                  <div><div className="text-xs text-neutral-400 uppercase tracking-wider">Batch ends</div><div className="text-sm font-semibold text-neutral-700 mt-1">{summary.endDate ? fmtDate(summary.endDate) : '—'}</div></div>
                </>
              )}
              <div className="ml-auto text-xs text-neutral-400">for <b className="text-neutral-600">{subjName(activeSubject)}</b></div>
            </div>
            {liveLinkId && (
              <div className="mt-3 pt-3 border-t border-neutral-100 text-xs text-neutral-600">
                <span className="font-semibold text-neutral-500 uppercase tracking-wider mr-2">{subjName(activeSubject)} classes</span>
                {scheduleLines(activeSubject).length ? scheduleLines(activeSubject).map((l) => <span key={l} className="inline-block mr-3 px-2 py-0.5 rounded bg-violet-50 text-violet-800 border border-violet-100">{l}</span>) : <span className="text-amber-700">No weekly slot in the Batch Scheduler yet.</span>}
                <div className="text-neutral-400 mt-1">Lecture dates can only be on these days and dates — they follow the Batch Scheduler. Change the schedule there to use other days.</div>
              </div>
            )}
            {liveLinkId && (
              <details className="mt-3 pt-3 border-t border-neutral-100 text-xs text-neutral-600">
                <summary className="cursor-pointer font-semibold text-neutral-500 uppercase tracking-wider">
                  Spare (buffer) classes of {subjName(activeSubject)} · {summary.free.length} <span className="normal-case font-normal text-violet-600 ml-1">▼ show dates</span>
                </summary>
                <p className="text-neutral-400 mt-1">Class slots of this subject (today → batch end) with no topic in them. They aren&apos;t rows in the list below; an extra, shifted or cancelled-and-moved lecture fills the next one.</p>
                {summary.free.length === 0 ? <p className="mt-2 text-amber-700">No spare class left before the batch end.</p> : (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {summary.free.map((b) => (
                      <span key={b.id} className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-100">
                        {new Date(b.planned_date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: '2-digit' })}{b.start_time ? ` · ${b.start_time.slice(0, 5)}` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </details>
            )}
            {liveLinkId && filterBatch && activeSubject && (
              <PlannerTools batchId={filterBatch} subjectId={activeSubject} subjectName={subjName(activeSubject)} onChanged={() => loadLiveRows(liveLinkId)} />
            )}
            {liveLinkId && (
              <div className="mt-3 pt-3 border-t border-neutral-100 flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">Add a lecture</span>
                <select value={addLectureChapter} onChange={(e) => setAddLectureChapter(e.target.value)} className="h-9 min-w-[220px] px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                  <option value="">Pick a chapter…</option>
                  {filterOptions.chapters.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <button onClick={() => { if (addLectureChapter) void liveAddRow(activeSubject, addLectureChapter) }} disabled={!addLectureChapter} className="h-9 px-4 rounded-lg text-sm font-semibold bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-40">+ Add lecture</button>
                <span className="text-xs text-neutral-400">Uses the next free buffer slot ({summary.nextBuffer ? fmtDate(summary.nextBuffer) : 'a new slot is found from the schedule'}) — never past the batch end. Save to keep it.</span>
              </div>
            )}
          </Card>

          {/* Toolbar: search + reorder mode */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex-1 min-w-[220px]">
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Search (teacher / topic / chapter)</label>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. a teacher's name…" className="w-full h-10 px-3 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">View</label>
              <div className="inline-flex rounded-lg border border-neutral-200 overflow-hidden">
                <button onClick={() => setViewMode('date')} className={`px-3 h-10 text-sm font-semibold ${viewMode === 'date' ? 'bg-violet-600 text-white' : 'bg-white text-neutral-600'}`}>📅 Date</button>
                <button onClick={() => setViewMode('chapter')} className={`px-3 h-10 text-sm font-semibold ${viewMode === 'chapter' ? 'bg-violet-600 text-white' : 'bg-white text-neutral-600'}`}>📖 Chapter</button>
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Drag to reorder</label>
              <div className="inline-flex rounded-lg border border-neutral-200 overflow-hidden">
                <button onClick={() => setReorderMode('rows')} className={`px-3 h-10 text-sm font-semibold ${reorderMode === 'rows' ? 'bg-violet-600 text-white' : 'bg-white text-neutral-600'}`}>Rows</button>
                <button onClick={() => setReorderMode('chapters')} className={`px-3 h-10 text-sm font-semibold ${reorderMode === 'chapters' ? 'bg-violet-600 text-white' : 'bg-white text-neutral-600'}`}>Chapters</button>
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">&nbsp;</label>
              <button onClick={() => { setAddChapterName(''); setAddChapterOpen(true) }} className="h-10 px-4 rounded-lg text-sm font-semibold bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 whitespace-nowrap">+ add chapter</button>
            </div>
          </div>

          {/* Column filters */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[170px]">
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Faculty</label>
              <select value={fFaculty} onChange={(e) => setFFaculty(e.target.value)} className="w-full h-10 px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                <option value="">All faculty</option>
                {filterOptions.faculty.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                {filterOptions.hasUnassigned && <option value="__none">— Not assigned —</option>}
              </select>
            </div>
            <div className="min-w-[150px]">
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Status</label>
              <select value={fStatus} onChange={(e) => setFStatus(e.target.value)} className="w-full h-10 px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                <option value="">All</option>
                <option value="planned">Planned</option>
                <option value="confirmed">Scheduled ✓</option>
                <option value="conducted">Already conducted</option>
              </select>
            </div>
            <div className="flex-1 min-w-[200px]">
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Chapter</label>
              <select value={fChapter} onChange={(e) => setFChapter(e.target.value)} className="w-full h-10 px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                <option value="">All chapters</option>
                {filterOptions.chapters.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">From</label>
              <input type="date" value={fFrom} onChange={(e) => setFFrom(e.target.value)} className="h-10 px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">To</label>
              <input type="date" value={fTo} onChange={(e) => setFTo(e.target.value)} className="h-10 px-2 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
            </div>
            {filtersOn && (
              <button onClick={clearFilters} className="h-10 px-4 rounded-lg text-sm font-semibold bg-white text-neutral-600 border border-neutral-200 hover:bg-neutral-50">Clear filters</button>
            )}
          </div>
          {filtersOn && (
            <p className="text-xs text-neutral-500 -mt-2">
              Showing {dateSortedRows.lectures.length} of {rows.filter((r) => r.subject_id === activeSubject).length} {subjName(activeSubject)} lecture(s). Saving still saves the whole plan — hidden rows are kept as they are.
            </p>
          )}

          {/* ── DATE VIEW ── */}
          {viewMode === 'date' && (
            <Card className="overflow-x-auto p-0">
              {dateSortedRows.lectures.length === 0 && dateSortedRows.tests.length === 0 ? (
                <p className="p-8 text-center text-sm text-neutral-400">No classes match.</p>
              ) : (
                <table className="w-full text-left text-sm min-w-[700px]">
                  <thead>
                    <tr className="bg-neutral-50 border-b border-neutral-200 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                      <th className="px-3 py-2">Date</th>
                      <th className="px-3 py-2">Time</th>
                      <th className="px-3 py-2">Chapter / Test</th>
                      <th className="px-3 py-2 min-w-[180px]">Topic</th>
                      <th className="px-3 py-2">Faculty</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100">
                    {(() => {
                      // Merge lectures + tests, sort by date then time
                      type Item = { type: 'lecture'; r: typeof dateSortedRows.lectures[0] } | { type: 'test'; t: PlannerTest }
                      const items: Item[] = [
                        ...dateSortedRows.lectures.map(r => ({ type: 'lecture' as const, r })),
                        ...dateSortedRows.tests.map(t => ({ type: 'test' as const, t })),
                      ]
                      items.sort((a, b) => {
                        const da = a.type === 'lecture' ? a.r.planned_date : a.t.test_date
                        const db = b.type === 'lecture' ? b.r.planned_date : b.t.test_date
                        const dc = da.localeCompare(db)
                        if (dc !== 0) return dc
                        const ta = a.type === 'lecture' ? (a.r.start_time ?? '') : a.t.start_time
                        const tb = b.type === 'lecture' ? (b.r.start_time ?? '') : b.t.start_time
                        if (ta !== tb) return ta.localeCompare(tb)
                        return a.type === 'lecture' ? -1 : 1
                      })
                      return items.map((item, idx) => {
                        if (item.type === 'test') {
                          const t = item.t
                          return (
                            <tr key={`test-${t.id}-${idx}`} className="bg-violet-50/60">
                              <td className="px-3 py-2 whitespace-nowrap font-medium text-violet-700">{fmtDate(t.test_date)}</td>
                              <td className="px-3 py-2 whitespace-nowrap text-neutral-500">{t.start_time.slice(0,5)} <span className="text-xs">({t.duration_minutes}m)</span></td>
                              <td className="px-3 py-2 text-xs font-semibold text-violet-700" colSpan={3}>
                                📝 TEST: {t.name} · {t.test_type} · {t.part_type}
                                {testSyllabus(t) && <div className="mt-0.5 font-normal text-neutral-600">Syllabus: {testSyllabus(t)}</div>}
                              </td>
                              <td className="px-3 py-2">
                                <span className={`inline-block px-2 py-0.5 text-[10px] font-bold uppercase rounded-full border ${t.stage === 'Confirmed' ? 'bg-emerald-100 text-emerald-800 border-emerald-300' : 'bg-amber-100 text-amber-800 border-amber-300'}`}>{t.stage}</span>
                              </td>
                              <td />
                            </tr>
                          )
                        }
                        const r = item.r
                        return (
                          <tr key={r.key} className={r.status === 'conducted' ? 'bg-neutral-100/70' : r.status === 'confirmed' ? 'bg-emerald-50/60' : ''}>
                            <td className="px-3 py-2 whitespace-nowrap font-medium text-neutral-800">
                              {fmtDate(r.planned_date)}
                              {offSchedule(r) && <div className="text-[11px] font-semibold text-red-600 whitespace-normal max-w-[220px]">⚠ {offSchedule(r)}</div>}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-neutral-500">{r.start_time ? r.start_time.slice(0, 5) : '—'}</td>
                            <td className="px-3 py-2 text-neutral-600 text-xs">{r.chapter}</td>
                            <td className="px-3 py-2">
                              {r.status === 'conducted' ? (
                                <span className="text-neutral-600">{r.topic_name || '—'}</span>
                              ) : (
                                <input list="ep-topics" value={r.topic_name} onChange={(e) => updateRow(r.key, { topic_name: e.target.value })}
                                  className="w-full h-7 px-2 bg-neutral-50 border border-neutral-200 rounded text-xs focus:outline-none focus:ring-1 focus:ring-violet-400" placeholder="Topic…" />
                              )}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap text-neutral-600 text-xs">{facName(r.faculty_id)}</td>
                            <td className="px-3 py-2">
                              <span className={`inline-block px-2 py-0.5 text-[10px] font-bold uppercase rounded-full border ${statusPill(r.status)}`}>{r.status}</span>
                            </td>
                            <td className="px-3 py-2 text-right whitespace-nowrap">
                              {r.status !== 'conducted' && <button onClick={() => setStatus(r.key, 'conducted')} className="text-xs text-neutral-400 hover:text-neutral-700 mr-2" title="Mark conducted">✓</button>}
                              {r.status !== 'conducted' && <button onClick={() => removeRow(r.key)} className="text-xs text-red-400 hover:text-red-600" title="Remove">×</button>}
                            </td>
                          </tr>
                        )
                      })
                    })()}
                  </tbody>
                </table>
              )}
            </Card>
          )}

          {/* Chapter groups */}
          {viewMode === 'chapter' && <div className="space-y-4">
            {chapterGroups.groups.length === 0 ? (
              <Card className="p-8 text-center text-sm text-neutral-400">No classes match.</Card>
            ) : chapterGroups.groups.map((g) => (
              <div
                key={g.chapter}
                draggable={reorderMode === 'chapters'}
                onDragStart={() => { if (reorderMode === 'chapters') dragChapterRef.current = g.chapter }}
                onDragOver={(e) => { if (reorderMode === 'chapters') e.preventDefault() }}
                onDrop={() => reorderMode === 'chapters' && onChapterDrop(g.chapter)}
                className={`border border-neutral-200 rounded-xl overflow-hidden ${reorderMode === 'chapters' ? 'cursor-grab' : ''}`}
              >
                <div className="flex items-center justify-between gap-2 px-4 py-2.5 bg-neutral-50 border-b border-neutral-200">
                  <div className="flex items-center gap-2">
                    {reorderMode === 'chapters' && <span className="text-neutral-300 text-lg leading-none">⠿</span>}
                    <span className="font-bold text-neutral-950">{g.chapter}</span>
                    <span className="text-xs text-neutral-400">{g.rows.length} topic{g.rows.length === 1 ? '' : 's'} · locked</span>
                  </div>
                  <div className="flex items-center gap-3">
                    {g.rows.every((r) => r.status === 'conducted')
                      ? <span className="text-xs font-semibold text-neutral-400 whitespace-nowrap">all conducted</span>
                      : <button onClick={() => { setConductChap({ subjectId: activeSubject, chapter: g.chapter }); setConductChapDate(g.rows.filter((r) => r.planned_date && r.planned_date <= todayISO).map((r) => r.planned_date).sort().pop() || todayISO) }} className="text-xs font-semibold text-neutral-600 hover:text-neutral-900 whitespace-nowrap" title="If this chapter was already taught, mark all its topics conducted on one past date">mark conducted…</button>}
                    <button onClick={() => (liveLinkId ? void liveAddRow(activeSubject, g.chapter) : addRowToChapter(activeSubject, g.chapter))} className="text-xs font-semibold text-violet-600 hover:text-violet-700 whitespace-nowrap">+ add row</button>
                  </div>
                </div>
                <div className="divide-y divide-neutral-100">
                  {/* Merge lectures and tests by date for chronological display */}
                  {(() => {
                    // Get all unique dates from this chapter's rows
                    const dates = [...new Set(g.rows.map(r => r.planned_date))].sort()
                    const items: Array<{ type: 'lecture' | 'test'; date: string; data: EditRow | PlannerTest }> = []
                    
                    // Add all lectures
                    g.rows.forEach(r => items.push({ type: 'lecture', date: r.planned_date, data: r }))
                    
                    // Add relevant tests (tests scheduled on dates that overlap with this chapter's date range)
                    if (dates.length > 0) {
                      const firstDate = dates[0]
                      const lastDate = dates[dates.length - 1]
                      chapterGroups.tests.forEach(t => {
                        if (t.test_date >= firstDate && t.test_date <= lastDate) {
                          items.push({ type: 'test', date: t.test_date, data: t })
                        }
                      })
                    }
                    
                    // Sort by date, then by type (lectures before tests on same date)
                    items.sort((a, b) => {
                      const dateComp = a.date.localeCompare(b.date)
                      if (dateComp !== 0) return dateComp
                      return a.type === 'lecture' ? -1 : 1
                    })
                    
                    return items.map((item, idx) => {
                      if (item.type === 'lecture') {
                        const r = item.data as EditRow
                        return (
                          <div
                            key={r.key}
                            draggable={reorderMode === 'rows' && r.status !== 'conducted'}
                            onDragStart={() => { if (reorderMode === 'rows') dragKeyRef.current = r.key }}
                            onDragOver={(e) => { if (reorderMode === 'rows') e.preventDefault() }}
                            onDrop={() => reorderMode === 'rows' && onRowDrop(r.key)}
                            className={`flex flex-wrap md:flex-nowrap items-center gap-2 px-3 py-2.5 border-l-4 ${rowTint(r.status)} ${reorderMode === 'rows' && r.status !== 'conducted' ? 'cursor-grab' : ''}`}
                          >
                            {reorderMode === 'rows' && <span className="text-neutral-300 text-lg leading-none w-4 shrink-0">{r.status !== 'conducted' ? '⠿' : ''}</span>}
                            <input
                              type="date"
                              value={r.planned_date}
                              disabled={r.status === 'conducted'}
                              max={liveBoundsRef.current.end || undefined}
                              onChange={(e) => {
                                const newDate = e.target.value
                                if (!newDate) return
                                // Enforce batch end date
                                if (liveBoundsRef.current.end && newDate > liveBoundsRef.current.end) {
                                  setMessage({ type: 'error', text: `Cannot schedule beyond batch end date (${liveBoundsRef.current.end}).` })
                                  return
                                }
                                const check = resolveLiveSlot(r.subject_id, newDate, r.key)
                                // Same subject already on that slot → swap the two lectures'
                                // dates (each re-inherits its date's slot), so the move works
                                // and nothing ever overlaps.
                                const other = !check.ok && check.clashKey ? rows.find((x) => x.key === check.clashKey) : null
                                if (other && other.subject_id === r.subject_id && other.status !== 'conducted' && r.planned_date >= todayISO) {
                                  const slot = liveSlotFor(r.subject_id, newDate)
                                  setRows((prev) => prev.map((x) => {
                                    if (x.key === r.key) return withLiveSlot({ ...x, planned_date: newDate, ...(slot ? { start_time: slot.start, classroom_id: slot.classroom, duration_minutes: slot.duration } : {}) })
                                    if (x.key === other.key) return withLiveSlot({ ...x, planned_date: r.planned_date })
                                    return x
                                  }))
                                  setMessage({ type: 'info', text: `Swapped: “${r.topic_name || 'this lecture'}” → ${fmtDate(newDate)}, and “${other.topic_name || 'that lecture'}” → ${fmtDate(r.planned_date)}. Click Save to keep it.` })
                                  return
                                }
                                if (!check.ok) { setMessage({ type: 'error', text: check.error ?? 'That date conflicts with an existing class.' }); return }
                                setMessage(null)
                                updateRow(r.key, { planned_date: newDate, ...(check.slot ? { start_time: check.slot.start, classroom_id: check.slot.classroom, duration_minutes: check.slot.duration } : {}) })
                              }}
                              className="w-[130px] sm:shrink-0 h-9 px-2 border border-neutral-200 rounded-lg text-xs font-semibold text-neutral-600 bg-white/70 focus:outline-none focus:ring-2 focus:ring-violet-500"
                            />
                            <input list="ep-topics" value={r.topic_name} onChange={(e) => updateRow(r.key, { topic_name: e.target.value })} placeholder="Topic taught" className="flex-1 min-w-[160px] h-9 px-2 bg-white/70 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
                            <select value={r.faculty_id} onChange={(e) => updateRow(r.key, { faculty_id: e.target.value })} className="w-[160px] sm:shrink-0 h-9 px-2 bg-white/70 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                              <option value="">Faculty…</option>
                              {/* Keep the row's teacher visible even if they're no longer in the active list. */}
                              {r.faculty_id && !faculty.some((f) => f.id === r.faculty_id) && <option value={r.faculty_id}>(inactive teacher)</option>}
                              {faculty.map((f) => <option key={f.id} value={f.id}>{f.full_name}</option>)}
                            </select>
                            {(!liveLinkId || liveHasStatus) ? (
                              <select value={r.status} onChange={(e) => setStatus(r.key, e.target.value as Status)} className={`w-[150px] sm:shrink-0 h-9 px-2 rounded-lg text-xs font-semibold border ${statusPill(r.status)}`}>
                                <option value="planned">Planned</option>
                                <option value="confirmed">Scheduled ✓</option>
                                <option value="conducted">Already conducted</option>
                              </select>
                            ) : (
                              <span className={`w-[150px] sm:shrink-0 h-9 px-2 flex items-center rounded-lg text-[11px] font-semibold border ${statusPill(r.status)}`} title="Status is inferred from the date (past = conducted). Run the batch-status migration to edit it here.">
                                {r.status === 'conducted' ? 'Conducted' : r.stage || 'Planned'}
                              </span>
                            )}
                            <button onClick={() => removeRow(r.key)} title="Remove" className="shrink-0 text-neutral-300 hover:text-red-600 text-lg leading-none">×</button>
                            {offSchedule(r) && <div className="basis-full text-[11px] font-semibold text-red-600 pl-1">⚠ {offSchedule(r)} — not shown in Calendar / Audit until moved to a class date.</div>}
                          </div>
                        )
                      } else {
                        // Test row - read-only, visually distinct
                        const t = item.data as PlannerTest
                        const testStageColor = t.stage === 'Confirmed' ? 'bg-emerald-50 border-l-emerald-400' : t.stage === 'Completed' ? 'bg-neutral-100 border-l-neutral-400' : 'bg-amber-50 border-l-amber-400'
                        return (
                          <div
                            key={`test-${t.id}`}
                            className={`flex flex-wrap md:flex-nowrap items-center gap-2 px-3 py-2.5 border-l-4 ${testStageColor}`}
                          >
                            <span className="w-4 shrink-0 text-lg">📝</span>
                            <div className="w-[130px] sm:shrink-0 h-9 px-2 flex items-center border border-neutral-200 rounded-lg text-xs font-semibold text-neutral-600 bg-neutral-50">
                              {fmtDate(t.test_date)}
                            </div>
                            <div className="flex-1 min-w-[160px] h-9 px-2 flex items-center bg-neutral-50 border border-neutral-200 rounded-lg text-sm font-semibold text-violet-700">
                              🧪 TEST: {t.name}
                              {testSyllabus(t) && <span className="ml-2 font-normal text-xs text-neutral-600 truncate" title={testSyllabus(t)}>· {testSyllabus(t)}</span>}
                            </div>
                            <div className="w-[160px] sm:shrink-0 h-9 px-2 flex items-center bg-neutral-50 border border-neutral-200 rounded-lg text-xs text-neutral-600">
                              {t.start_time.slice(0,5)} · {t.duration_minutes}m
                            </div>
                            <div className={`w-[150px] sm:shrink-0 h-9 px-2 flex items-center rounded-lg text-xs font-semibold border ${t.stage === 'Confirmed' ? 'bg-emerald-100 border-emerald-300 text-emerald-800' : t.stage === 'Completed' ? 'bg-neutral-200 border-neutral-300 text-neutral-700' : 'bg-amber-100 border-amber-300 text-amber-800'}`}>
                              {t.stage}
                            </div>
                            <div className="shrink-0 w-4"></div>
                          </div>
                        )
                      }
                    })
                  })()}
                </div>
              </div>
            ))}
          </div>}

          <BtnPrimary onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : liveLinkId ? `Save live schedule (${liveBatchLabel})` : 'Save Planner (template)'}</BtnPrimary>
        </>
      )}

      {/* Already-conducted date dialog */}
      {conductKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setConductKey(null)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl border border-neutral-200" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-neutral-950 mb-1">Mark already conducted</h3>
            <p className="text-sm text-neutral-500 mb-4">On which date was this topic actually taught? It will be logged as conducted and sorted into the timeline by this date.</p>
            <input type="date" value={conductDate} max={todayISO} onChange={(e) => setConductDate(e.target.value)} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 mb-4" />
            <div className="flex gap-3">
              <BtnPrimary className="flex-1" onClick={applyConducted} disabled={!conductDate}>Mark conducted</BtnPrimary>
              <BtnSecondary className="flex-1" onClick={() => setConductKey(null)}>Cancel</BtnSecondary>
            </div>
          </div>
        </div>
      )}

      {/* Whole-chapter conducted dialog */}
      {conductChap && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setConductChap(null)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl border border-neutral-200" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-neutral-950 mb-1">Whole chapter conducted</h3>
            <p className="text-sm text-neutral-500 mb-4">On which date was <b>“{conductChap.chapter}”</b> taught? Every topic in this chapter will be marked <b>conducted</b> on that date. It must be today or earlier.</p>
            <input type="date" value={conductChapDate} max={todayISO} onChange={(e) => setConductChapDate(e.target.value)} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 mb-4" />
            <div className="flex gap-3">
              <BtnPrimary className="flex-1" onClick={applyChapterConducted} disabled={!conductChapDate || conductChapDate > todayISO}>Mark all conducted</BtnPrimary>
              <BtnSecondary className="flex-1" onClick={() => setConductChap(null)}>Cancel</BtnSecondary>
            </div>
          </div>
        </div>
      )}
      {/* Add a whole new chapter — sourced only from this subject's Concept Tags */}
      {addChapterOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setAddChapterOpen(false)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl border border-neutral-200" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-neutral-950 mb-1">Add a chapter</h3>
            <p className="text-sm text-neutral-500 mb-4">Only chapters already in <b>{subjName(activeSubject)}</b>&apos;s Concept Tags can be added here. If the chapter you need isn&apos;t listed, add it in Concept Tags first, then come back.</p>
            <select value={addChapterName} onChange={(e) => setAddChapterName(e.target.value)} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 mb-4" disabled={availableChaptersToAdd.length === 0}>
              <option value="">{availableChaptersToAdd.length ? 'Select chapter' : 'All Concept Tag chapters are already in this planner'}</option>
              {availableChaptersToAdd.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <div className="flex gap-3">
              <BtnPrimary className="flex-1" onClick={addChapter} disabled={!addChapterName}>Add chapter</BtnPrimary>
              <BtnSecondary className="flex-1" onClick={() => setAddChapterOpen(false)}>Cancel</BtnSecondary>
            </div>
          </div>
        </div>
      )}

      {confirmKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setConfirmKey(null)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl border border-neutral-200" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-neutral-950 mb-1">Schedule this class</h3>
            <p className="text-sm text-neutral-500 mb-4">Keep the current date, or move it to a new one — either way it'll be marked Scheduled.</p>
            <input type="date" value={confirmDate} max={liveBoundsRef.current.end || undefined} onChange={(e) => setConfirmDate(e.target.value)} className="w-full h-10 px-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 mb-4" />
            <div className="flex gap-3">
              <BtnPrimary className="flex-1" onClick={applyConfirmed} disabled={!confirmDate}>Schedule</BtnPrimary>
              <BtnSecondary className="flex-1" onClick={() => setConfirmKey(null)}>Cancel</BtnSecondary>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}


