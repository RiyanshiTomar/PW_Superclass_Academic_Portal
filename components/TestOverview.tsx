'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { loadTestAudits, type TestAuditRow } from '@/lib/test-audit'
import { Alert, BtnPrimary, BtnSecondary, Card, PageHeader } from '@/components/PortalShell'

// ============================================================
// Test Overview — one consolidated report of every scheduled test across all
// centres and batches: held / upcoming / cancelled, marks entered, audit
// status. Centre-wise and batch-wise summaries, the full list, CSV download.
// ============================================================

const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10) }
const fmtDate = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const fmt = (t: string | null) => (t ? t.slice(0, 5) : '—')

type Phase = 'upcoming' | 'held' | 'cancelled'
const phaseOf = (r: TestAuditRow, today: string): Phase => (r.cancelled ? 'cancelled' : r.test_date > today ? 'upcoming' : 'held')

type Sum = { key: string; centre: string; batch?: string; total: number; upcoming: number; held: number; cancelled: number; marks: number; audited: number; flagged: number; pending: number }
const emptySum = (key: string, centre: string, batch?: string): Sum => ({ key, centre, batch, total: 0, upcoming: 0, held: 0, cancelled: 0, marks: 0, audited: 0, flagged: 0, pending: 0 })
function add(s: Sum, r: TestAuditRow, today: string) {
  s.total++
  const ph = phaseOf(r, today)
  s[ph]++
  if (ph === 'held') {
    if (r.marks_entered > 0) s.marks++
    if (r.audit_status === 'audited') s.audited++
    else if (r.audit_status === 'flagged') s.flagged++
    else s.pending++
  }
}

function csvOf(headers: string[], rows: (string | number | null)[][]) {
  const esc = (v: string | number | null) => {
    const x = v === null || v === undefined ? '' : String(v)
    return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x
  }
  return [headers.join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n')
}
function download(text: string, name: string) {
  const url = URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8;' }))
  const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url)
}

export default function TestOverview() {
  const supabase = createClient()
  const today = istToday()
  const [from, setFrom] = useState(addDays(today, -30))
  const [to, setTo] = useState(addDays(today, 30))
  const [rows, setRows] = useState<TestAuditRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [missingTable, setMissingTable] = useState(false)

  const [fCentre, setFCentre] = useState('')
  const [fBatch, setFBatch] = useState('')
  const [fPhase, setFPhase] = useState('')
  const [fAudit, setFAudit] = useState('')
  const [fType, setFType] = useState('')
  const [view, setView] = useState<'centre' | 'batch' | 'list'>('centre')

  const load = async () => {
    setLoading(true); setError(null)
    const r = await loadTestAudits(supabase, { from, to, batchIds: null })
    setRows(r.rows); setError(r.error); setMissingTable(r.missingTable); setLoading(false)
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [from, to])

  const centreOptions = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of rows) for (const b of r.batch_list) if (b.centre_id) m.set(b.centre_id, b.centre_name)
    return Array.from(m, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [rows])
  const batchOptions = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of rows) for (const b of r.batch_list) if (!fCentre || b.centre_id === fCentre) m.set(b.id, b.name)
    return Array.from(m, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [rows, fCentre])
  const typeOptions = useMemo(() => Array.from(new Set(rows.map((r) => r.test_type))).sort(), [rows])

  const filtered = useMemo(() => rows.filter((r) => {
    if (fCentre && !r.batch_list.some((b) => b.centre_id === fCentre)) return false
    if (fBatch && !r.batch_ids.includes(fBatch)) return false
    if (fPhase && phaseOf(r, today) !== fPhase) return false
    if (fAudit && (r.cancelled || r.test_date > today || r.audit_status !== fAudit)) return false
    if (fType && r.test_type !== fType) return false
    return true
  }), [rows, fCentre, fBatch, fPhase, fAudit, fType, today])

  const total = useMemo(() => { const s = emptySum('all', 'All'); for (const r of filtered) add(s, r, today); return s }, [filtered, today])

  // Centre-wise: a test counts once per centre it runs in.
  const byCentre = useMemo(() => {
    const m = new Map<string, Sum>()
    for (const r of filtered) {
      const seen = new Set<string>()
      for (const b of r.batch_list) {
        const k = b.centre_id ?? '∅'
        if (seen.has(k) || (fCentre && k !== fCentre)) continue
        seen.add(k)
        if (!m.has(k)) m.set(k, emptySum(k, b.centre_name))
        add(m.get(k)!, r, today)
      }
    }
    return Array.from(m.values()).sort((a, b) => a.centre.localeCompare(b.centre))
  }, [filtered, fCentre, today])

  // Batch-wise: a multi-batch test counts for each of its batches.
  const byBatch = useMemo(() => {
    const m = new Map<string, Sum>()
    for (const r of filtered) for (const b of r.batch_list) {
      if ((fCentre && b.centre_id !== fCentre) || (fBatch && b.id !== fBatch)) continue
      if (!m.has(b.id)) m.set(b.id, emptySum(b.id, b.centre_name, b.name))
      add(m.get(b.id)!, r, today)
    }
    return Array.from(m.values()).sort((a, b) => a.centre.localeCompare(b.centre) || (a.batch ?? '').localeCompare(b.batch ?? ''))
  }, [filtered, fCentre, fBatch, today])

  const fileTag = () => {
    const c = centreOptions.find((x) => x.id === fCentre)?.name
    const b = batchOptions.find((x) => x.id === fBatch)?.name
    return [c, b, `${from}-to-${to}`].filter(Boolean).join('-').replace(/[\/:*?"<>|]+/g, '').replace(/\s+/g, '-')
  }
  const sumHeaders = ['Tests', 'Upcoming', 'Held', 'Cancelled', 'Held with marks', 'Audited', 'Flagged', 'Audit pending']
  const sumCells = (s: Sum) => [s.total, s.upcoming, s.held, s.cancelled, s.marks, s.audited, s.flagged, s.pending]

  const downloadList = () => download(csvOf(
    ['Date', 'Start', 'Duration (min)', 'Test', 'Type', 'Part', 'Subject', 'Batches', 'Centres', 'Faculty', 'Status', 'Cancel reason', 'Marks entered (students)', 'Audit status', 'Held ✓', 'Duration ✓', 'Paper ✓', 'Paper / key link', 'Remarks', 'Audited by', 'Audited at'],
    filtered.map((r) => [
      r.test_date, fmt(r.start_time), r.duration_minutes, r.name, r.test_type, r.part_type, r.subject_name, r.batch_names,
      Array.from(new Set(r.batch_list.map((b) => b.centre_name))).join(', '), r.faculty_name,
      phaseOf(r, today), r.cancel_reason, r.marks_entered,
      r.cancelled ? 'cancelled' : r.test_date > today ? 'not due' : r.audit_status,
      r.held_check ? 'Yes' : 'No', r.duration_check ? 'Yes' : 'No', r.paper_check ? 'Yes' : 'No',
      r.paper_link, r.remarks, r.audited_by_name, r.audited_at ? new Date(r.audited_at).toLocaleString('en-IN') : '',
    ])), `test-overview-${fileTag()}.csv`)
  const downloadCentres = () => download(csvOf(['Centre', ...sumHeaders], [...byCentre.map((s) => [s.centre, ...sumCells(s)]), ['TOTAL (unique tests)', ...sumCells(total)]]), `test-overview-centres-${fileTag()}.csv`)
  const downloadBatches = () => download(csvOf(['Centre', 'Batch', ...sumHeaders], byBatch.map((s) => [s.centre, s.batch ?? '', ...sumCells(s)])), `test-overview-batches-${fileTag()}.csv`)

  const thCls = 'px-3 py-2 text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider whitespace-nowrap border-b border-neutral-200 bg-neutral-50'
  const tdCls = 'px-3 py-2 text-sm text-neutral-800 border-b border-neutral-100 align-top'
  const selCls = 'h-9 px-3 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-400'
  const lbl = 'block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1'
  const auditBadge = (r: TestAuditRow) => {
    if (r.cancelled) return <span className="px-2 py-0.5 text-xs font-semibold rounded-full border bg-neutral-100 text-neutral-600 border-neutral-300">✖ Cancelled</span>
    if (r.test_date > today) return <span className="px-2 py-0.5 text-xs font-semibold rounded-full border bg-sky-50 text-sky-700 border-sky-200">Upcoming</span>
    const m = { pending: ['⏳ Pending', 'bg-amber-100 text-amber-800 border-amber-300'], audited: ['✅ Audited', 'bg-emerald-100 text-emerald-800 border-emerald-300'], flagged: ['🚩 Flagged', 'bg-red-100 text-red-800 border-red-300'], cancelled: ['✖ Cancelled', ''] }[r.audit_status]
    return <span className={`px-2 py-0.5 text-xs font-semibold rounded-full border ${m[1]}`}>{m[0]}</span>
  }
  const sumTable = (list: Sum[], batchCol: boolean) => (
    <Card className="overflow-x-auto p-0">
      <table className="w-full text-left">
        <thead><tr>
          <th className={thCls}>Centre</th>{batchCol && <th className={thCls}>Batch</th>}
          {sumHeaders.map((h) => <th key={h} className={thCls + ' text-center'}>{h}</th>)}
        </tr></thead>
        <tbody>
          {list.length === 0 ? (
            <tr><td colSpan={sumHeaders.length + (batchCol ? 2 : 1)} className={tdCls + ' text-center text-neutral-400 py-8'}>No tests for these filters.</td></tr>
          ) : list.map((s) => (
            <tr key={s.key} className="hover:bg-neutral-50">
              <td className={tdCls + ' font-semibold whitespace-nowrap'}>{s.centre}</td>
              {batchCol && <td className={tdCls + ' font-medium'}>{s.batch}</td>}
              {sumCells(s).map((v, i) => <td key={i} className={tdCls + ` text-center ${i === 7 && v ? 'text-amber-700 font-semibold' : i === 3 && v ? 'text-neutral-500' : ''}`}>{v}</td>)}
            </tr>
          ))}
          {!batchCol && list.length > 1 && (
            <tr className="bg-neutral-50 font-bold">
              <td className={tdCls}>Total (unique tests)</td>
              {sumCells(total).map((v, i) => <td key={i} className={tdCls + ' text-center'}>{v}</td>)}
            </tr>
          )}
        </tbody>
      </table>
    </Card>
  )

  return (
    <div className="space-y-5">
      <PageHeader title="Test Overview" description="Consolidated report of every scheduled test across all centres and batches — held, upcoming, cancelled, marks entry and audit status — with CSV download." />
      {error && <Alert type="error">Could not load tests: {error}</Alert>}
      {missingTable && <Alert type="error">Test audit is not set up yet — run <b>scripts/migration-test-audit.sql</b> in Supabase. Tests are listed; audit columns stay empty until then.</Alert>}

      <Card className="p-4">
        <div className="flex flex-wrap gap-3 items-end">
          <div><label className={lbl}>From</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>To</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>Centre</label>
            <select value={fCentre} onChange={(e) => { setFCentre(e.target.value); setFBatch('') }} className={selCls + ' min-w-[160px]'}>
              <option value="">All centres</option>{centreOptions.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          <div><label className={lbl}>Batch</label>
            <select value={fBatch} onChange={(e) => setFBatch(e.target.value)} className={selCls + ' min-w-[180px]'}>
              <option value="">All batches</option>{batchOptions.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select></div>
          <div><label className={lbl}>Status</label>
            <select value={fPhase} onChange={(e) => setFPhase(e.target.value)} className={selCls}>
              <option value="">All</option><option value="held">Held</option><option value="upcoming">Upcoming</option><option value="cancelled">Cancelled</option>
            </select></div>
          <div><label className={lbl}>Audit</label>
            <select value={fAudit} onChange={(e) => setFAudit(e.target.value)} className={selCls}>
              <option value="">All</option><option value="pending">⏳ Pending</option><option value="audited">✅ Audited</option><option value="flagged">🚩 Flagged</option>
            </select></div>
          {typeOptions.length > 1 && <div><label className={lbl}>Type</label>
            <select value={fType} onChange={(e) => setFType(e.target.value)} className={selCls}>
              <option value="">All</option>{typeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
            </select></div>}
          <BtnSecondary onClick={() => { setFCentre(''); setFBatch(''); setFPhase(''); setFAudit(''); setFType('') }}>Clear</BtnSecondary>
          <BtnPrimary onClick={load} disabled={loading}>{loading ? 'Loading…' : '↻ Refresh'}</BtnPrimary>
        </div>
      </Card>

      {loading ? <Card className="p-10 text-center text-neutral-400">Loading tests…</Card> : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
            {[
              { label: 'Tests', value: total.total, color: 'text-neutral-800' },
              { label: 'Held', value: total.held, color: 'text-neutral-800' },
              { label: 'Upcoming', value: total.upcoming, color: 'text-sky-700' },
              { label: 'Cancelled', value: total.cancelled, color: 'text-neutral-500' },
              { label: 'Held with marks', value: total.marks, color: 'text-violet-700' },
              { label: 'Audited / flagged', value: total.audited + total.flagged, color: 'text-emerald-700' },
              { label: 'Audit pending', value: total.pending, color: total.pending ? 'text-amber-600' : 'text-neutral-400' },
            ].map((s) => (
              <Card key={s.label} className="p-4 text-center"><div className={`text-2xl font-bold ${s.color}`}>{s.value}</div><div className="text-xs text-neutral-500 mt-1">{s.label}</div></Card>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex gap-2">
              {([['centre', '🏢 By centre'], ['batch', '👥 By batch'], ['list', '📋 All tests']] as const).map(([v, l]) => (
                <button key={v} onClick={() => setView(v)} className={`px-4 py-2 text-sm font-semibold rounded-lg border ${view === v ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-neutral-700 border-neutral-200 hover:bg-neutral-50'}`}>{l}</button>
              ))}
            </div>
            <div className="flex gap-2">
              <BtnSecondary onClick={downloadCentres}>⬇ Centre summary CSV</BtnSecondary>
              <BtnSecondary onClick={downloadBatches}>⬇ Batch summary CSV</BtnSecondary>
              <BtnPrimary onClick={downloadList}>⬇ All tests CSV</BtnPrimary>
            </div>
          </div>

          {view === 'centre' && sumTable(byCentre, false)}
          {view === 'batch' && sumTable(byBatch, true)}
          {view === 'list' && (
            <Card className="overflow-x-auto p-0">
              <table className="w-full text-left min-w-[1200px]">
                <thead><tr>
                  {['Date', 'Time', 'Test', 'Subject', 'Batch(es)', 'Centre', 'Faculty', 'Marks', 'Audit', 'Remarks'].map((h) => <th key={h} className={thCls}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {filtered.length === 0 ? (
                    <tr><td colSpan={10} className={tdCls + ' text-center text-neutral-400 py-8'}>No tests for these filters.</td></tr>
                  ) : filtered.map((r) => (
                    <tr key={r.test_id} className={r.cancelled ? 'bg-neutral-50 text-neutral-500' : 'hover:bg-neutral-50'}>
                      <td className={tdCls + ' whitespace-nowrap'}>{fmtDate(r.test_date)}</td>
                      <td className={tdCls + ' whitespace-nowrap'}>{fmt(r.start_time)} <span className="text-xs text-neutral-400">({r.duration_minutes}m)</span></td>
                      <td className={tdCls}><div className="font-medium">{r.name}</div><div className="text-[11px] text-neutral-500">{r.test_type} · {r.part_type}</div></td>
                      <td className={tdCls + ' whitespace-nowrap'}>{r.subject_name}</td>
                      <td className={tdCls}>{r.batch_names}</td>
                      <td className={tdCls + ' whitespace-nowrap text-neutral-500'}>{Array.from(new Set(r.batch_list.map((b) => b.centre_name))).join(', ')}</td>
                      <td className={tdCls + ' whitespace-nowrap'}>{r.faculty_name}</td>
                      <td className={tdCls + ' whitespace-nowrap text-xs'}>{r.cancelled || r.test_date > today ? '—' : r.marks_entered > 0 ? <span className="text-emerald-700 font-semibold">{r.marks_entered} entered</span> : <span className="text-amber-700">none yet</span>}</td>
                      <td className={tdCls}>{auditBadge(r)}</td>
                      <td className={tdCls + ' text-xs max-w-[220px]'}>{r.cancelled ? (r.cancel_reason ? `Reason: ${r.cancel_reason}` : 'Cancelled') : r.remarks || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
