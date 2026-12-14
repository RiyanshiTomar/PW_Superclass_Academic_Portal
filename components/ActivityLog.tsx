'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Alert, BtnPrimary, BtnSecondary, Card, PageHeader } from '@/components/PortalShell'

// ============================================================
// Activity Log — who changed what in the portal. Every add / change / delete
// a signed-in person makes on the main tables is recorded automatically
// (scripts/migration-activity-log.sql), plus the portal's own named events
// (batch merged, schedule updated, …). Changes made in one go (e.g. a planner
// re-flow after a save) are grouped; open a group to see each record.
// ============================================================

type Log = {
  id: string; user_id: string | null; action: string; entity_type: string | null; entity_id: string | null
  details: { auto?: boolean; op?: string; record?: Record<string, unknown>; changes?: Record<string, { from: unknown; to: unknown }> | null; row?: Record<string, unknown> | null } & Record<string, unknown> | null
  created_at: string
}
type Person = { id: string; full_name: string; role: string | null }

const AREA: Record<string, string> = {
  batches: 'Batch', batch: 'Batch', batch_schedules: 'Timetable slot', batch_planners: 'Planner lecture', lecture: 'Lecture',
  batch_planner_links: 'Planner link', test_schedules: 'Test', test_batch_mappings: 'Test ↔ batch', test_chapters: 'Test chapter',
  test_results: 'Marks', test_audits: 'Test audit', students: 'Student', reschedule_requests: 'Cancel / reschedule request',
  lecture_audits: 'Lecture audit', app_users: 'User', app_user: 'User', user_centres: 'User centre', centres: 'Centre',
  programs: 'Program', subjects: 'Subject', chapters: 'Chapter', topics: 'Topic', classrooms: 'Hall / classroom',
  faculty_subjects: 'Faculty subject', planners: 'Planner template', planner_lectures: 'Planner template lecture',
}
const FIELD: Record<string, string> = {
  planned_date: 'date', start_time: 'start', end_time: 'end', duration_minutes: 'duration (min)', faculty_id: 'faculty', batch_id: 'batch',
  subject_id: 'subject', centre_id: 'centre', classroom_id: 'hall', program_id: 'program', test_id: 'test', user_id: 'user',
  topic_name: 'topic', is_buffer: 'spare class', day_of_week: 'weekday', effective_from: 'from', effective_to: 'until', test_date: 'test date',
  audit_status: 'audit status', from_batch_id: 'original batch', merged_into: 'merged into', substitute_for: 'substitute for',
  batch_manager_id: 'batch manager', batch_owner_id: 'batch owner', branch_head_id: 'branch head', max_marks: 'out of', pass_marks: 'pass marks',
  cancel_reason: 'cancel reason', review_notes: 'review notes', full_name: 'name', student_name: 'student',
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const ID_KEYS: Record<string, 'batch' | 'user' | 'subject' | 'centre' | 'room' | 'program' | 'test'> = {
  batch_id: 'batch', from_batch_id: 'batch', merged_into: 'batch', faculty_id: 'user', user_id: 'user', substitute_for: 'user', batch_manager_id: 'user',
  batch_owner_id: 'user', branch_head_id: 'user', requested_by: 'user', reviewed_by: 'user', audited_by: 'user', created_by: 'user', cancelled_by: 'user',
  subject_id: 'subject', centre_id: 'centre', classroom_id: 'room', program_id: 'program', test_id: 'test', survivor_id: 'batch',
}
const HIDE = new Set(['id', 'created_at', 'updated_at', 'auth_id', 'audited_at', 'reviewed_at', 'assigned_at', 'link_id', 'planner_lecture_id', 'stage_changed_at'])

const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10) }
const fmtTime = (s: string) => new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const verb = (l: Log) => {
  const op = l.details?.auto ? l.details.op : null
  return op === 'INSERT' ? 'Added' : op === 'UPDATE' ? 'Changed' : op === 'DELETE' ? 'Deleted' : null
}
const MAX_ROWS = 20000

export default function ActivityLog() {
  const supabase = createClient()
  const today = istToday()
  const [from, setFrom] = useState(addDays(today, -6))
  const [to, setTo] = useState(today)
  const [logs, setLogs] = useState<Log[]>([])
  const [people, setPeople] = useState<Map<string, Person>>(new Map())
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [capped, setCapped] = useState(false)
  const [fPerson, setFPerson] = useState('')
  const [fArea, setFArea] = useState('')
  const [fOp, setFOp] = useState('')
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())

  const load = async () => {
    setLoading(true); setError(null)
    const fromTs = new Date(from + 'T00:00:00+05:30').toISOString(), toTs = new Date(to + 'T23:59:59.999+05:30').toISOString()
    // Newest first, 1000 at a time, up to MAX_ROWS.
    const list: Log[] = []
    for (let a = 0; a < MAX_ROWS; a += 1000) {
      const { data, error: e } = await supabase.from('audit_log').select('id, user_id, action, entity_type, entity_id, details, created_at')
        .gte('created_at', fromTs).lte('created_at', toTs).order('created_at', { ascending: false }).order('id').range(a, a + 999)
      if (e) { setError(e.message); setLoading(false); return }
      list.push(...((data ?? []) as Log[]))
      if (!data || data.length < 1000) break
    }
    setCapped(list.length >= MAX_ROWS)

    // Names for every id that appears (people, batches, subjects, …).
    const want: Record<string, Set<string>> = { user: new Set(), batch: new Set(), subject: new Set(), centre: new Set(), room: new Set(), program: new Set(), test: new Set() }
    const take = (k: string, v: unknown) => { const kind = ID_KEYS[k]; if (kind && typeof v === 'string' && v.length === 36) want[kind].add(v) }
    for (const l of list) {
      if (l.user_id) want.user.add(l.user_id)
      for (const [k, v] of Object.entries(l.details?.record ?? {})) take(k, v)
      for (const [k, v] of Object.entries(l.details?.row ?? {})) take(k, v)
      for (const [k, c] of Object.entries(l.details?.changes ?? {})) { take(k, c.from); take(k, c.to) }
      for (const [k, v] of Object.entries(l.details ?? {})) take(k, v)
    }
    const nm = new Map<string, string>(), ppl = new Map<string, Person>()
    const grab = async (kind: string, table: string, cols: string, label: (r: Record<string, unknown>) => string) => {
      const ids = Array.from(want[kind])
      for (let i = 0; i < ids.length; i += 150) {
        const { data } = await supabase.from(table).select(cols).in('id', ids.slice(i, i + 150))
        for (const r of (data ?? []) as unknown as Record<string, unknown>[]) {
          nm.set(r.id as string, label(r))
          if (kind === 'user') ppl.set(r.id as string, { id: r.id as string, full_name: r.full_name as string, role: (r.role as string) ?? null })
        }
      }
    }
    await Promise.all([
      grab('user', 'app_users', 'id, full_name, role', (r) => r.full_name as string),
      grab('batch', 'batches', 'id, name', (r) => r.name as string),
      grab('subject', 'subjects', 'id, name', (r) => r.name as string),
      grab('centre', 'centres', 'id, name', (r) => r.name as string),
      grab('room', 'classrooms', 'id, name', (r) => r.name as string),
      grab('program', 'programs', 'id, name', (r) => r.name as string),
      grab('test', 'test_schedules', 'id, name, test_date', (r) => `${r.name} (${r.test_date})`),
    ])
    setNames(nm); setPeople(ppl); setLogs(list); setLoading(false)
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [from, to])

  const val = (k: string, v: unknown): string => {
    if (v === null || v === undefined || v === '') return '—'
    if (typeof v === 'boolean') return v ? 'yes' : 'no'
    if (ID_KEYS[k] && typeof v === 'string') return names.get(v) ?? 'unknown'
    if (k === 'day_of_week' && typeof v === 'number') return DAYS[v] ?? String(v)
    if ((k.endsWith('_time')) && typeof v === 'string') return v.slice(0, 5)
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    return s.length > 120 ? s.slice(0, 117) + '…' : s
  }
  const field = (k: string) => FIELD[k] ?? k.replace(/_/g, ' ')

  // One line describing the record ("CAF B1 · Accounts · Topic · 03 Dec").
  const describe = (l: Log) => {
    const r = { ...(l.details?.row ?? {}), ...(l.details?.record ?? {}) } as Record<string, unknown>
    const parts: string[] = []
    const add = (k: string) => { if (r[k] !== undefined && r[k] !== null && r[k] !== '') parts.push(val(k, r[k])) }
    ;['name', 'full_name', 'student_name', 'regno', 'batch_id', 'subject_id', 'test_id', 'chapter', 'topic_name', 'planned_date', 'test_date', 'lecture_date', 'original_date'].forEach(add)
    if (r.day_of_week !== undefined && r.start_time) parts.push(`${val('day_of_week', r.day_of_week)} ${val('start_time', r.start_time)}`)
    else if (r.start_time) parts.push(val('start_time', r.start_time))
    if (r.faculty_id) parts.push(`faculty ${val('faculty_id', r.faculty_id)}`)
    return Array.from(new Set(parts)).slice(0, 6).join(' · ')
  }
  const changeLines = (l: Log) => Object.entries(l.details?.changes ?? {}).filter(([k]) => !HIDE.has(k)).map(([k, c]) => `${field(k)}: ${val(k, c.from)} → ${val(k, c.to)}`)
  const text = (l: Log) => {
    const v = verb(l)
    const area = AREA[l.entity_type ?? ''] ?? l.entity_type ?? ''
    return v ? `${v} ${area}` : l.action
  }

  const areaOptions = useMemo(() => Array.from(new Set(logs.map((l) => l.entity_type ?? ''))).filter(Boolean).sort((a, b) => (AREA[a] ?? a).localeCompare(AREA[b] ?? b)), [logs])
  const personOptions = useMemo(() => Array.from(new Set(logs.map((l) => l.user_id ?? ''))).map((id) => ({ id, name: id ? people.get(id)?.full_name ?? 'Unknown' : 'System / unknown' })).sort((a, b) => a.name.localeCompare(b.name)), [logs, people])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return logs.filter((l) => {
      if (fPerson !== '' && (l.user_id ?? '') !== (fPerson === '∅' ? '' : fPerson)) return false
      if (fArea && l.entity_type !== fArea) return false
      if (fOp && (verb(l) ?? 'Event') !== fOp) return false
      if (needle) {
        const hay = `${people.get(l.user_id ?? '')?.full_name ?? ''} ${text(l)} ${describe(l)} ${changeLines(l).join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, fPerson, fArea, fOp, q, people, names])

  // Same person, same kind of change, same table, same minute → one group.
  const groups = useMemo(() => {
    const out: { key: string; items: Log[] }[] = []
    for (const l of filtered) {
      const k = `${l.user_id}|${l.entity_type}|${verb(l) ?? l.action}|${l.created_at.slice(0, 16)}`
      const last = out[out.length - 1]
      if (last && last.key === k && verb(l)) last.items.push(l)
      else out.push({ key: `${k}|${l.id}`, items: [l] })
    }
    return out
  }, [filtered])

  const stats = useMemo(() => {
    const byPerson = new Map<string, number>()
    for (const l of filtered) byPerson.set(l.user_id ?? '', (byPerson.get(l.user_id ?? '') ?? 0) + 1)
    return { total: filtered.length, people: byPerson.size, top: Array.from(byPerson.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5) }
  }, [filtered])

  const downloadCsv = () => {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
    const lines = [['Time', 'Person', 'Role', 'Action', 'Record', 'Changes'].join(',')]
    for (const l of filtered) {
      const p = people.get(l.user_id ?? '')
      lines.push([fmtTime(l.created_at), p?.full_name ?? 'System', p?.role ?? '', text(l), describe(l), changeLines(l).join(' | ')].map(esc).join(','))
    }
    const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' }))
    const a = document.createElement('a'); a.href = url; a.download = `activity-log-${from}-to-${to}.csv`; a.click(); URL.revokeObjectURL(url)
  }

  const thCls = 'px-3 py-2 text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider whitespace-nowrap border-b border-neutral-200 bg-neutral-50'
  const tdCls = 'px-3 py-2 text-sm text-neutral-800 border-b border-neutral-100 align-top'
  const selCls = 'h-9 px-3 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-400'
  const lbl = 'block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1'
  const opTone = (v: string | null) => v === 'Added' ? 'bg-emerald-100 text-emerald-800' : v === 'Changed' ? 'bg-sky-100 text-sky-800' : v === 'Deleted' ? 'bg-red-100 text-red-700' : 'bg-violet-100 text-violet-800'

  const row = (l: Log, sub = false) => {
    const p = people.get(l.user_id ?? '')
    const v = verb(l)
    const ch = changeLines(l)
    return (
      <tr key={l.id} className={sub ? 'bg-neutral-50/60' : 'hover:bg-neutral-50/60'}>
        <td className={tdCls + ' whitespace-nowrap text-xs text-neutral-500'}>{sub ? '' : fmtTime(l.created_at)}</td>
        <td className={tdCls + ' whitespace-nowrap'}>{sub ? '' : <><div className="font-medium">{p?.full_name ?? 'System'}</div>{p?.role && <div className="text-[11px] text-neutral-400">{p.role.replace(/_/g, ' ')}</div>}</>}</td>
        <td className={tdCls + ' whitespace-nowrap'}><span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${opTone(v)}`}>{text(l)}</span></td>
        <td className={tdCls + ' text-xs text-neutral-600 max-w-[340px]'}>{describe(l) || '—'}</td>
        <td className={tdCls + ' text-xs max-w-[420px]'}>{ch.length ? <ul className="space-y-0.5">{ch.slice(0, 8).map((c, i) => <li key={i}>{c}</li>)}{ch.length > 8 && <li className="text-neutral-400">+{ch.length - 8} more</li>}</ul> : <span className="text-neutral-300">—</span>}</td>
      </tr>
    )
  }

  return (
    <div className="space-y-5">
      <PageHeader title="Activity Log — who changed what" description="Every change made in the portal: who did it, when, which record, and exactly what changed (old → new)." />
      {error && <Alert type="error">Could not load the log: {error}</Alert>}
      {capped && <Alert type="info">Showing the latest {MAX_ROWS.toLocaleString()} entries of this period — narrow the dates to see older ones.</Alert>}

      <Card className="p-4">
        <div className="flex flex-wrap gap-3 items-end">
          <div><label className={lbl}>From</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>To</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>Person</label>
            <select value={fPerson} onChange={(e) => setFPerson(e.target.value)} className={selCls + ' min-w-[180px]'}>
              <option value="">Everyone</option>
              {personOptions.map((p) => <option key={p.id || '∅'} value={p.id || '∅'}>{p.name}</option>)}
            </select></div>
          <div><label className={lbl}>Area</label>
            <select value={fArea} onChange={(e) => setFArea(e.target.value)} className={selCls + ' min-w-[170px]'}>
              <option value="">All areas</option>
              {areaOptions.map((a) => <option key={a} value={a}>{AREA[a] ?? a}</option>)}
            </select></div>
          <div><label className={lbl}>Action</label>
            <select value={fOp} onChange={(e) => setFOp(e.target.value)} className={selCls}>
              <option value="">All</option><option value="Added">Added</option><option value="Changed">Changed</option><option value="Deleted">Deleted</option><option value="Event">Portal events</option>
            </select></div>
          <div className="flex-1 min-w-[180px]"><label className={lbl}>Search</label><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Batch, topic, name, regno…" className={selCls + ' w-full'} /></div>
          <BtnSecondary onClick={() => { setFPerson(''); setFArea(''); setFOp(''); setQ('') }}>Clear</BtnSecondary>
          <BtnPrimary onClick={load} disabled={loading}>{loading ? 'Loading…' : '↻ Refresh'}</BtnPrimary>
          <BtnPrimary onClick={downloadCsv} disabled={loading || !filtered.length}>⬇ CSV</BtnPrimary>
        </div>
      </Card>

      {!loading && (
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="px-3 py-1.5 rounded-full bg-neutral-100 font-semibold text-neutral-700">{stats.total.toLocaleString()} change(s) · {stats.people} person(s)</span>
          {stats.top.map(([id, n]) => <span key={id || '∅'} className="px-3 py-1.5 rounded-full bg-violet-50 text-violet-800 border border-violet-100">{people.get(id)?.full_name ?? 'System'}: {n}</span>)}
        </div>
      )}

      {loading ? <Card className="p-10 text-center text-neutral-400">Loading activity…</Card> : groups.length === 0 ? (
        <Card className="p-10 text-center text-neutral-400">No activity in this period{fPerson || fArea || fOp || q ? ' for these filters' : ''}.</Card>
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-left min-w-[1100px]">
            <thead><tr><th className={thCls}>When</th><th className={thCls}>Who</th><th className={thCls}>What</th><th className={thCls}>Record</th><th className={thCls}>Changes (old → new)</th></tr></thead>
            <tbody>
              {groups.map((g) => {
                if (g.items.length === 1) return row(g.items[0])
                const first = g.items[0], p = people.get(first.user_id ?? ''), v = verb(first)
                const isOpen = open.has(g.key)
                return (
                  <Fragment key={g.key}>
                    <tr className="hover:bg-neutral-50/60 cursor-pointer" onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n })}>
                      <td className={tdCls + ' whitespace-nowrap text-xs text-neutral-500'}>{fmtTime(first.created_at)}</td>
                      <td className={tdCls + ' whitespace-nowrap'}><div className="font-medium">{p?.full_name ?? 'System'}</div>{p?.role && <div className="text-[11px] text-neutral-400">{p.role.replace(/_/g, ' ')}</div>}</td>
                      <td className={tdCls + ' whitespace-nowrap'}><span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${opTone(v)}`}>{v} {g.items.length} × {AREA[first.entity_type ?? ''] ?? first.entity_type}</span></td>
                      <td className={tdCls + ' text-xs text-neutral-600'} colSpan={2}>{describe(first)}{g.items.length > 1 ? ` … and ${g.items.length - 1} more` : ''} <span className="text-violet-600 font-semibold ml-1">{isOpen ? '▲ hide' : '▼ show all'}</span></td>
                    </tr>
                    {isOpen && g.items.map((l) => row(l, true))}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  )
}
