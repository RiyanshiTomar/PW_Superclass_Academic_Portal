'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { fetchAll, fetchAllIn } from '@/lib/supabase/fetch-all'
import { getAppUser, getUserCentreIds, type AppUser } from '@/lib/auth'
import {
  createTest, updateTest, setTestStage, cancelTest, restoreTest, getEligibleChapters, getTestCompletion, getBatchFreeWindows, validateTestSlot, shiftPlannerForTest, detachBatchFromTest,
  getFreeFacultyIds, getClashingClass, getFreeClassrooms, revertTestShift, cascadeShiftTests,
  type ClashingClass, type EligibleChapter, type TestInput, type TestCompletion,
  type FreeWindow, type FreeClassroom, type CascadeShiftPreviewItem,
} from '@/lib/tests'
import { stageBadgeClass, formatTime, toMinutes } from '@/lib/utils'
import { Alert, BtnPrimary, BtnSecondary, Card, PageHeader } from '@/components/PortalShell'

// --- CSV parsing (quote-aware) --------------------------------------------
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', inQ = false
  const s = text.replace(/\r\n?/g, '\n')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++ } else inQ = false }
      else cell += ch
    } else if (ch === '"') inQ = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += ch
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row) }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

// Normalise many date spellings to YYYY-MM-DD (ISO, DD/MM/YYYY, DD-MM-YYYY).
function normalizeDate(raw: string): string | null {
  const v = raw.trim()
  if (!v) return null
  // YYYY-MM-DD (ISO) — most reliable, use as-is
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  // MM/DD/YYYY or MM-DD-YYYY (Excel default in US locale — e.g. 8/24/2026)
  const mMDY = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (mMDY) {
    const [, first, second, y] = mMDY
    const f = parseInt(first), s = parseInt(second)
    // If the second part > 12 it must be a day — so format is MM/DD/YYYY
    if (s > 12) return `${y}-${first.padStart(2, '0')}-${second.padStart(2, '0')}`
    // If the first part > 12 it must be a day — so format is DD/MM/YYYY
    if (f > 12) return `${y}-${second.padStart(2, '0')}-${first.padStart(2, '0')}`
    // Ambiguous (both ≤ 12): Excel default is MM/DD — trust that
    return `${y}-${first.padStart(2, '0')}-${second.padStart(2, '0')}`
  }
  // DD/MM/YYYY explicit (e.g. 24/08/2026)
  const mDMY = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (mDMY) { const [, d, mo, y] = mDMY; return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}` }
  return null
}
function normalizeTime(raw: string): string | null {
  const v = raw.trim()
  // HH:MM:SS or HH:MM (24-hour)
  const m24 = v.match(/^(\d{1,2}):(\d{2})/)
  if (m24 && !v.toLowerCase().includes('m')) {
    return `${m24[1].padStart(2, '0')}:${m24[2]}`
  }
  // H:MM AM/PM or HH:MM AM/PM (Excel 12-hour format e.g. "1:00 PM")
  const m12 = v.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i)
  if (m12) {
    let h = parseInt(m12[1])
    const mins = m12[2]
    const isPM = m12[3].toLowerCase() === 'pm'
    if (isPM && h < 12) h += 12
    if (!isPM && h === 12) h = 0
    return `${String(h).padStart(2, '0')}:${mins}`
  }
  return null
}
const norm = (s: string) => s.toLowerCase().trim()
  .replace(/[''`]/g, "'")           // normalize apostrophes
  .replace(/[–—]/g, '-')            // normalize dashes
  .replace(/responsibilities/g, 'responsibility')
  .replace(/transactions/g, 'transaction')
  .replace(/statements/g, 'statement')
  .replace(/\s+/g, ' ')

type BulkRow = {
  line: number
  raw: string[]
  batchId: string | null
  batchIds: string[]  // Add support for multiple batches
  batchLabel: string
  subjectId: string | null        // null when multi-subject Part test
  subjectIds: string[]            // all resolved subject IDs (1 for single, N for multi)
  scope: 'Full' | 'Part'
  name: string
  date: string | null
  time: string | null
  duration: number
  testType: string
  chapterIds: string[]            // combined chapters from ALL subjects
  subjectChapterMap: { subjectId: string; subjectName: string; chapterIds: string[]; chapterNames: string[] }[]
  facultyId: string | null
  classroomId: string | null
  roomAutoAssigned: boolean  // true if room was auto-picked (not in CSV)
  errors: string[]
  status: 'error' | 'free' | 'shift'  // shift = class/lecture clash (planner shifts); error also covers test-vs-test clash
  clashNote: string | null
  completion: TestCompletion | null
}

type Scope = 'central' | 'admin' | 'branch' | 'batch-manager'
type Batch = { id: string; name: string; centre_id: string; program_id: string; batch_manager_id: string | null }
type Centre = { id: string; name: string; branch_head_id: string | null }
type Subject = { id: string; name: string; program_id: string | null }
type Classroom = { id: string; name: string; room_no: string | null; centre_id: string; is_active: boolean }
type Faculty = { id: string; full_name: string; centre_id: string | null; faculty_type: string | null }
type UserCentre = { user_id: string; centre_id: string }
type TestRow = {
  id: string; batch_id: string; subject_id: string | null; classroom_id: string | null; faculty_id: string | null
  name: string; test_date: string; start_time: string; duration_minutes: number; test_type: string; part_type: string; stage: string
}
type TestChapterRow = { test_id: string; chapters: { name: string } | { name: string }[] | null }

function one<T>(v: T | T[] | null): T | null { return !v ? null : Array.isArray(v) ? v[0] ?? null : v }
const scopeAction = (a: 'edit' | 'delete' | 'cancel') => (a === 'edit' ? 'Edit' : a === 'cancel' ? 'Cancel' : 'Delete')
const CANCEL_REASONS = ['Faculty unavailable', 'Syllabus not completed', 'Low student attendance', 'Holiday / centre closed', 'Exam clash', 'Technical issue']

export default function TestScheduler({ scope = 'central' }: { scope?: Scope }) {
  const supabase = createClient()
  const [appUser, setAppUser] = useState<AppUser | null>(null)
  const [batches, setBatches] = useState<Batch[]>([])
  const [centres, setCentres] = useState<Centre[]>([])
  const [subjects, setSubjects] = useState<Subject[]>([])
  const [classrooms, setClassrooms] = useState<Classroom[]>([])
  const [faculty, setFaculty] = useState<Faculty[]>([])
  const [userCentres, setUserCentres] = useState<UserCentre[]>([])
  const [tests, setTests] = useState<TestRow[]>([])
  const [testChapters, setTestChapters] = useState<TestChapterRow[]>([])
  const [testBatchMappings, setTestBatchMappings] = useState<Record<string, string[]>>({}) // test_id -> batch_ids[]
  const [loading, setLoading] = useState(true)
  const [msg, setMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  // Edit / delete of a multi-batch test: ask "only this batch" or "all batches".
  const [scopeAsk, setScopeAsk] = useState<{ test: TestRow; action: 'edit' | 'delete' | 'cancel'; batchId: string } | null>(null)
  // Cancellation: the reason modal (batchId = only that batch of a shared test),
  // and the record of cancelled tests.
  const [cancelAsk, setCancelAsk] = useState<{ test: TestRow; batchId: string | null } | null>(null)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelInfo, setCancelInfo] = useState<Record<string, { reason: string | null; at: string | null; by: string | null }>>({})
  const [showCancelled, setShowCancelled] = useState(false)
  const [cancelFrom, setCancelFrom] = useState('')
  const [cancelTo, setCancelTo] = useState('')

  // Form
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [batchId, setBatchId] = useState('')
  const [selectedBatches, setSelectedBatches] = useState<Set<string>>(new Set())
  const [name, setName] = useState('')
  const [testDate, setTestDate] = useState('')
  const [startTime, setStartTime] = useState('10:00')
  const [duration, setDuration] = useState('60')
  const [testType, setTestType] = useState('Objective')
  const [partType, setPartType] = useState('Full')
  const [subjectId, setSubjectId] = useState('')
  const [facultyId, setFacultyId] = useState('')
  const [classroomId, setClassroomId] = useState('')
  const [eligible, setEligible] = useState<EligibleChapter[]>([])
  const [loadingChapters, setLoadingChapters] = useState(false)
  const [selectedChapters, setSelectedChapters] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState(false)
  // Set when a save fails on a class/lecture clash → offer "test priority" shift.
  const [canShift, setCanShift] = useState(false)
  // Free windows suggested on the day when the picked slot clashes.
  const [freeWindows, setFreeWindows] = useState<FreeWindow[]>([])
  const [freeFacultyIds, setFreeFacultyIds] = useState<Set<string> | null>(null)
  const [clashDetail, setClashDetail] = useState<ClashingClass | null>(null)
  const [wantDirect, setWantDirect] = useState(false)
  // Free rooms when the selected room is busy
  const [freeRooms, setFreeRooms] = useState<FreeClassroom[]>([])
  const [roomClash, setRoomClash] = useState(false)
  // Form centre picker — narrows batch list in the form
  const [formCentre, setFormCentre] = useState('')
  // Filters for the test list
  const [filterCentre, setFilterCentre] = useState('')
  const [filterBatchId, setFilterBatchId] = useState('')
  const [testSearch, setTestSearch] = useState('')
  // Per-test aggregate syllabus completion (the ≥60% gate) — future tests only.
  const [completions, setCompletions] = useState<Record<string, TestCompletion>>({})
  // chapter ids per test (for the completion calc)
  const [chaptersByTest, setChaptersByTest] = useState<Record<string, string[]>>({})

  // Bulk CSV upload
  const [showBulk, setShowBulk] = useState(false)
  const [bulkRows, setBulkRows] = useState<BulkRow[]>([])
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkMsg, setBulkMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null)

  // Cascade shift modal
  const [cascadeTest, setCascadeTest] = useState<TestRow | null>(null)
  const [cascadePreview, setCascadePreview] = useState<CascadeShiftPreviewItem[]>([])
  const [cascadeLoading, setCascadeLoading] = useState(false)
  const [cascadeApplying, setCascadeApplying] = useState(false)
  const [cascadeMsg, setCascadeMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null)
  const [cascadeLastDate, setCascadeLastDate] = useState('')  // manual date for last unresolved test

  const isPrivileged = scope === 'central' || scope === 'admin'
  // branch heads can add/edit tests but cannot delete
  const canSchedule = isPrivileged || scope === 'branch'

  const loadData = async () => {
    setLoading(true)
    const { data: { user } } = await supabase.auth.getUser()
    const au = user ? await getAppUser(supabase, user) : null
    setAppUser(au)
    const [bRes, cRes, sRes, clRes, fRes, ucRes, tRes] = await Promise.all([
      supabase.from('batches').select('id, name, centre_id, program_id, batch_manager_id').neq('status', 'Merged').order('name'),
      supabase.from('centres').select('id, name, branch_head_id').order('name'),
      supabase.from('subjects').select('id, name, program_id').order('name'),
      supabase.from('classrooms').select('id, name, room_no, centre_id, is_active').order('room_no'),
      supabase.rpc('list_active_faculty', { p_centre_id: null }),
      supabase.from('user_centres').select('user_id, centre_id'),
      fetchAll<TestRow>((from, to) => supabase.from('test_schedules').select('id, batch_id, subject_id, classroom_id, faculty_id, name, test_date, start_time, duration_minutes, test_type, part_type, stage').order('test_date', { ascending: false }).order('id').range(from, to)),
    ])
    if (bRes.data) setBatches(bRes.data as Batch[])
    if (cRes.data) setCentres(cRes.data as Centre[])
    if (sRes.data) setSubjects(sRes.data as Subject[])
    if (clRes.data) setClassrooms(clRes.data as Classroom[])
    if (fRes.data) setFaculty(Array.from(new Map((fRes.data as Faculty[]).map((f) => [f.id, f])).values()))
    if (ucRes.data) setUserCentres(ucRes.data as UserCentre[])
    if (tRes.data) {
      setTests(tRes.data as TestRow[])
      const ids = (tRes.data as TestRow[]).map((t) => t.id)
      if (ids.length) {
        // Chunked + paged: hundreds of test ids in one .in() overflow the URL
        // (Bad Request → no chapters, no mappings), and rows pass 1000.
        const [{ data: tc }, { data: tbm }] = await Promise.all([
          fetchAllIn<TestChapterRow & { chapter_id: string }>(ids, (chunk, from, to) =>
            supabase.from('test_chapters').select('test_id, chapter_id, chapters(name, subject_id)').in('test_id', chunk).order('test_id').order('chapter_id').range(from, to) as unknown as PromiseLike<{ data: (TestChapterRow & { chapter_id: string })[] | null; error: { message: string } | null }>),
          fetchAllIn<{ test_id: string; batch_id: string }>(ids, (chunk, from, to) =>
            supabase.from('test_batch_mappings').select('test_id, batch_id').in('test_id', chunk).order('test_id').order('batch_id').range(from, to)),
        ])
        const rows = tc
        setTestChapters(rows as TestChapterRow[])
        const map: Record<string, string[]> = {}
        for (const r of rows) { (map[r.test_id] ??= []).push(r.chapter_id) }
        setChaptersByTest(map)

        const batchMappings: Record<string, string[]> = {}
        for (const mapping of (tbm ?? [])) {
          if (!batchMappings[mapping.test_id]) batchMappings[mapping.test_id] = []
          batchMappings[mapping.test_id].push(mapping.batch_id)
        }
        setTestBatchMappings(batchMappings)
      } else { 
        setTestChapters([])
        setChaptersByTest({})
        setTestBatchMappings({})
      }
    }
    setLoading(false)
  }

  useEffect(() => { loadData(); /* eslint-disable-next-line */ }, [])

  // ---- Scoping -------------------------------------------------------------
  const allowedCentreIds = useMemo(() => {
    if (isPrivileged) return new Set(centres.map((c) => c.id))
    const set = new Set<string>(getUserCentreIds(appUser))
    if (scope === 'branch' && appUser) centres.filter((c) => c.branch_head_id === appUser.id).forEach((c) => set.add(c.id))
    return set
  }, [appUser, centres, isPrivileged, scope])

  const visibleBatches = useMemo(() => {
    if (isPrivileged) return batches
    if (scope === 'batch-manager' && appUser) return batches.filter((b) => b.batch_manager_id === appUser.id)
    return batches.filter((b) => allowedCentreIds.has(b.centre_id))
  }, [batches, isPrivileged, scope, appUser, allowedCentreIds])

  const visibleBatchIds = useMemo(() => new Set(visibleBatches.map((b) => b.id)), [visibleBatches])
  const visibleTests = useMemo(() => {
    return tests.filter((t) => {
      // Check if test is visible based on primary batch or any mapped batch
      if (visibleBatchIds.has(t.batch_id)) return true
      const mappedBatches = testBatchMappings[t.id] || []
      return mappedBatches.some(batchId => visibleBatchIds.has(batchId))
    })
  }, [tests, visibleBatchIds, testBatchMappings])

  // ---- Form derived --------------------------------------------------------
  const formBatch = batches.find((b) => b.id === batchId) ?? null
  const selectedBatchesList = Array.from(selectedBatches).map(id => batches.find(b => b.id === id)).filter(Boolean) as Batch[]
  const primaryBatch = selectedBatchesList.length > 0 ? selectedBatchesList[0] : formBatch // Use first selected batch or fallback to batchId for backward compatibility
  const centreFacultyIds = useMemo(() => {
    if (!primaryBatch) return new Set<string>()
    return new Set(userCentres.filter((uc) => uc.centre_id === primaryBatch.centre_id).map((uc) => uc.user_id))
  }, [userCentres, primaryBatch])
  const formFaculty = useMemo(
    () => (primaryBatch ? faculty.filter((f) => centreFacultyIds.has(f.id) || f.centre_id === primaryBatch.centre_id) : []),
    [faculty, primaryBatch, centreFacultyIds]
  )
  const formRooms = useMemo(
    () => (primaryBatch ? classrooms.filter((c) => c.centre_id === primaryBatch.centre_id && c.is_active) : []),
    [classrooms, primaryBatch]
  )
  const formSubjects = useMemo(
    () => (primaryBatch ? subjects.filter((s) => s.program_id === primaryBatch.program_id) : []),
    [subjects, primaryBatch]
  )

  // Load the subject's chapters (with a % taught hint). All are selectable —
  // central schedules a year ahead; the ≥60% check happens later via alerts.
  useEffect(() => {
    if (partType !== 'Part' || (!batchId && selectedBatches.size === 0) || !subjectId) { setEligible([]); return }
    let cancelled = false
    setLoadingChapters(true)
    const byDate = testDate || new Date().toISOString().split('T')[0]
    const activeBatchId = batchId || Array.from(selectedBatches)[0] // Use primary batch for chapter loading
    if (!activeBatchId) { setEligible([]); setLoadingChapters(false); return }
    getEligibleChapters(supabase, { batchId: activeBatchId, subjectId, byDate }).then((rows) => {
      if (!cancelled) { setEligible(rows); setLoadingChapters(false) }
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partType, batchId, selectedBatches, subjectId, testDate])

  useEffect(() => {
    if (!primaryBatch || !testDate || !startTime || formFaculty.length === 0) { setFreeFacultyIds(null); return }
    let cancelled = false
    const dur = parseInt(duration, 10) || 60
    getFreeFacultyIds(supabase, {
      candidateFacultyIds: formFaculty.map((f) => f.id),
      date: testDate, startTime, durationMinutes: dur,
      ignoreTestId: editingId ?? undefined,
    }).then((set) => { if (!cancelled) setFreeFacultyIds(set) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryBatch, testDate, startTime, duration, formFaculty, editingId])

  useEffect(() => {
    if ((!batchId && selectedBatches.size === 0) || !testDate) { setFreeWindows([]); return }
    let cancelled = false
    const dur = parseInt(duration, 10) || 60
    const activeBatchId = batchId || Array.from(selectedBatches)[0] // Use primary batch for free windows
    if (!activeBatchId) { setFreeWindows([]); return }
    getBatchFreeWindows(supabase, { batchId: activeBatchId, date: testDate, durationMinutes: dur, ignoreTestId: editingId ?? undefined }).then((fw) => { if (!cancelled) setFreeWindows(fw) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId, selectedBatches, testDate, duration, editingId])
  // Compute the ≥60% syllabus gate for every upcoming test so we can warn on
  // the card. Only future tests matter (past ones already happened).
  useEffect(() => {
    if (visibleTests.length === 0) { setCompletions({}); return }
    let cancelled = false
    const today = new Date().toISOString().split('T')[0]
    const upcoming = visibleTests.filter((t) => t.test_date >= today && t.part_type === 'Part')
    ;(async () => {
      const out: Record<string, TestCompletion> = {}
      for (const t of upcoming) {
        const b = batches.find((x) => x.id === t.batch_id)
        const comp = await getTestCompletion(supabase, {
          batchId: t.batch_id,
          byDate: t.test_date,
          partType: t.part_type,
          subjectId: t.subject_id,
          chapterIds: chaptersByTest[t.id] ?? [],
          programId: b?.program_id ?? null,
        })
        if (cancelled) return
        out[t.id] = comp
      }
      if (!cancelled) setCompletions(out)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tests, chaptersByTest, visibleBatchIds])

  const batchLabel = (b: Batch) => `${b.name} — ${centres.find((c) => c.id === b.centre_id)?.name ?? ''}`
  const roomLabel = (c: Classroom) => (c.room_no ? `${c.room_no} · ${c.name}` : c.name)
  const testChapterNames = (testId: string) =>
    testChapters.filter((tc) => tc.test_id === testId).map((tc) => one(tc.chapters)?.name).filter(Boolean) as string[]
  
  // Get batch names for a test (multi-batch support)
  const getTestBatchNames = (testId: string, primaryBatchId: string) => {
    const mappedBatchIds = testBatchMappings[testId] || []
    if (mappedBatchIds.length > 0) {
      // Multi-batch test: show all mapped batches
      const batchNames = mappedBatchIds
        .map(id => batches.find(b => b.id === id)?.name)
        .filter(Boolean)
        .join(', ')
      return `${batchNames} (${mappedBatchIds.length} batches)`
    } else {
      // Legacy single batch: show primary batch
      const batch = batches.find(b => b.id === primaryBatchId)
      return batch?.name || 'Unknown Batch'
    }
  }
  
  // ---- Export filtered tests as bulk-import-compatible CSV ----------------
  const exportTestsCSV = (tests: TestRow[]) => {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
    const headers = ['Centre', 'Batch', 'Multiple Batches (same centre)', 'Subject', 'Test Name', 'Date', 'Time', 'Duration', 'Type', 'Scope', 'Chapters (GTT names; use || between subjects)', 'Room', 'Invigilator Email']

    const rows = tests.map((t) => {
      const batch  = batches.find((b) => b.id === t.batch_id)
      const centre = centres.find((c) => c.id === batch?.centre_id)

      let subjectCol = ''
      let chaptersCol = ''

      if (t.part_type === 'Part') {
        // testChapters now includes chapters(name, subject_id)
        type TCRow = { test_id: string; chapter_id: string; chapters: { name: string; subject_id: string | null } | { name: string; subject_id: string | null }[] | null }
        const tcRows = (testChapters as unknown as TCRow[]).filter((tc) => tc.test_id === t.id)

        if (t.subject_id) {
          // Single subject
          const subj = subjects.find((s) => s.id === t.subject_id)
          subjectCol = subj?.name ?? ''
          chaptersCol = tcRows
            .map((tc) => (Array.isArray(tc.chapters) ? tc.chapters[0]?.name : tc.chapters?.name) ?? '')
            .filter(Boolean).join(';')
        } else {
          // Multi-subject — group chapters by subject_id
          const subjectGroups = new Map<string, { subjectName: string; chapters: string[] }>()
          for (const tc of tcRows) {
            const chap = Array.isArray(tc.chapters) ? tc.chapters[0] : tc.chapters
            if (!chap) continue
            const sid = chap.subject_id ?? 'unknown'
            const subj = subjects.find((s) => s.id === sid)
            if (!subjectGroups.has(sid)) subjectGroups.set(sid, { subjectName: subj?.name ?? sid, chapters: [] })
            subjectGroups.get(sid)!.chapters.push(chap.name)
          }
          const groups = Array.from(subjectGroups.values())
          subjectCol  = groups.map((g) => g.subjectName).join(';')
          chaptersCol = groups.map((g) => g.chapters.join(';')).join('||')
        }
      }

      return [
        centre?.name ?? '',
        batch?.name ?? '',
        '',                          // Multiple Batches — user fills for target batch
        subjectCol,
        t.name,
        t.test_date,                 // YYYY-MM-DD — parseBulk handles it
        t.start_time.slice(0, 5),    // HH:MM 24hr
        String(t.duration_minutes),
        t.test_type,
        t.part_type,
        chaptersCol,
        '',                          // Room — auto-assign for new batch
        '',                          // Invigilator — blank
      ]
    })

    const batchName = batches.find((b) => b.id === filterBatchId)?.name ?? 'tests'
    const csv = [headers, ...rows].map((r) => r.map(esc).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${batchName.replace(/[^a-z0-9]/gi, '_')}_tests.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // ---- Cascade shift -------------------------------------------------------
  const openCascade = async (t: TestRow) => {
    setCascadeTest(t)
    setCascadeMsg(null)
    setCascadeLastDate('')
    setCascadePreview([])
    setCascadeLoading(true)
    const batch = batches.find((b) => b.id === t.batch_id)
    if (!batch) { setCascadeLoading(false); return }
    const res = await cascadeShiftTests(supabase, {
      shiftFromTestId: t.id,
      batchId: t.batch_id,
      centreId: batch.centre_id,
      dryRun: true,
    })
    setCascadeLoading(false)
    if (!res.ok) { setCascadeMsg({ type: 'error', text: res.error ?? 'Preview failed.' }); return }
    setCascadePreview(res.preview)
    // Last test's date is empty in dry run — user must fill it
    setCascadeLastDate('')
  }

  const applyCascade = async () => {
    if (!cascadeTest) return
    const batch = batches.find((b) => b.id === cascadeTest.batch_id)
    if (!batch) return

    // Last test date is always required from user
    if (cascadePreview.length > 0 && !cascadeLastDate) {
      setCascadeMsg({ type: 'error', text: 'Please enter the new date for the last test.' })
      return
    }

    setCascadeApplying(true); setCascadeMsg(null)
    const res = await cascadeShiftTests(supabase, {
      shiftFromTestId: cascadeTest.id,
      batchId: cascadeTest.batch_id,
      centreId: batch.centre_id,
      dryRun: false,
      lastTestNewDate: cascadeLastDate || undefined,
    })
    setCascadeApplying(false)
    if (!res.ok) { setCascadeMsg({ type: 'error', text: res.error ?? 'Apply failed.' }); return }
    setCascadeMsg({ type: 'success', text: `Done — ${res.preview.length} test(s) shifted forward.` })
    await loadData()
    setTimeout(() => { setCascadeTest(null); setCascadeMsg(null) }, 1500)
  }

  const resetForm = () => {
    setShowForm(false); setEditingId(null); setFormCentre('')
    setBatchId(''); setSelectedBatches(new Set()); setName(''); setTestDate(''); setStartTime('10:00'); setDuration('60')
    setTestType('Objective'); setPartType('Full'); setSubjectId(''); setFacultyId(''); setClassroomId('')
    setEligible([]); setSelectedChapters(new Set()); setCanShift(false); setFreeWindows([])
    setClashDetail(null); setFreeFacultyIds(null); setWantDirect(false); setFreeRooms([]); setRoomClash(false)
  }
  const startEdit = (t: TestRow) => {
    setEditingId(t.id); setShowForm(true); setMsg(null)
    setBatchId(t.batch_id); setName(t.name); setTestDate(t.test_date); setStartTime(t.start_time.slice(0, 5))
    setDuration(String(t.duration_minutes)); setTestType(t.test_type); setPartType(t.part_type)
    setSubjectId(t.subject_id ?? ''); setFacultyId(t.faculty_id ?? ''); setClassroomId(t.classroom_id ?? '')
    setSelectedChapters(new Set(testChapters.filter((tc) => tc.test_id === t.id).map(() => '').filter(Boolean))) // reset; reload below
    
    // Load selected batches for this test
    supabase.rpc('get_test_batches', { test_uuid: t.id }).then(({ data }) => {
      if (data && data.length > 0) {
        setSelectedBatches(new Set(data.map((b: any) => b.batch_id)))
        setBatchId('') // Clear single batch when multi-batch is used
      } else {
        setSelectedBatches(new Set(t.batch_id ? [t.batch_id] : [])) // Fallback to legacy single batch
      }
    })
    
    supabase.from('test_chapters').select('chapter_id').eq('test_id', t.id).then(({ data }) => {
      setSelectedChapters(new Set((data ?? []).map((r) => r.chapter_id as string)))
    })
  }

  const toggleBatch = (batchId: string) => {
    setSelectedBatches(prev => {
      const newSet = new Set(prev)
      if (newSet.has(batchId)) {
        newSet.delete(batchId)
      } else {
        newSet.add(batchId)
      }
      // Clear single batch selection when using multi-batch
      if (newSet.size > 0) {
        setBatchId('')
      }
      return newSet
    })
    // Reset dependent form fields when batch selection changes
    setFacultyId('')
    setClassroomId('')
    setSubjectId('')
    setSelectedChapters(new Set())
  }

  const toggleChapter = (id: string) => {
    setSelectedChapters((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }

  const submit = (e: React.FormEvent) => { e.preventDefault(); doSubmit(false) }

  const doSubmit = async (testPriority: boolean, scheduleDirect = false) => {
    setMsg(null); setCanShift(false); setFreeRooms([]); setRoomClash(false)
    // Validate batch selection - either single batch or multiple batches
    const activeBatchIds = selectedBatches.size > 0 ? Array.from(selectedBatches) : (batchId ? [batchId] : [])
    if (activeBatchIds.length === 0) return setMsg({ type: 'error', text: 'Select at least one batch.' })
    if (!name.trim()) return setMsg({ type: 'error', text: 'Give the test a name.' })
    if (!testDate) return setMsg({ type: 'error', text: 'Pick a test date.' })
    const dur = parseInt(duration, 10)
    if (!dur || dur < 15 || dur > 480) return setMsg({ type: 'error', text: 'Duration must be 15–480 minutes.' })
    if (!classroomId) return setMsg({ type: 'error', text: 'Pick a room.' })
    // For multi-batch tests, ensure all batches are from the same centre and program
    const selectedBatchData = activeBatchIds.map(id => batches.find(b => b.id === id)).filter(Boolean) as Batch[]
    if (selectedBatchData.length > 1) {
      const centreIds = new Set(selectedBatchData.map(b => b.centre_id))
      const programIds = new Set(selectedBatchData.map(b => b.program_id))
      
      if (centreIds.size > 1) {
        return setMsg({ type: 'error', text: 'All selected batches must be from the same centre.' })
      }
      if (programIds.size > 1) {
        return setMsg({ type: 'error', text: 'All selected batches must be from the same program.' })
      }
    }
    
    let chapterIds: string[] = []
    if (partType === 'Part') {
      if (!subjectId) return setMsg({ type: 'error', text: 'Pick a subject for the part test.' })
      chapterIds = [...selectedChapters]
      if (chapterIds.length === 0) return setMsg({ type: 'error', text: 'Select at least one chapter for the part test.' })
    }

    setSaving(true)
    try {
      // Use primary batch (first selected) for the main test record
      const primaryBatchId = activeBatchIds[0]

      // Every other selected batch must be free too (a slot holds a class OR a
      // test). Without test priority a clash blocks; with it, their lectures
      // are shifted after the save, like the primary batch's.
      const secondaryIds = activeBatchIds.slice(1)
      if (!testPriority) {
        for (const bid of secondaryIds) {
          const clash = await validateTestSlot(supabase, { batchId: bid, facultyId: null, classroomId: classroomId || null, date: testDate, startTime, durationMinutes: dur, ignoreTestId: editingId ?? undefined })
          if (clash) {
            const bn = batches.find((b) => b.id === bid)?.name ?? 'another selected batch'
            setCanShift(/class|planned lecture/i.test(clash))
            setMsg({ type: 'error', text: `${bn}: ${clash}` })
            setSaving(false)
            return
          }
        }
      }
      
      const input: TestInput = {
        batch_id: primaryBatchId,
        subject_id: partType === 'Part' ? subjectId : null,
        classroom_id: classroomId,
        faculty_id: facultyId || null,
        name: name.trim(),
        test_date: testDate,
        start_time: startTime,
        duration_minutes: dur,
        test_type: testType,
        part_type: partType,
        created_by: appUser?.id ?? null,
      }
      const res = editingId ? await updateTest(supabase, editingId, input, chapterIds, { testPriority }) : await createTest(supabase, input, chapterIds, { testPriority })
      if (!res.ok) {
        const errMsg = res.error ?? 'Could not save the test.'
        setMsg({ type: 'error', text: errMsg })
        const isClassClash = !testPriority && /class|planned lecture/i.test(errMsg)
        const isRoomClash = !testPriority && /room/i.test(errMsg)
        
        setCanShift(isClassClash)
        setRoomClash(isRoomClash)
        
        if (isClassClash) {
          const cc = await getClashingClass(supabase, { batchId: primaryBatchId, date: testDate, startTime, durationMinutes: dur })
          setClashDetail(cc)
        } else {
          setClashDetail(null)
        }
        
        // Get free windows on same date
        const fw = await getBatchFreeWindows(supabase, { batchId: primaryBatchId, date: testDate, durationMinutes: dur, ignoreTestId: editingId ?? undefined })
        setFreeWindows(fw)
        
        // Get free rooms if room is the issue
        if (isRoomClash && primaryBatch) {
          const freeRms = await getFreeClassrooms(supabase, {
            centreId: primaryBatch.centre_id,
            date: testDate,
            startTime,
            durationMinutes: dur,
            excludeRoomId: classroomId,
            ignoreTestId: editingId ?? undefined,
          })
          setFreeRooms(freeRms)
        }
        
        return
      }
      
      // If we have multiple batches, map them to the test
      if (activeBatchIds.length > 1) {
        const testId = editingId || (res as any).id
        if (testId) {
          const { error: mapError } = await supabase.rpc('map_test_to_batches', {
            test_uuid: testId,
            batch_uuids: activeBatchIds
          })
          if (mapError) {
            console.warn('Failed to map test to multiple batches:', mapError)
          } else if (testPriority) {
            for (const bid of secondaryIds) {
              const r = await shiftPlannerForTest(supabase, bid, testDate, startTime, dur, testId)
              res.shifted = (res.shifted ?? 0) + r.moved
              res.unshiftable = (res.unshiftable ?? 0) + r.unmoved
            }
          }
        }
      }
      
      const shiftNote = res.shifted ? ` ${res.shifted} lecture(s) shifted forward (buffer utilized).` : ''
      const unshiftNote = res.unshiftable ? ` ⚠ ${res.unshiftable} lecture(s) couldn't shift — no buffer left before batch end. Check Edit Planner.` : ''
      const batchNote = activeBatchIds.length > 1 ? ` Mapped to ${activeBatchIds.length} batches.` : ''
      // Always confirm immediately — no send/confirm flow
      const testId = editingId ?? (res as { id?: string }).id
      if (testId && !editingId) await setTestStage(supabase, testId, 'Confirmed')
      setMsg({ type: unshiftNote ? 'info' : 'success', text: (editingId ? 'Test updated.' : 'Test scheduled ✅') + shiftNote + unshiftNote + batchNote })
      resetForm()
      await loadData()
    } catch (err) {
      setMsg({ type: 'error', text: err instanceof Error ? `Something went wrong: ${err.message}` : 'Something went wrong saving the test — please try again.' })
    } finally {
      setSaving(false)
    }
  }

  const changeStage = async (t: TestRow, stage: string) => {
    setBusyId(t.id); setMsg(null)
    const { error } = await setTestStage(supabase, t.id, stage)
    setBusyId(null)
    if (error) return setMsg({ type: 'error', text: error })
    setMsg({ type: 'success', text: `Test ${stage === 'Faculty Assigned' ? 'sent to faculty' : `moved to ${stage}`}.` })
    await loadData()
  }

  useEffect(() => {
    const ids = tests.filter((t) => t.stage === 'Cancelled').map((t) => t.id)
    if (!ids.length) return
    let stop = false
    ;(async () => {
      const { data } = await fetchAllIn<{ id: string; cancel_reason: string | null; cancelled_at: string | null; app_users: unknown }>(ids, (chunk, from, to) => supabase.from('test_schedules')
        .select('id, cancel_reason, cancelled_at, app_users!test_schedules_cancelled_by_fkey(full_name)').in('id', chunk).order('id').range(from, to) as never)
      if (stop) return
      const m: Record<string, { reason: string | null; at: string | null; by: string | null }> = {}
      for (const r of data) m[r.id] = { reason: r.cancel_reason, at: r.cancelled_at, by: one(r.app_users as { full_name: string } | { full_name: string }[] | null)?.full_name ?? null }
      setCancelInfo(m)
    })()
    return () => { stop = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tests])

  // Batches a test is held for (primary + multi-batch mappings).
  const batchesOfTest = (t: TestRow) => Array.from(new Set([t.batch_id, ...(testBatchMappings[t.id] ?? [])]))
  const openCancel = (t: TestRow, batchId: string | null) => { setCancelAsk({ test: t, batchId }); setCancelReason(''); setMsg(null) }
  const askOrRun = (t: TestRow, action: 'edit' | 'delete' | 'cancel') => {
    const bs = batchesOfTest(t)
    if (bs.length <= 1) { if (action === 'edit') startEdit(t); else if (action === 'cancel') openCancel(t, null); else void deleteTest(t); return }
    setScopeAsk({ test: t, action, batchId: filterBatchId && bs.includes(filterBatchId) ? filterBatchId : bs[0] })
  }
  // "Only this batch": give that batch its own copy of the test, then edit /
  // delete just the copy — the other batches keep the original untouched.
  const runForOneBatch = async () => {
    if (!scopeAsk) return
    const { test: t, action, batchId: bid } = scopeAsk
    const bn = batches.find((b) => b.id === bid)?.name ?? 'this batch'
    if (action === 'cancel') { setScopeAsk(null); openCancel(t, bid); return }
    if (action === 'delete' && !confirm(`Delete "${t.name}" for ${bn} only? The other batches keep the test.`)) return
    setScopeAsk(null); setBusyId(t.id); setMsg(null)
    const res = await detachBatchFromTest(supabase, t.id, bid)
    setBusyId(null)
    if (!res.ok || !res.testId) return setMsg({ type: 'error', text: res.error ?? 'Could not separate the test for this batch.' })
    const copy: TestRow = { ...t, id: res.testId, batch_id: bid }
    if (action === 'delete') await deleteTest(copy, true)
    else { await loadData(); startEdit(copy); setMsg({ type: 'info', text: `Editing "${t.name}" for ${bn} only — the other batches keep the original test.` }) }
  }
  const runForAllBatches = () => {
    if (!scopeAsk) return
    const { test: t, action } = scopeAsk
    setScopeAsk(null)
    if (action === 'edit') startEdit(t); else if (action === 'cancel') openCancel(t, null); else void deleteTest(t)
  }

  // Cancel: the test stays on record with its reason. "Only this batch" first
  // gives that batch its own copy, so the other batches keep their test.
  const submitCancel = async () => {
    if (!cancelAsk || !cancelReason.trim()) return
    const { test: t, batchId: bid } = cancelAsk
    setCancelAsk(null); setBusyId(t.id); setMsg(null)
    let id = t.id
    if (bid) {
      const d = await detachBatchFromTest(supabase, t.id, bid)
      if (!d.ok || !d.testId) { setBusyId(null); return setMsg({ type: 'error', text: d.error ?? 'Could not separate the test for this batch.' }) }
      id = d.testId
    }
    const res = await cancelTest(supabase, id, cancelReason, appUser?.id ?? null)
    setBusyId(null)
    if (!res.ok) { await loadData(); return setMsg({ type: 'error', text: res.error ?? 'Could not cancel the test.' }) }
    let note = ''
    if (res.reverted) note += ` ${res.reverted} lecture(s) moved back to their original date.`
    if (res.skipped) note += ` ${res.skipped} lecture(s) couldn't auto-revert (their original slot is now used) — check Edit Planner.`
    setMsg({ type: 'success', text: `Test cancelled and kept on record.${note}` })
    await loadData()
  }
  const undoCancel = async (t: TestRow) => {
    if (!confirm(`Restore "${t.name}"? It will be scheduled again on its original date and time.`)) return
    setBusyId(t.id); setMsg(null)
    const res = await restoreTest(supabase, t.id)
    setBusyId(null)
    if (!res.ok) return setMsg({ type: 'error', text: res.error ?? 'Could not restore the test.' })
    setMsg({ type: 'success', text: 'Test restored.' })
    await loadData()
  }

  const deleteTest = async (t: TestRow, confirmed = false) => {
    if (!confirmed && !confirm(`Delete test "${t.name}"? This cannot be undone and leaves no record.\n\nIf the test was called off, press Cancel here and use "Cancel Test" instead, so it stays on record with its reason.`)) return
    setBusyId(t.id)
    const revert = await revertTestShift(supabase, t.id)
    const { error } = await supabase.from('test_schedules').delete().eq('id', t.id)
    setBusyId(null)
    if (error) return setMsg({ type: 'error', text: error.message })
    let note = ''
    if (revert.reverted) note += ` ${revert.reverted} lecture(s) moved back to their original date.`
    if (revert.skipped) note += ` ${revert.skipped} lecture(s) couldn't auto-revert (their original slot is now used) — check Edit Planner.`
    setMsg({ type: 'success', text: `Test deleted.${note}` })
    await loadData()
  }
  // ---- Bulk CSV upload -----------------------------------------------------
  const downloadBulkTemplate = () => {
    const headers = ['Centre', 'Batch', 'Multiple Batches (same centre)', 'Subject', 'Test Name', 'Date', 'Time', 'Duration', 'Type', 'Scope', 'Chapters (GTT names; use || between subjects)', 'Room', 'Invigilator Email']
    const rows = [
      // Row 1: Full syllabus, single batch
      ['Patna Superclass', '11th 2027 B1', '', '', 'Mock Test 4', '8/24/2026', '1:00 PM', '180', 'Subjective', 'Full', '', '', ''],
      // Row 2: Single-subject Part test
      ['Patna Superclass', '11th 2027 B1', '', 'Economics', 'Economics Part Test 1', '8/31/2026', '1:00 PM', '120', 'Subjective', 'Part', 'Introduction to Micro Economics;Consumer Surplus and Ordinal Utility Analysis', '', ''],
      // Row 3: Multi-subject Part test (Physics + Chemistry) — subjects split by ";", chapter groups split by "||"
      ['Patna Superclass', '11th 2027 B1', '', 'Physics;Chemistry', 'Science Combined Test', '9/7/2026', '10:00 AM', '180', 'Objective', 'Part', 'Units and Measurement;Motion in a Straight Line||Some Basic Concepts of Chemistry;Atomic Structure', '', ''],
      // Row 4: Multi-subject across multiple batches
      ['Patna Superclass', '', '11th 2027 B1;11th 2027 B2', 'Maths;Physics', 'AILET Mock 2', '9/14/2026', '10:00 AM', '120', 'Objective', 'Part', 'Sets and Functions;Trigonometry||Units and Measurement;Laws of Motion', '1 - Study Space', ''],
    ]
    const esc = (c: string) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)
    const lines = [headers.join(','), ...rows.map(r => r.map(esc).join(','))]
    const csv = lines.join('\n')
    const url = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }))
    const a = document.createElement('a'); a.href = url; a.download = 'test-upload-template.csv'; a.click(); URL.revokeObjectURL(url)
  }

  const colIndex = (headers: string[], aliases: string[]) => {
    const h = headers.map((x) => x.toLowerCase().trim())
    for (const a of aliases) {
      // Exact match first
      const i = h.indexOf(a)
      if (i >= 0) return i
      // Starts-with match (handles extra suffixes like "(GTT names; semicolon-separated)")
      const j = h.findIndex(col => col.startsWith(a) || a.startsWith(col))
      if (j >= 0) return j
    }
    return -1
  }

  const chapterCache = useMemo(() => new Map<string, { id: string; name: string }[]>(), [])
  const chaptersOfSubject = async (sid: string) => {
    if (chapterCache.has(sid)) return chapterCache.get(sid)!
    const { data } = await supabase.from('chapters').select('id, name').eq('subject_id', sid)
    const rows = (data ?? []) as { id: string; name: string }[]
    chapterCache.set(sid, rows)
    return rows
  }
  const pickFreeRoom = async (rooms: Classroom[], centreId: string, date: string, time: string, dur: number): Promise<string | null> => {
    if (!rooms.length) return null
    // Use getFreeClassrooms which checks everything (weekly, planner, tests)
    const freeRooms = await getFreeClassrooms(supabase, { centreId, date, startTime: time, durationMinutes: dur })
    // Return first free room from our candidate list
    for (const room of rooms) {
      if (freeRooms.some(fr => fr.id === room.id)) return room.id
    }
    // No free room found — return null so the row shows an error rather than clashing
    return null
  }

  const parseBulk = async (text: string) => {
    setBulkMsg(null); setBulkRows([])
    const raw = parseCsvRows(text)
    if (raw.length < 2) { setBulkMsg({ type: 'error', text: 'The CSV needs a header row and at least one test row.' }); return }
    const headers = raw[0]
    const ci = {
      centre: colIndex(headers, ['centre', 'center']),
      batch: colIndex(headers, ['batch']),
      multiBatch: colIndex(headers, ['multiple batches', 'multiple batches (same centre)', 'multi batch', 'batches']),
      subject: colIndex(headers, ['subject']),
      name: colIndex(headers, ['test name', 'name']),
      date: colIndex(headers, ['date', 'test date']),
      time: colIndex(headers, ['time', 'start time']),
      duration: colIndex(headers, ['duration', 'duration (min)', 'duration(min)', 'minutes']),
      type: colIndex(headers, ['type', 'test type']),
      scope: colIndex(headers, ['scope', 'part type', 'part']),
      chapters: colIndex(headers, ['chapters (gtt names; semicolon-separated)', 'chapters (gtt names, semicolon-separated)', 'chapters', 'chapter']),
      room: colIndex(headers, ['room', 'room no', 'classroom']),
      invig: colIndex(headers, ['invigilator email', 'invigilator', 'faculty email', 'faculty']),
    }
    if (ci.batch < 0 || ci.name < 0 || ci.date < 0) {
      setBulkMsg({ type: 'error', text: 'CSV must have at least Batch, Test Name and Date columns. Download the template.' }); return
    }
    const rows: BulkRow[] = []
    for (let i = 1; i < raw.length; i++) {
      const cells = raw[i]
      if (cells[0]?.trim().startsWith('#')) continue // skip comment rows
      const centreName   = ci.centre >= 0 ? cells[ci.centre]?.trim() ?? '' : ''
      const batchName    = ci.batch >= 0  ? cells[ci.batch]?.trim() ?? '' : ''
      const multiBatchNames = ci.multiBatch >= 0 ? cells[ci.multiBatch]?.trim() ?? '' : ''
      const subjectName  = ci.subject >= 0 ? (cells[ci.subject]?.trim() ?? '') : ''
      const name         = cells[ci.name]?.trim() ?? ''
      const date         = normalizeDate(cells[ci.date]?.trim() ?? '')
      const time         = normalizeTime(cells[ci.time]?.trim() ?? '') ?? '10:00'
      const duration     = parseInt(cells[ci.duration]?.trim() ?? '60', 10)
      const type         = cells[ci.type]?.trim() || 'Objective'
      const scope        = cells[ci.scope]?.trim() === 'Part' ? 'Part' : 'Full'
      const chapterNames = ci.chapters >= 0 ? (cells[ci.chapters]?.trim() ?? '') : ''
      const roomHint = cells[ci.room]?.trim() ?? ''
      const invigEmail = cells[ci.invig]?.trim() ?? ''

      const errors: string[] = []
      
      // Resolve centre to narrow batch search
      let resolvedCentreId: string | null = null
      if (centreName) {
        const foundCentre = centres.find(c => norm(c.name) === norm(centreName))
        if (!foundCentre) errors.push(`Centre "${centreName}" not found`)
        else resolvedCentreId = foundCentre.id
      }

      // Batch pool: filter by centre if provided
      const batchPool = resolvedCentreId
        ? visibleBatches.filter(b => b.centre_id === resolvedCentreId)
        : visibleBatches

      // Handle batch selection - either single batch or multiple batches
      let batchId: string | null = null
      let batchIds: string[] = []
      let batchLabel = ''
      
      if (multiBatchNames) {
        const batchNameList = multiBatchNames.split(';').map(n => n.trim()).filter(Boolean)
        const foundBatches = batchNameList.map(n => batchPool.find(b => norm(b.name) === norm(n)))
        const validBatches = foundBatches.filter(Boolean) as Batch[]
        if (validBatches.length === 0) {
          errors.push(`None of the batches found: ${batchNameList.join(', ')}${resolvedCentreId ? ` in ${centreName}` : ''}`)
        } else {
          const centreIds = new Set(validBatches.map(b => b.centre_id))
          const programIds = new Set(validBatches.map(b => b.program_id))
          if (centreIds.size > 1) errors.push('All batches must be from the same centre')
          else if (programIds.size > 1) errors.push('All batches must be from the same program')
          else {
            batchIds = validBatches.map(b => b.id)
            batchId = validBatches[0].id
            batchLabel = `${validBatches.map(b => b.name).join(', ')} (${validBatches.length} batches)`
          }
        }
      } else if (batchName) {
        const batch = batchPool.find(b => norm(b.name) === norm(batchName))
        if (!batch) errors.push(`Batch "${batchName}" not found${resolvedCentreId ? ` in ${centreName}` : ''}`)
        else { batchId = batch.id; batchIds = [batch.id]; batchLabel = batch.name }
      } else {
        errors.push('Batch name required (Batch column or Multiple Batches column)')
      }

      if (!name) errors.push('Test name is required')
      if (!date) errors.push('Invalid date format')
      if (isNaN(duration) || duration < 15 || duration > 480) errors.push('Duration must be 15-480 minutes')

      // ---------- subject + chapter resolution (single OR multi) ----------
      // Multi-subject syntax:
      //   Subject column  : "Physics;Chemistry"
      //   Chapters column : "Chap1A;Chap1B||ChapA;ChapB"
      //   "||" separates chapter groups — one group per subject, in the same
      //   order as the subjects. A group can be empty ("Physics;Chem||;ChapA")
      //   if you want all-chapters for that subject (not recommended — use Full
      //   scope instead).
      //
      // Single-subject (legacy): Subject = "Physics", Chapters = "Chap1;Chap2"

      const wordOverlap = (a: string, b: string) => {
        const wa = new Set(a.split(/\s+/).filter(w => w.length > 2))
        const wb = new Set(b.split(/\s+/).filter(w => w.length > 2))
        if (wa.size === 0 || wb.size === 0) return 0
        let common = 0
        for (const w of wa) if (wb.has(w)) common++
        return common / Math.min(wa.size, wb.size)
      }

      // Helper: resolve a single subject name → id (uses program/chapter heuristics)
      const resolveSubjectId = async (sName: string, chapHint: string): Promise<string | null> => {
        const { data: found } = await supabase
          .from('subjects').select('id, name, program_id').ilike('name', sName.trim())
        if (!found || found.length === 0) return null
        if (found.length === 1) return found[0].id
        // Disambiguate by program first, then chapter matching
        const batchProgId = batchId
          ? batches.find(b => b.id === batchId)?.program_id
          : batchIds.length > 0 ? batches.find(b => b.id === batchIds[0])?.program_id : null
        const progMatch = batchProgId ? found.find(s => s.program_id === batchProgId) : null
        if (progMatch) return progMatch.id
        if (chapHint) {
          const csvChaps = chapHint.split(';').map(n => n.trim()).filter(Boolean)
          let bestId: string | null = null, bestScore = 0
          for (const subj of found) {
            const { data: chaps } = await supabase.from('chapters').select('name').eq('subject_id', subj.id).limit(10)
            if (!chaps?.length) continue
            let score = 0
            for (const csvCh of csvChaps.slice(0, 5)) {
              const nc = norm(csvCh)
              if (chaps.some(ch => norm(ch.name).includes(nc) || nc.includes(norm(ch.name)) ||
                norm(ch.name).split(' ').filter(w => w.length > 2).some(w => nc.includes(w)))) score++
            }
            if (score > bestScore) { bestScore = score; bestId = subj.id }
          }
          return bestId || found[0].id
        }
        return found[0].id
      }

      // Helper: match a list of chapter-name strings to DB chapter IDs for one subject
      const resolveChapterIds = async (
        sid: string, sDisplayName: string, chapNameList: string[]
      ): Promise<{ found: string[]; missing: string[]; availableHint: string }> => {
        const subjectChapters = await chaptersOfSubject(sid)
        const found: string[] = [], missing: string[] = []
        for (const cn of chapNameList) {
          const normCn = norm(cn)
          const match = subjectChapters.find(ch => norm(ch.name) === normCn)
            ?? subjectChapters.find(ch => norm(ch.name).includes(normCn) || normCn.includes(norm(ch.name)))
            ?? subjectChapters.find(ch => wordOverlap(normCn, norm(ch.name)) >= 0.6)
          if (match) found.push(match.id)
          else missing.push(cn)
        }
        const availableHint = subjectChapters.slice(0, 5).map(c => c.name).join('; ') + (subjectChapters.length > 5 ? '...' : '')
        return { found, missing, availableHint }
      }

      // Split subject names and chapter groups
      const subjectNameList = scope === 'Part'
        ? subjectName.split(';').map(s => s.trim()).filter(Boolean)
        : []
      // "||" separates chapter groups matching each subject; ";" separates chapters within a group
      const chapterGroups: string[] = scope === 'Part'
        ? chapterNames.split('||').map(g => g.trim())
        : []
      // Pad groups so every subject has a corresponding group (empty string = no chapters specified)
      while (chapterGroups.length < subjectNameList.length) chapterGroups.push('')

      let subjectId: string | null = null
      const subjectIds: string[] = []
      const subjectChapterMap: BulkRow['subjectChapterMap'] = []
      let chapterIds: string[] = []

      if (scope === 'Part') {
        if (subjectNameList.length === 0) {
          errors.push('Subject required for Part tests')
        } else {
          for (let si = 0; si < subjectNameList.length; si++) {
            const sName = subjectNameList[si]
            const chapGroup = chapterGroups[si] ?? ''

            const sid = await resolveSubjectId(sName, chapGroup)
            if (!sid) {
              errors.push(`Subject "${sName}" not found in GTT`)
              continue
            }
            subjectIds.push(sid)

            const chapNameList = chapGroup.split(';').map(n => n.trim()).filter(Boolean)
            if (chapNameList.length === 0) {
              // No chapters specified for this subject
              const subjectChapters = await chaptersOfSubject(sid)
              const availableHint = subjectChapters.slice(0, 5).map(c => c.name).join('; ') + (subjectChapters.length > 5 ? '...' : '')
              errors.push(`Chapters required for "${sName}" — GTT chapters: ${availableHint}`)
              continue
            }

            const { found, missing, availableHint } = await resolveChapterIds(sid, sName, chapNameList)
            if (missing.length > 0) {
              errors.push(`[${sName}] Chapters not found in GTT: "${missing.join('", "')}" — GTT chapters: ${availableHint}`)
            }
            if (found.length > 0) {
              subjectChapterMap.push({
                subjectId: sid,
                subjectName: sName,
                chapterIds: found,
                // keep only the names that successfully resolved (same-index as found)
                chapterNames: chapNameList.filter((cn) => !missing.includes(cn)),
              })
              chapterIds.push(...found)
            }
          }

          // For the test_schedules record: null when multi-subject, single id when one subject
          subjectId = subjectIds.length === 1 ? subjectIds[0] : null
        }
      }

      let facultyId: string | null = null
      if (invigEmail) {
        const fac = faculty.find(f => f.id === invigEmail)
        if (!fac) errors.push(`Faculty "${invigEmail}" not found`)
        else facultyId = fac.id
      }

      rows.push({
        line: i + 1, raw: cells, batchId, batchIds, batchLabel,
        subjectId, subjectIds, subjectChapterMap,
        scope, name, date, time, duration, testType: type,
        chapterIds, facultyId, classroomId: null, roomAutoAssigned: false, errors,
        status: errors.length ? 'error' : 'free', clashNote: null, completion: null,
      })
    }

    // Validate slots and assign rooms
    for (const row of rows) {
      if (row.status === 'error' || !row.date || (!row.batchId && row.batchIds.length === 0)) continue

      // For multi-batch rows, batchId may be null — use first of batchIds
      if (!row.batchId && row.batchIds.length > 0) row.batchId = row.batchIds[0]

      const primaryBatch = batches.find(b => b.id === row.batchId)
      if (!primaryBatch) continue

      // Auto-assign room FIRST — so slot validation also checks room availability
      const centreRooms = classrooms.filter(r => r.centre_id === primaryBatch.centre_id && r.is_active)
      const assignedRoomId = await pickFreeRoom(centreRooms, primaryBatch.centre_id, row.date, row.time!, row.duration)
      if (assignedRoomId) {
        row.classroomId = assignedRoomId
        row.roomAutoAssigned = true
      } else if (centreRooms.length === 0) {
        row.status = 'error'
        row.errors.push('No active classrooms found at this centre')
        continue
      } else {
        // All rooms busy — mark error with clear message
        row.status = 'error'
        row.errors.push(`No free room at ${primaryBatch.centre_id ? centres.find(c => c.id === primaryBatch.centre_id)?.name ?? 'this centre' : 'this centre'} at ${row.time} on ${row.date} — all ${centreRooms.length} room(s) are booked`)
        continue
      }

      const clash = await validateTestSlot(supabase, {
        batchId: row.batchId!, date: row.date, startTime: row.time!, durationMinutes: row.duration,
        facultyId: row.facultyId, classroomId: row.classroomId
      }, { testPriority: true })
      if (clash) {
        row.status = 'error'
        row.errors.push(`Test clash: ${clash}`)
        continue
      }

      const classClash = await getClashingClass(supabase, {
        batchId: row.batchId!, date: row.date, startTime: row.time!, durationMinutes: row.duration
      })
      if (classClash) {
        row.status = 'shift'
        row.clashNote = `Clashes with ${classClash.subject_name} (${formatTime(classClash.start_time)}) — lectures will shift to buffers`
      }

      // Syllabus completion check for Part tests
      if (row.scope === 'Part' && row.subjectId && row.chapterIds.length > 0) {
        const comp = await getTestCompletion(supabase, {
          batchId: row.batchId!,
          byDate: row.date,
          partType: 'Part',
          subjectId: row.subjectId,
          chapterIds: row.chapterIds,
          programId: primaryBatch.program_id,
        })
        row.completion = comp
      }
    }

    setBulkRows(rows)
    setBulkMsg({ type: 'success', text: `Parsed ${rows.length} test(s). Review below, then click "Import All".` })
  }

  const bulkImport = async () => {
    if (bulkRows.length === 0) return
    setBulkBusy(true); setBulkMsg(null)
    let created = 0, skipped = 0, errCount = 0
    for (const row of bulkRows) {
      if (row.status === 'error') { skipped++; continue }
      try {
        const input: TestInput = {
          batch_id: row.batchId || row.batchIds[0],
          // Multi-subject Part tests store subject_id as null on the main record;
          // chapters are attached via test_chapters (one row per chapter, covering
          // all subjects). Single-subject Part tests keep their subject_id set.
          subject_id: row.subjectId,
          classroom_id: row.classroomId,
          faculty_id: row.facultyId,
          name: row.name,
          test_date: row.date!,
          start_time: row.time!,
          duration_minutes: row.duration,
          test_type: row.testType,
          part_type: row.scope,
          created_by: appUser?.id ?? null,
        }
        const testPriority = true // Always use test priority — classes/lectures will be shifted
        // chapterIds already contains the combined list of all subjects' chapters
        const res = await createTest(supabase, input, row.chapterIds, { testPriority })
        if (res.ok) {
          const testId = (res as { id?: string }).id
          if (testId) {
            // Always confirm immediately — no faculty send/confirm flow
            await setTestStage(supabase, testId, 'Confirmed')
            // Multi-batch: map remaining batches to the test
            if (row.batchIds.length > 1) {
              await supabase.rpc('map_test_to_batches', { test_uuid: testId, batch_uuids: row.batchIds })
            }
          }
          created++
        } else {
          const subjectHint = row.subjectIds.length > 1
            ? `subjects: ${row.subjectChapterMap.map(s => s.subjectName).join(', ')}`
            : row.subjectId ? `subject_id: ${row.subjectId}` : ''
          console.error('createTest failed row', row.line, row.name, row.date, subjectHint, ':', res.error)
          // Surface the actual DB error in the UI row
          row.status = 'error'
          row.errors = [...row.errors, res.error ?? 'Unknown error']
          errCount++
        }
      } catch (err: unknown) {
        errCount++
        const errMsg = err instanceof Error ? err.message : String(err)
        console.error('bulkImport error for row', row.line, ':', errMsg)
        row.status = 'error'
        row.errors = [...row.errors, errMsg]
      }
    }
    setBulkBusy(false)
    // Keep failed rows visible so user can see what went wrong
    const failedRows = bulkRows.filter(r => r.status === 'error' && r.errors.length > 0)
    setBulkRows(failedRows.length > 0 ? failedRows : [])
    setBulkMsg({
      type: errCount > 0 ? (created > 0 ? 'info' : 'error') : 'success',
      text: `Import complete: ${created} created, ${skipped} skipped (errors), ${errCount} failed.` +
        (failedRows.length > 0 ? ` ↓ Failed rows shown below with reasons.` : '')
    })
    await loadData()
  }
  // ---- Filtering / Search ---------------------------------------------------
  const filteredTests = useMemo(() => {
    const fc = filterCentre, fb = filterBatchId, ts = testSearch.toLowerCase().trim()
    return visibleTests.filter((t) => {
      // A multi-batch test belongs to every centre any of its batches is at.
      if (fc && ![t.batch_id, ...(testBatchMappings[t.id] || [])].some((id) => batches.find((b) => b.id === id && b.centre_id === fc))) return false
      if (fb && t.batch_id !== fb && !(testBatchMappings[t.id] || []).includes(fb)) return false
      if (ts && !t.name.toLowerCase().includes(ts)) return false
      return true
    })
  }, [visibleTests, filterCentre, filterBatchId, testSearch, batches, testBatchMappings])

  const filteredCentres = useMemo(() => centres.filter((c) => allowedCentreIds.has(c.id)), [centres, allowedCentreIds])

  // Record of cancelled tests: same centre/batch/search filters + a date range.
  const cancelledTests = useMemo(() => filteredTests
    .filter((t) => t.stage === 'Cancelled' && (!cancelFrom || t.test_date >= cancelFrom) && (!cancelTo || t.test_date <= cancelTo))
    .sort((a, b) => b.test_date.localeCompare(a.test_date)), [filteredTests, cancelFrom, cancelTo])
  const centresOfTest = (t: TestRow) => Array.from(new Set(batchesOfTest(t).map((id) => batches.find((b) => b.id === id)?.centre_id).filter((x): x is string => !!x)))
  const centreName = (id: string) => centres.find((c) => c.id === id)?.name ?? '—'
  const cancelledByCentre = (() => {
    const m = new Map<string, number>()
    for (const t of cancelledTests) for (const c of centresOfTest(t)) m.set(c, (m.get(c) ?? 0) + 1)
    return Array.from(m.entries()).map(([id, n]) => ({ id, name: centreName(id), n })).sort((a, b) => b.n - a.n)
  })()
  const exportCancelled = () => {
    const cell = (v: string | number | null | undefined) => { const x = v == null ? '' : String(v); return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x }
    const head = ['Centre', 'Test', 'Test date', 'Batch(es)', 'Type', 'Reason', 'Cancelled by', 'Cancelled on']
    const rows = cancelledTests.map((t) => {
      const c = cancelInfo[t.id]
      return [centresOfTest(t).map(centreName).join(' / '), t.name, t.test_date, getTestBatchNames(t.id, t.batch_id), `${t.test_type} · ${t.part_type}`, c?.reason ?? '', c?.by ?? '', c?.at ? new Date(c.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '']
    })
    const url = URL.createObjectURL(new Blob(['\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8;' }))
    const a = document.createElement('a'); a.href = url; a.download = 'cancelled-tests.csv'; a.click(); URL.revokeObjectURL(url)
  }
  const filteredBatches = useMemo(() => {
    if (!filterCentre) return visibleBatches
    return visibleBatches.filter((b) => b.centre_id === filterCentre)
  }, [visibleBatches, filterCentre])
  // Batches in the form, filtered by the form centre picker
  const formCentreBatches = useMemo(() => {
    if (!formCentre) return visibleBatches
    return visibleBatches.filter((b) => b.centre_id === formCentre)
  }, [visibleBatches, formCentre])

  return (
    <div className="p-4 max-w-full mx-auto">
      <PageHeader title="Test Scheduler" description="Schedule, manage and track academic tests across batches" />
      
      {msg && <Alert type={msg.type}>{msg.text}</Alert>}

      <div className="flex gap-4 mb-6">
        {canSchedule && <BtnPrimary onClick={() => { resetForm(); setShowForm(true) }}>+ New Test</BtnPrimary>}
        {canSchedule && <BtnSecondary onClick={() => setShowBulk(true)}>📄 Bulk Upload</BtnSecondary>}
      </div>

      {/* ---- Test Form -------------------------------------------------------- */}
      {showForm && (
        <Card className="mb-6">
          <h3 className="text-xl font-semibold mb-4">{editingId ? 'Edit Test' : 'New Test'}</h3>
          <form onSubmit={submit} className="grid grid-cols-1 lg:grid-cols-2 gap-4">

            {/* Centre picker — narrows the batch list */}
            <div className="lg:col-span-2">
              <label className="block text-sm font-medium mb-1">Centre</label>
              <select value={formCentre} onChange={(e) => { setFormCentre(e.target.value); setBatchId(''); setSelectedBatches(new Set()) }}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
                <option value="">All centres</option>
                {filteredCentres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>

            {/* Batch Selection */}
            <div className="lg:col-span-2">
              <label className="block text-sm font-medium mb-2">📚 Batch(es) *</label>

              {/* Multi-batch selection */}
              <div className="mb-3">
                <div className="flex items-center gap-2 mb-2">
                  <label className="text-sm font-medium text-gray-700">Select Batches</label>
                  <span className="px-2 py-1 bg-blue-100 text-blue-700 text-xs rounded-full">Recommended</span>
                </div>
                <div className="max-h-32 overflow-y-auto border rounded-lg p-2 bg-gray-50">
                  {formCentreBatches.map((b) => (
                    <label key={b.id} className="flex items-center gap-2 cursor-pointer hover:bg-white p-2 rounded text-sm">
                      <input
                        type="checkbox"
                        checked={selectedBatches.has(b.id)}
                        onChange={() => toggleBatch(b.id)}
                        className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="font-medium text-gray-900 truncate">{b.name}</div>
                        <div className="text-xs text-gray-500 truncate">📍 {centres.find((c) => c.id === b.centre_id)?.name ?? ''}</div>
                      </div>
                      {selectedBatches.has(b.id) && <span className="text-green-600 text-sm">✓</span>}
                    </label>
                  ))}
                </div>
                {selectedBatches.size > 0 && (
                  <div className="mt-2 p-2 bg-green-50 rounded border border-green-200">
                    <p className="text-xs text-green-700 font-medium">
                      ✓ Selected ({selectedBatches.size}): {Array.from(selectedBatches).map(id => batches.find(b => b.id === id)?.name).slice(0, 3).join(', ')}{selectedBatches.size > 3 ? ` +${selectedBatches.size - 3} more` : ''}
                    </p>
                  </div>
                )}
              </div>

              {/* Single batch fallback */}
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <label className="text-sm font-medium text-gray-600">Single Batch</label>
                  <span className="px-2 py-1 bg-gray-100 text-gray-600 text-xs rounded-full">Legacy</span>
                </div>
                <select
                  value={batchId}
                  onChange={(e) => {
                    setBatchId(e.target.value)
                    if (e.target.value) {
                      setSelectedBatches(new Set())
                    }
                  }}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm"
                  disabled={selectedBatches.size > 0}
                >
                  <option value="">Select single batch...</option>
                  {formCentreBatches.map((b) => <option key={b.id} value={b.id}>{b.name} — {centres.find((c) => c.id === b.centre_id)?.name ?? ''}</option>)}
                </select>
              </div>
            </div>

            {/* Test Details */}
            <div>
              <label className="block text-sm font-medium mb-1">Test Name *</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Weekly Test 5"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Test Date *</label>
              <input
                type="date"
                value={testDate}
                onChange={(e) => setTestDate(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Start Time</label>
              <input
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Duration (minutes)</label>
              <input
                type="number"
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
                min="15"
                max="480"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Test Type</label>
              <select
                value={testType}
                onChange={(e) => setTestType(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="Objective">Objective</option>
                <option value="Subjective">Subjective</option>
                <option value="Mixed">Mixed</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Scope</label>
              <select
                value={partType}
                onChange={(e) => setPartType(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="Full">Full Syllabus</option>
                <option value="Part">Specific Chapters</option>
              </select>
            </div>

            {/* Subject Selection for Part Tests */}
            {partType === 'Part' && (
              <div>
                <label className="block text-sm font-medium mb-1">Subject *</label>
                <select
                  value={subjectId}
                  onChange={(e) => setSubjectId(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  required
                >
                  <option value="">Select subject...</option>
                  {formSubjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
            )}

            {/* Chapter Selection */}
            {partType === 'Part' && eligible.length > 0 && (
              <div className="lg:col-span-2">
                <label className="block text-sm font-medium mb-2">Chapters *</label>
                {loadingChapters ? (
                  <div className="text-gray-500">Loading chapters...</div>
                ) : (
                  <div className="max-h-32 overflow-y-auto border rounded-lg p-3 bg-gray-50">
                    {eligible.map((ch) => (
                      <label key={ch.chapter_id} className="flex items-center gap-2 cursor-pointer hover:bg-white p-1 rounded">
                        <input
                          type="checkbox"
                          checked={selectedChapters.has(ch.chapter_id)}
                          onChange={() => toggleChapter(ch.chapter_id)}
                          className="rounded border-gray-300"
                        />
                        <span className="text-sm">{ch.name}</span>
                        {ch.pct != null && (
                          <span className={`text-xs px-2 py-1 rounded ${ch.pct >= 60 ? 'bg-green-100 text-green-800' : 'bg-yellow-100 text-yellow-800'}`}>
                            {ch.pct}% taught
                          </span>
                        )}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Faculty Selection */}
            <div>
              <label className="block text-sm font-medium mb-1">Invigilator</label>
              <select
                value={facultyId}
                onChange={(e) => setFacultyId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="">Auto-assign</option>
                {formFaculty.map((f) => (
                  <option key={f.id} value={f.id} disabled={!!(freeFacultyIds && !freeFacultyIds.has(f.id))}>
                    {f.full_name} {f.faculty_type ? `(${f.faculty_type})` : ''} {freeFacultyIds && !freeFacultyIds.has(f.id) ? ' - busy' : ''}
                  </option>
                ))}
              </select>
            </div>

            {/* Classroom Selection */}
            <div>
              <label className="block text-sm font-medium mb-1">Classroom *</label>
              <select
                value={classroomId}
                onChange={(e) => setClassroomId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                required
              >
                <option value="">Select classroom...</option>
                {formRooms.map((c) => <option key={c.id} value={c.id}>{roomLabel(c)}</option>)}
              </select>
            </div>

            {/* Form Actions */}
            <div className="lg:col-span-2 flex flex-wrap gap-2 pt-4 border-t">
              <BtnPrimary type="submit" disabled={saving} className="text-sm">
                {saving ? 'Scheduling…' : editingId ? 'Update Test' : '✅ Schedule Test'}
              </BtnPrimary>

              {canShift && (
                <BtnPrimary
                  type="button"
                  onClick={() => doSubmit(true)}
                  disabled={saving}
                  className="bg-orange-600 hover:bg-orange-700 text-sm"
                >
                  {saving ? 'Scheduling…' : 'Schedule & Shift Classes'}
                </BtnPrimary>
              )}

              <BtnSecondary type="button" onClick={resetForm} className="text-sm">
                Cancel
              </BtnSecondary>
            </div>

            {/* Conflict Information */}
            {clashDetail && (
              <div className="lg:col-span-2 p-4 bg-amber-50 border border-amber-200 rounded-lg">
                <h4 className="font-medium text-amber-800 mb-2">📚 Class Conflict Detected</h4>
                <p className="text-sm text-amber-700 mb-2">
                  {clashDetail.subject_name} is scheduled {formatTime(clashDetail.start_time)}–{formatTime(
                    new Date(new Date(`2000-01-01T${clashDetail.start_time}:00`).getTime() + clashDetail.duration_minutes * 60000)
                      .toTimeString().slice(0, 5)
                  )}
                </p>
                <div className="text-sm text-amber-600 space-y-1">
                  <p><strong>What happens when you "Schedule (Shift Classes)":</strong></p>
                  <ul className="list-disc list-inside ml-2 space-y-1">
                    <li>Conflicting class will move to the next available buffer slot</li>
                    <li>One buffer slot will be utilized from the batch's reserved capacity</li>
                    <li>All subsequent classes remain on their scheduled dates</li>
                    <li>Test gets confirmed and scheduled at your chosen time</li>
                  </ul>
                </div>
              </div>
            )}

            {freeWindows.length > 0 && (
              <div className="lg:col-span-2 p-4 bg-blue-50 border border-blue-200 rounded-lg">
                <h4 className="font-medium text-blue-800 mb-2">Suggested Free Times</h4>
                <div className="flex flex-wrap gap-2">
                  {freeWindows.slice(0, 6).map((fw, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setStartTime(fw.start)}
                      className="px-3 py-1 bg-blue-100 text-blue-800 text-sm rounded hover:bg-blue-200"
                    >
                      {formatTime(fw.start)}–{formatTime(fw.end)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {freeRooms.length > 0 && roomClash && (
              <div className="lg:col-span-2 p-4 bg-purple-50 border border-purple-200 rounded-lg">
                <h4 className="font-medium text-purple-800 mb-2">Alternative Rooms Available</h4>
                <div className="flex flex-wrap gap-2">
                  {freeRooms.slice(0, 4).map((room) => (
                    <button
                      key={room.id}
                      type="button"
                      onClick={() => setClassroomId(room.id)}
                      className="px-3 py-1 bg-purple-100 text-purple-800 text-sm rounded hover:bg-purple-200"
                    >
                      {room.room_no ? `${room.room_no} · ${room.name}` : room.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </form>
        </Card>
      )}
      {/* ---- Bulk Upload Modal ------------------------------------------------ */}
      {showBulk && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-6xl max-h-[90vh] overflow-auto">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-xl font-semibold">Bulk Test Upload</h3>
              <button onClick={() => setShowBulk(false)} className="text-gray-500 hover:text-gray-700 text-xl">×</button>
            </div>

            {bulkMsg && <Alert type={bulkMsg.type}>{bulkMsg.text}</Alert>}

            {/* Formatting guide */}
            <div className="mb-4 p-3 bg-neutral-50 border border-neutral-200 rounded-lg text-xs">
              <p className="font-semibold text-neutral-700 mb-2">📋 CSV Format Guide — Download template for examples</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
                {[
                  ['Centre', 'Exact centre name', 'Patna Superclass'],
                  ['Batch', 'Exact batch name (single)', '11th 2027 B1'],
                  ['Multiple Batches', 'Semicolon-separated, same centre', '11th 2027 B1;11th 2027 B2'],
                  ['Subject', 'One subject, or semicolon-separated for multi', 'Physics;Chemistry'],
                  ['Test Name', 'Any name', 'Mock Test 4'],
                  ['Date', 'MM/DD/YYYY or YYYY-MM-DD', '8/24/2026  or  2026-08-24'],
                  ['Time', '12-hr or 24-hr', '1:00 PM  or  13:00'],
                  ['Duration', 'In minutes', '180'],
                  ['Scope', 'Full or Part', 'Part'],
                  ['Chapters', 'Single subject: Chap1;Chap2 — Multi-subject: group per subject separated by ||', 'Chap A;Chap B||Chap X;Chap Y'],
                ].map(([col, fmt, ex]) => (
                  <div key={col} className="flex gap-1 items-baseline py-0.5">
                    <span className="font-semibold text-neutral-700 w-32 shrink-0">{col}:</span>
                    <span className="text-neutral-500">{fmt} — <span className="font-mono text-violet-700">{ex}</span></span>
                  </div>
                ))}
              </div>
              <div className="mt-2 space-y-1">
                <p className="text-amber-600">⚠ Chapter names must match GTT (Concept Tags). Separate chapters within a subject with <code className="bg-neutral-200 px-1 rounded">;</code></p>
                <p className="text-blue-600">💡 Multi-subject Part test: list subjects as <code className="bg-neutral-200 px-1 rounded">Physics;Chemistry</code> and chapters as <code className="bg-neutral-200 px-1 rounded">Chap1;Chap2||ChapA;ChapB</code> — each group after <code className="bg-neutral-200 px-1 rounded">||</code> matches the corresponding subject.</p>
              </div>
            </div>

            <div className="mb-4 flex gap-3">
              <BtnSecondary onClick={downloadBulkTemplate}>
                📥 Download Template (with examples)
              </BtnSecondary>
              
              <div>
                <label className="block text-sm font-medium mb-2">Upload CSV File</label>
                <div className="flex items-center gap-3">
                  <input
                    type="file"
                    accept=".csv"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) {
                        const reader = new FileReader()
                        reader.onload = (ev) => {
                          const text = ev.target?.result as string
                          if (text) parseBulk(text)
                        }
                        reader.readAsText(file)
                      }
                    }}
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  />
                  {bulkRows.length > 0 && (
                    <div className="text-sm text-gray-600">
                      {bulkRows.length} test(s) parsed
                    </div>
                  )}
                </div>
                
                {/* CSV Content Preview */}
                {bulkRows.length > 0 && (
                  <div className="mt-3 p-3 bg-gray-50 border rounded-lg">
                    <h4 className="font-medium text-gray-800 mb-2">CSV Content Preview</h4>
                    <div className="text-sm text-gray-600 space-y-1">
                      <div>📄 <strong>Total Tests:</strong> {bulkRows.length}</div>
                      <div>✅ <strong>Ready to Import:</strong> {bulkRows.filter(r => r.status !== 'error').length}</div>
                      <div>❌ <strong>Errors:</strong> {bulkRows.filter(r => r.status === 'error').length}</div>
                      <div>⚠️ <strong>Will Shift Classes:</strong> {bulkRows.filter(r => r.status === 'shift').length}</div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {bulkRows.length > 0 && (
              <div>
                <div className="flex gap-3 mb-4">
                  <BtnPrimary onClick={bulkImport} disabled={bulkBusy || bulkRows.every(r => r.status === 'error')}>
                    {bulkBusy ? 'Importing...' : `Import ${bulkRows.filter(r => r.status !== 'error').length} Test(s)`}
                  </BtnPrimary>
                  <BtnSecondary onClick={() => setBulkRows([])}>Clear</BtnSecondary>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse border border-gray-300 text-sm">
                    <thead>
                      <tr className="bg-gray-50">
                        <th className="border border-gray-300 px-3 py-2 text-left">Line</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Batch(es)</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Test Name</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Date & Time</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Room</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Status</th>
                        <th className="border border-gray-300 px-3 py-2 text-left">Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bulkRows.map((row, i) => (
                        <tr key={i} className={
                          row.status === 'error' ? 'bg-red-50 border-red-200' : 
                          row.status === 'shift' ? 'bg-yellow-50 border-yellow-200' : 
                          'bg-green-50 border-green-200'
                        }>
                          <td className="border border-gray-300 px-3 py-2 font-mono text-xs">{row.line}</td>
                          <td className="border border-gray-300 px-3 py-2">
                            <div className="font-medium">{row.batchLabel}</div>
                            {row.batchIds.length > 1 && (
                              <div className="text-xs text-blue-600 mt-1">Multi-batch: {row.batchIds.length} batches</div>
                            )}
                          </td>
                          <td className="border border-gray-300 px-3 py-2 font-medium">
                            <div>{row.name}</div>
                            {row.scope === 'Part' && row.subjectChapterMap.length > 0 && (
                              <div className="text-xs text-violet-600 mt-0.5">
                                {row.subjectChapterMap.length > 1
                                  ? `${row.subjectChapterMap.length} subjects: ${row.subjectChapterMap.map(s => s.subjectName).join(', ')}`
                                  : row.subjectChapterMap[0].subjectName}
                              </div>
                            )}
                            {row.scope === 'Full' && (
                              <div className="text-xs text-gray-400 mt-0.5">Full syllabus</div>
                            )}
                          </td>
                          <td className="border border-gray-300 px-3 py-2">
                            <div>{row.date}</div>
                            <div className="text-xs text-gray-600">{row.time} ({row.duration}m)</div>
                          </td>
                          <td className="border border-gray-300 px-3 py-2">
                            {row.classroomId ? (
                              <div>
                                {classrooms.find(c => c.id === row.classroomId)?.name || 'Unknown Room'}
                                {row.roomAutoAssigned && (
                                  <div className="text-xs text-blue-600">Auto-assigned</div>
                                )}
                              </div>
                            ) : (
                              <span className="text-gray-400">No room</span>
                            )}
                          </td>
                          <td className="border border-gray-300 px-3 py-2">
                            <span className={`inline-flex px-2 py-1 rounded-full text-xs font-medium ${
                              row.status === 'error' ? 'bg-red-100 text-red-800' :
                              row.status === 'shift' ? 'bg-yellow-100 text-yellow-800' :
                              'bg-green-100 text-green-800'
                            }`}>
                              {row.status === 'error' ? '❌ Error' : row.status === 'shift' ? '⚠️ Will Shift' : '✅ Ready'}
                            </span>
                          </td>
                          <td className="border border-gray-300 px-3 py-2">
                            {row.errors.length > 0 ? (
                              <div className="space-y-1">
                                {row.errors.map((error, idx) => (
                                  <div key={idx} className="text-red-600 text-xs">
                                    <span className="font-medium">•</span> {error}
                                    {/already has another test/i.test(error) && <span className="text-orange-600 block ml-3">→ Change the date or time in CSV</span>}
                                    {/room is booked/i.test(error) && <span className="text-orange-600 block ml-3">→ All rooms busy at this time — change time or date</span>}
                                    {/No free room/i.test(error) && <span className="text-orange-600 block ml-3">→ Change time or date so a room is free</span>}
                                    {/not found in GTT/i.test(error) && <span className="text-orange-600 block ml-3">→ Check chapter names in Admin → Syllabus</span>}
                                    {/not found/i.test(error) && !/GTT/i.test(error) && <span className="text-orange-600 block ml-3">→ Check spelling in CSV matches exactly</span>}
                                  </div>
                                ))}
                              </div>
                            ) : row.clashNote ? (
                              <div className="text-yellow-600 text-xs">⚠️ {row.clashNote}</div>
                            ) : row.completion && row.completion.pct < 60 ? (
                              <div className="text-yellow-600 text-xs">⚠️ Only {row.completion.pct}% syllabus taught</div>
                            ) : row.subjectChapterMap.length > 1 ? (
                              <div className="text-green-600 text-xs space-y-0.5">
                                {row.subjectChapterMap.map((s) => (
                                  <div key={s.subjectId}>✅ <span className="font-medium">{s.subjectName}</span>: {s.chapterIds.length} chapter{s.chapterIds.length !== 1 ? 's' : ''}</div>
                                ))}
                              </div>
                            ) : (
                              <div className="text-green-600 text-xs">✅ Ready to schedule</div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  
                  {/* Bulk Import Summary */}
                  <div className="mt-4 p-4 bg-blue-50 border border-blue-200 rounded-lg">
                    <h4 className="font-medium text-blue-800 mb-2">📋 Import Summary</h4>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                      <div className="text-center">
                        <div className="text-2xl font-bold text-gray-800">{bulkRows.length}</div>
                        <div className="text-gray-600">Total Tests</div>
                      </div>
                      <div className="text-center">
                        <div className="text-2xl font-bold text-green-600">{bulkRows.filter(r => r.status !== 'error').length}</div>
                        <div className="text-gray-600">Ready to Import</div>
                      </div>
                      <div className="text-center">
                        <div className="text-2xl font-bold text-yellow-600">{bulkRows.filter(r => r.status === 'shift').length}</div>
                        <div className="text-gray-600">Will Shift Classes</div>
                      </div>
                      <div className="text-center">
                        <div className="text-2xl font-bold text-red-600">{bulkRows.filter(r => r.status === 'error').length}</div>
                        <div className="text-gray-600">Errors to Fix</div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* ---- Test List Filters ------------------------------------------------ */}
      <div className="flex gap-4 mb-6 flex-wrap items-end">
        <div>
          <label className="block text-sm font-medium mb-1">Centre</label>
          <select
            value={filterCentre}
            onChange={(e) => { setFilterCentre(e.target.value); setFilterBatchId('') }}
            className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
          >
            <option value="">All centres</option>
            {filteredCentres.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Batch</label>
          <select
            value={filterBatchId}
            onChange={(e) => setFilterBatchId(e.target.value)}
            className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
          >
            <option value="">All batches</option>
            {filteredBatches.map((b) => <option key={b.id} value={b.id}>{batchLabel(b)}</option>)}
          </select>
        </div>

        <div>
          <label className="block text-sm font-medium mb-1">Search</label>
          <input
            type="text"
            value={testSearch}
            onChange={(e) => setTestSearch(e.target.value)}
            placeholder="Search test names..."
            className="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
          />
        </div>

        {/* Export CSV — only shown when a batch is selected */}
        {filterBatchId && filteredTests.length > 0 && (
          <div className="ml-auto self-end">
            <button
              onClick={() => exportTestsCSV(filteredTests)}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold rounded-lg flex items-center gap-2"
            >
              ⬇ Export CSV
            </button>
          </div>
        )}
      </div>

      {/* ---- Cancelled tests record ------------------------------------------ */}
      <div className="mb-4">
        <button onClick={() => setShowCancelled((v) => !v)} className={`px-4 py-2 text-sm font-semibold rounded-lg border ${showCancelled ? 'bg-red-600 border-red-600 text-white' : 'bg-white border-red-200 text-red-700 hover:bg-red-50'}`}>
          🚫 Cancelled Tests ({visibleTests.filter((t) => t.stage === 'Cancelled').length})
        </button>
      </div>
      {showCancelled && (
        <div className="mb-6 rounded-xl border border-red-200 bg-white overflow-hidden">
          <div className="px-4 py-3 border-b border-red-100 bg-red-50/50 flex flex-wrap items-end gap-3">
            <div className="font-semibold text-neutral-950 mr-auto self-center">Cancelled tests record <span className="text-xs font-normal text-neutral-500">· uses the Centre / Batch / Search filters above</span></div>
            <div><label className="block text-xs font-medium text-neutral-500 mb-1">Test date from</label><input type="date" value={cancelFrom} onChange={(e) => setCancelFrom(e.target.value)} className="px-2 py-1.5 border border-gray-300 rounded-lg text-sm" /></div>
            <div><label className="block text-xs font-medium text-neutral-500 mb-1">to</label><input type="date" value={cancelTo} onChange={(e) => setCancelTo(e.target.value)} className="px-2 py-1.5 border border-gray-300 rounded-lg text-sm" /></div>
            <button onClick={exportCancelled} disabled={!cancelledTests.length} className="px-3 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-neutral-300 text-white text-sm font-semibold rounded-lg">⬇ Download CSV</button>
          </div>
          {cancelledTests.length === 0 ? (
            <p className="p-6 text-center text-sm text-neutral-400">No cancelled tests for these filters.</p>
          ) : (
            <>
              <div className="px-4 py-3 flex flex-wrap gap-2 border-b border-neutral-100">
                <span className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-sm font-bold">Total {cancelledTests.length}</span>
                {cancelledByCentre.map((c) => <span key={c.id} className="px-3 py-1.5 rounded-lg bg-red-50 border border-red-100 text-sm"><b className="text-red-700">{c.n}</b> <span className="text-neutral-700">{c.name}</span></span>)}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm min-w-[860px]">
                  <thead><tr className="bg-neutral-50 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                    <th className="px-3 py-2">Centre</th><th className="px-3 py-2">Test</th><th className="px-3 py-2">Test date</th><th className="px-3 py-2">Batch(es)</th><th className="px-3 py-2">Reason</th><th className="px-3 py-2">Cancelled by</th><th className="px-3 py-2">Cancelled on</th>
                  </tr></thead>
                  <tbody className="divide-y divide-neutral-100">
                    {cancelledTests.map((t) => {
                      const c = cancelInfo[t.id]
                      return (
                        <tr key={t.id} className="align-top">
                          <td className="px-3 py-2 whitespace-nowrap">{centresOfTest(t).map(centreName).join(', ')}</td>
                          <td className="px-3 py-2 font-semibold">{t.name}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{new Date(t.test_date + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</td>
                          <td className="px-3 py-2 text-neutral-600">{getTestBatchNames(t.id, t.batch_id)}</td>
                          <td className="px-3 py-2 text-neutral-800">{c?.reason || '—'}</td>
                          <td className="px-3 py-2 whitespace-nowrap text-neutral-600">{c?.by ?? '—'}</td>
                          <td className="px-3 py-2 whitespace-nowrap text-neutral-500">{c?.at ? new Date(c.at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* ---- Test List — Excel Table ---------------------------------------- */}
      {loading ? (
        <div className="text-center py-8 text-gray-500">Loading tests…</div>
      ) : filteredTests.length === 0 ? (
        <div className="text-center py-8 text-gray-500">
          {visibleTests.length === 0 ? 'No tests scheduled yet.' : 'No tests match your filters.'}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-neutral-200 bg-white">
          <table className="w-full text-left text-sm min-w-[900px]">
            <thead>
              <tr className="bg-neutral-50 border-b border-neutral-200 text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Time</th>
                <th className="px-3 py-2">Test Name</th>
                <th className="px-3 py-2">Batch(es)</th>
                <th className="px-3 py-2">Centre</th>
                <th className="px-3 py-2">Type · Scope</th>
                <th className="px-3 py-2">Subject / Chapters</th>
                <th className="px-3 py-2">Room</th>
                <th className="px-3 py-2">Invigilator</th>
                <th className="px-3 py-2">Syllabus</th>
                {canSchedule && <th className="px-3 py-2 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {filteredTests.map((t) => {
                const batch      = batches.find((b) => b.id === t.batch_id)
                const centre     = centres.find((c) => c.id === batch?.centre_id)
                const subject    = subjects.find((s) => s.id === t.subject_id)
                const classroom  = classrooms.find((c) => c.id === t.classroom_id)
                const invigilator = faculty.find((f) => f.id === t.faculty_id)
                const chapters   = testChapterNames(t.id)
                const completion = completions[t.id]
                const isUpcoming = t.test_date >= new Date().toISOString().split('T')[0]

                // Build per-subject chapter groups for multi-subject tests
                type TCWithSubj = { test_id: string; chapters: { name: string; subject_id: string | null } | { name: string; subject_id: string | null }[] | null }
                const tcRows = (testChapters as unknown as TCWithSubj[]).filter((tc) => tc.test_id === t.id)
                const subjectGroups = new Map<string, { subjectName: string; chapterNames: string[] }>()
                for (const tc of tcRows) {
                  const chap = Array.isArray(tc.chapters) ? tc.chapters[0] : tc.chapters
                  if (!chap) continue
                  const sid = chap.subject_id ?? 'unknown'
                  const subj = subjects.find((s) => s.id === sid)
                  const sName = subj?.name ?? (subject?.name ?? '—')
                  if (!subjectGroups.has(sid)) subjectGroups.set(sid, { subjectName: sName, chapterNames: [] })
                  subjectGroups.get(sid)!.chapterNames.push(chap.name)
                }
                const subjectGroupList = Array.from(subjectGroups.values())
                return (
                  <tr key={t.id} className={`hover:bg-neutral-50 ${t.stage === 'Cancelled' ? 'bg-red-50/50' : !isUpcoming ? 'opacity-60' : ''}`}>
                    <td className="px-3 py-2 whitespace-nowrap font-medium">
                      {new Date(t.test_date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-neutral-500">
                      {formatTime(t.start_time)} <span className="text-xs">({t.duration_minutes}m)</span>
                    </td>
                    <td className="px-3 py-2 font-semibold">
                      <span className={t.stage === 'Cancelled' ? 'line-through text-neutral-500' : ''}>{t.name}</span>
                      {t.stage === 'Cancelled' && (
                        <div className="mt-0.5 max-w-[240px] whitespace-normal font-normal">
                          <span className="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-red-100 text-red-700">Cancelled</span>
                          {cancelInfo[t.id]?.reason && <span className="ml-1 text-xs text-red-800">{cancelInfo[t.id].reason}</span>}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 max-w-[160px]">
                      <span className="truncate block text-neutral-700" title={getTestBatchNames(t.id, t.batch_id)}>
                        {getTestBatchNames(t.id, t.batch_id)}
                      </span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-neutral-500">{centre?.name ?? '—'}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className="text-xs bg-neutral-100 px-2 py-0.5 rounded-full">{t.test_type}</span>
                      {' · '}
                      <span className="text-xs text-neutral-500">{t.part_type}</span>
                    </td>
                    <td className="px-3 py-2 max-w-[180px]">
                      {t.part_type === 'Full'
                        ? <div>{subject && <span className="text-xs font-medium">{subject.name}</span>}<p className="text-xs text-neutral-400">Full syllabus</p></div>
                        : subjectGroupList.length > 1
                          ? <div className="space-y-0.5">
                              {subjectGroupList.map((g) => (
                                <div key={g.subjectName}>
                                  <span className="text-xs font-medium">{g.subjectName}</span>
                                  {g.chapterNames.length > 0 && <p className="text-xs text-neutral-400 truncate" title={g.chapterNames.join(', ')}>{g.chapterNames.join(', ')}</p>}
                                </div>
                              ))}
                            </div>
                          : <div>
                              <span className="text-xs font-medium">{subjectGroupList[0]?.subjectName ?? subject?.name}</span>
                              {chapters.length > 0 && <p className="text-xs text-neutral-400 truncate" title={chapters.join(', ')}>{chapters.join(', ')}</p>}
                            </div>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-neutral-600">{classroom ? roomLabel(classroom) : '—'}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-neutral-600">
                      {invigilator ? `${invigilator.full_name}${invigilator.faculty_type ? ` (${invigilator.faculty_type})` : ''}` : '—'}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {completion && isUpcoming && completion.hasData
                        ? <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${completion.pct >= 60 ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
                            {completion.pct}%{completion.pct < 60 ? ' ⚠' : ''}
                          </span>
                        : <span className="text-neutral-300 text-xs">—</span>}
                    </td>
                    {canSchedule && (
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {busyId === t.id
                          ? <span className="text-xs text-neutral-400">…</span>
                          : <>
                              {t.stage === 'Cancelled' ? (
                                <button onClick={() => undoCancel(t)} className="text-xs font-semibold text-emerald-600 hover:text-emerald-800 mr-3">Restore</button>
                              ) : (
                                <>
                                  <button onClick={() => askOrRun(t, 'edit')} className="text-xs font-semibold text-violet-600 hover:text-violet-800 mr-3">Edit</button>
                                  <button onClick={() => openCascade(t)} className="text-xs font-semibold text-orange-500 hover:text-orange-700 mr-3">Shift Forward</button>
                                  <button onClick={() => askOrRun(t, 'cancel')} className="text-xs font-semibold text-red-700 hover:text-red-900 mr-3">Cancel Test</button>
                                </>
                              )}
                              {isPrivileged && (
                                <button onClick={() => askOrRun(t, 'delete')} className="text-xs font-semibold text-red-500 hover:text-red-700">Delete</button>
                              )}
                            </>}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {cancelAsk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setCancelAsk(null)}>
          <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl border border-neutral-200 p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div>
              <h3 className="text-lg font-bold text-neutral-950">Cancel “{cancelAsk.test.name}”</h3>
              <p className="text-sm text-neutral-500 mt-1">
                {new Date(cancelAsk.test.test_date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}
                {' · '}{cancelAsk.batchId ? `${batches.find((b) => b.id === cancelAsk.batchId)?.name ?? ''} only` : getTestBatchNames(cancelAsk.test.id, cancelAsk.test.batch_id)}
              </p>
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Reason *</label>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {CANCEL_REASONS.map((r) => <button key={r} type="button" onClick={() => setCancelReason(r)} className={`px-2 py-1 rounded-lg text-xs border ${cancelReason === r ? 'bg-red-600 border-red-600 text-white' : 'border-neutral-200 text-neutral-600 hover:bg-red-50'}`}>{r}</button>)}
              </div>
              <textarea value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} rows={3} placeholder="Why is this test cancelled?" className="w-full px-3 py-2 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-400" />
            </div>
            <p className="text-xs text-neutral-500">The test stays on record under Cancelled Tests. Lectures shifted for it move back to their dates.</p>
            <div className="flex gap-3">
              <button onClick={submitCancel} disabled={!cancelReason.trim()} className="flex-1 h-11 rounded-xl text-sm font-semibold text-white bg-red-600 hover:bg-red-700 disabled:bg-neutral-300">Cancel Test</button>
              <button onClick={() => setCancelAsk(null)} className="flex-1 h-11 rounded-xl text-sm font-semibold border border-neutral-200 text-neutral-700 hover:bg-neutral-50">Close</button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Cascade Shift Modal -------------------------------------------- */}
      {scopeAsk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/50 backdrop-blur-sm" onClick={() => setScopeAsk(null)}>
          <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl border border-neutral-200 p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
            <div>
              <h3 className="text-lg font-bold text-neutral-950">{scopeAction(scopeAsk.action)} “{scopeAsk.test.name}”</h3>
              <p className="text-sm text-neutral-500 mt-1">This test is shared by {batchesOfTest(scopeAsk.test).length} batches: {batchesOfTest(scopeAsk.test).map((id) => batches.find((b) => b.id === id)?.name ?? '—').join(', ')}.</p>
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1">Batch</label>
              <select value={scopeAsk.batchId} onChange={(e) => setScopeAsk({ ...scopeAsk, batchId: e.target.value })} className="w-full h-10 px-3 bg-white border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-500">
                {batchesOfTest(scopeAsk.test).map((id) => <option key={id} value={id}>{batches.find((b) => b.id === id)?.name ?? id}</option>)}
              </select>
            </div>
            <div className="space-y-2">
              <button onClick={runForOneBatch} className={`w-full h-11 rounded-xl text-sm font-semibold text-white ${scopeAsk.action === 'edit' ? 'bg-violet-600 hover:bg-violet-700' : 'bg-red-600 hover:bg-red-700'}`}>
                {scopeAction(scopeAsk.action)} for {batches.find((b) => b.id === scopeAsk.batchId)?.name ?? 'this batch'} only
              </button>
              <button onClick={runForAllBatches} className="w-full h-11 rounded-xl text-sm font-semibold border border-neutral-200 text-neutral-700 hover:bg-neutral-50">
                {scopeAction(scopeAsk.action)} for all {batchesOfTest(scopeAsk.test).length} batches
              </button>
              <p className="text-xs text-neutral-500">“Only” gives that batch its own copy of the test (with its students’ marks); the other batches keep the original unchanged.</p>
            </div>
          </div>
        </div>
      )}

      {cascadeTest && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-2xl max-h-[90vh] overflow-auto">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-xl font-semibold">Shift Tests Forward</h3>
              <button onClick={() => setCascadeTest(null)} className="text-gray-500 hover:text-gray-700 text-xl">×</button>
            </div>

            {cascadeMsg && <Alert type={cascadeMsg.type}>{cascadeMsg.text}</Alert>}

            {/* Selected test info */}
            <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
              <p className="text-sm font-semibold text-blue-700">📅 Shifting from: {cascadeTest.name}</p>
              <p className="text-xs text-blue-500 mt-1">
                {new Date(cascadeTest.test_date + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} at {formatTime(cascadeTest.start_time)} — this test and all tests after it will shift forward one slot each.
              </p>
            </div>

            {cascadeLoading ? (
              <div className="py-8 text-center text-neutral-400">Computing new schedule…</div>
            ) : cascadePreview.length === 0 ? (
              <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-700">
                No subsequent tests found for this batch — this test will simply be marked as Cancelled.
              </div>
            ) : (
              <>
                <p className="text-sm text-neutral-500 mb-3">
                  Each test shifts to the next test's current date. The last test needs a new date from you.
                </p>
                <div className="overflow-x-auto mb-4">
                  <table className="w-full text-sm border-collapse border border-gray-200">
                    <thead>
                      <tr className="bg-gray-50 text-xs font-semibold text-neutral-500 uppercase">
                        <th className="border border-gray-200 px-3 py-2 text-left">Test</th>
                        <th className="border border-gray-200 px-3 py-2 text-left">Current Date</th>
                        <th className="border border-gray-200 px-3 py-2 text-left">New Date</th>
                        <th className="border border-gray-200 px-3 py-2 text-left">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cascadePreview.map((p) => (
                        <tr key={p.testId} className={p.newDate ? 'bg-green-50' : 'bg-amber-50'}>
                          <td className="border border-gray-200 px-3 py-2 font-medium">{p.testName}</td>
                          <td className="border border-gray-200 px-3 py-2 text-neutral-500">
                            {new Date(p.oldDate + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}
                          </td>
                          <td className="border border-gray-200 px-3 py-2">
                            {p.newDate
                              ? <span className="text-green-700 font-medium">
                                  {new Date(p.newDate + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}
                                  {' '}<span className="text-xs text-neutral-400">at {p.newTime}</span>
                                </span>
                              : <span className="text-amber-600 text-xs">No auto slot — enter date below</span>}
                          </td>
                          <td className="border border-gray-200 px-3 py-2 text-xs">
                            {p.newDate
                              ? <span className="text-green-600">✅ {p.roomFound ? 'Room auto-assigned' : 'Room kept'}</span>
                              : <span className="text-amber-600">⚠️ Needs manual date</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Last test date — always required from user */}
                {cascadePreview.length > 0 && (() => {
                  const last = cascadePreview[cascadePreview.length - 1]
                  return (
                    <div className="mb-4 p-3 rounded-lg border bg-blue-50 border-blue-200">
                      <p className="text-sm font-semibold mb-1 text-blue-700">
                        📅 Last test new date: <span className="font-bold">{last.testName}</span>
                      </p>
                      <p className="text-xs mb-2 text-blue-600">
                        Currently on <span className="font-medium">{new Date(last.oldDate + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</span> — enter its new date:
                      </p>
                      <input
                        type="date"
                        value={cascadeLastDate}
                        onChange={(e) => setCascadeLastDate(e.target.value)}
                        min={last.oldDate}
                        className="px-3 py-2 border border-blue-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
                      />
                      {!cascadeLastDate && (
                        <p className="text-xs text-red-500 mt-1">⚠ Required — enter the new date for the last test</p>
                      )}
                    </div>
                  )
                })()}
              </>
            )}

            <div className="flex gap-3 pt-2 border-t">
              <BtnPrimary
                onClick={applyCascade}
                disabled={cascadeApplying || cascadeLoading || (cascadePreview.length > 0 && !cascadeLastDate)}
                className="bg-orange-600 hover:bg-orange-700"
              >
                {cascadeApplying ? 'Shifting…' : cascadePreview.length === 0 ? 'Confirm' : `Confirm — Shift ${cascadePreview.length} Test(s) Forward`}
              </BtnPrimary>
              <BtnSecondary onClick={() => setCascadeTest(null)}>Discard</BtnSecondary>
            </div>
          </Card>
        </div>
      )}
    </div>
  )
}