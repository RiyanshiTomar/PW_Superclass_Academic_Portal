'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Alert, BtnPrimary, BtnSecondary, Card } from '@/components/PortalShell'
import { loadTestAudits, type TestAuditRow } from '@/lib/test-audit'

// ============================================================
// Admin — Test audit report. Every scheduled test (all centres / batches)
// with its audit (Held / Duration / Paper checks, paper link, remarks, who
// audited, when) and marks-entry count. Summary by batch owner and by centre,
// full detail list, CSV for each.
// ============================================================

type Status = TestAuditRow['audit_status'] | 'upcoming'

const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10) }
const fmtDate = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
const fmtTime = (t: string | null) => {
  if (!t) return '—'
  const [h, m] = t.split(':').map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`
}
const fmtDateTime = (s: string | null) => s ? new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'
const STATUS_LABEL: Record<Status, string> = { pending: 'Pending', audited: 'Audited', flagged: 'Flagged', cancelled: 'Cancelled', upcoming: 'Upcoming' }
const STATUS_TONE: Record<Status, string> = {
  pending: 'bg-amber-100 text-amber-800', audited: 'bg-emerald-100 text-emerald-800', flagged: 'bg-red-100 text-red-700',
  cancelled: 'bg-neutral-200 text-neutral-600', upcoming: 'bg-sky-100 text-sky-800',
}

function downloadCSV(lines: (string | number)[][], filename: string) {
  const esc = (v: string | number) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const url = URL.createObjectURL(new Blob(['﻿' + lines.map((l) => l.map(esc).join(',')).join('\n')], { type: 'text/csv;charset=utf-8;' }))
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url)
}

type Agg = { key: string; label: string; sub: string; total: number; audited: number; flagged: number; pending: number; cancelled: number; upcoming: number; marks: number }

export default function TestAuditReport() {
  const supabase = createClient()
  const today = istToday()
  const [from, setFrom] = useState(addDays(today, -30))
  const [to, setTo] = useState(today)
  const [rows, setRows] = useState<TestAuditRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [missingTable, setMissingTable] = useState(false)
  const [fCentre, setFCentre] = useState('')
  const [fOwner, setFOwner] = useState('')
  const [fStatus, setFStatus] = useState('')
  const [fType, setFType] = useState('')
  const [q, setQ] = useState('')
  const [view, setView] = useState<'owner' | 'centre' | 'detail'>('owner')

  const load = async () => {
    setLoading(true); setError(null)
    const r = await loadTestAudits(supabase, { from, to, batchIds: null })
    setRows(r.rows); setError(r.error); setMissingTable(r.missingTable); setLoading(false)
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [from, to])

  // A test that hasn't happened yet can't be audited — it is "upcoming", not pending.
  const statusOf = (r: TestAuditRow): Status => (r.audit_status === 'pending' && r.test_date > today ? 'upcoming' : r.audit_status)

  const centreOptions = useMemo(() => Array.from(new Map(rows.flatMap((r) => r.batch_list.map((b) => [b.centre_id ?? '', b.centre_name] as const))).entries()).filter(([id]) => id).sort((a, b) => a[1].localeCompare(b[1])), [rows])
  const ownerOptions = useMemo(() => Array.from(new Map(rows.filter((r) => r.owner_id).map((r) => [r.owner_id as string, r.owner_name ?? '—'])).entries()).sort((a, b) => a[1].localeCompare(b[1])), [rows])
  const typeOptions = useMemo(() => Array.from(new Set(rows.map((r) => r.test_type).filter(Boolean))).sort(), [rows])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return rows.filter((r) => {
      if (fCentre && !r.batch_list.some((b) => b.centre_id === fCentre)) return false
      if (fOwner === '__none__' ? !!r.owner_id : fOwner && r.owner_id !== fOwner) return false
      if (fStatus && statusOf(r) !== fStatus) return false
      if (fType && r.test_type !== fType) return false
      if (needle && !`${r.name} ${r.batch_names} ${r.subject_name} ${r.faculty_name} ${r.remarks}`.toLowerCase().includes(needle)) return false
      return true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, fCentre, fOwner, fStatus, fType, q])

  const count = (list: TestAuditRow[]) => {
    const c = { total: 0, audited: 0, flagged: 0, pending: 0, cancelled: 0, upcoming: 0, marks: 0 }
    for (const r of list) {
      const s = statusOf(r)
      c[s]++
      if (s !== 'cancelled' && s !== 'upcoming') { c.total++; if (r.marks_entered > 0) c.marks++ }
    }
    return c
  }
  const kpi = useMemo(() => count(filtered), [filtered]) // eslint-disable-line react-hooks/exhaustive-deps

  const aggregate = (keyOf: (r: TestAuditRow) => { key: string; label: string; sub: string }[]): Agg[] => {
    const m = new Map<string, { label: string; sub: string; list: TestAuditRow[] }>()
    for (const r of filtered) for (const k of keyOf(r)) {
      const g = m.get(k.key) ?? { label: k.label, sub: k.sub, list: [] }
      g.list.push(r); m.set(k.key, g)
    }
    return Array.from(m.entries()).map(([key, g]) => ({ key, label: g.label, sub: g.sub, ...count(g.list) })).sort((a, b) => b.pending - a.pending || a.label.localeCompare(b.label))
  }
  const byOwner = useMemo(() => aggregate((r) => [{ key: r.owner_id ?? '∅', label: r.owner_name ?? 'Unassigned', sub: '' }]), [filtered]) // eslint-disable-line react-hooks/exhaustive-deps
  // A multi-batch test counts once per centre it runs in.
  const byCentre = useMemo(() => aggregate((r) => Array.from(new Map(r.batch_list.map((b) => [b.centre_id ?? '∅', { key: b.centre_id ?? '∅', label: b.centre_name, sub: '' }])).values())), [filtered]) // eslint-disable-line react-hooks/exhaustive-deps

  const pct = (a: Agg | typeof kpi) => (a.total ? Math.round(((a.audited + a.flagged) / a.total) * 100) : 0)
  const fileTag = `${from}-to-${to}`

  const csvDetail = () => downloadCSV([
    ['Date', 'Time', 'Duration (min)', 'Test', 'Type', 'Scope', 'Subject', 'Batch(es)', 'Centre', 'Batch owner', 'Invigilator', 'Held', 'Duration OK', 'Paper OK', 'Paper link', 'Remarks', 'Status', 'Cancel reason', 'Students with marks', 'Audited by', 'Audited at'],
    ...filtered.map((r) => [r.test_date, fmtTime(r.start_time), r.duration_minutes, r.name, r.test_type, r.part_type, r.subject_name, r.batch_names, Array.from(new Set(r.batch_list.map((b) => b.centre_name))).join(', '), r.owner_name ?? 'Unassigned', r.faculty_name,
      r.held_check ? 'Yes' : '', r.duration_check ? 'Yes' : '', r.paper_check ? 'Yes' : '', r.paper_link, r.remarks, STATUS_LABEL[statusOf(r)], r.cancel_reason ?? '', r.marks_entered, r.audited_by_name ?? '', r.audited_at ? fmtDateTime(r.audited_at) : '']),
  ], `test-audit-detail-${fileTag}.csv`)
  const csvAgg = (list: Agg[], head: string, name: string) => downloadCSV([
    [head, 'Tests held', 'Audited', 'Flagged', 'Pending', 'Done %', 'Marks entered (tests)', 'Cancelled', 'Upcoming'],
    ...list.map((a) => [a.label, a.total, a.audited, a.flagged, a.pending, pct(a) + '%', a.marks, a.cancelled, a.upcoming]),
    ['TOTAL', kpi.total, kpi.audited, kpi.flagged, kpi.pending, pct(kpi) + '%', kpi.marks, kpi.cancelled, kpi.upcoming],
  ], `test-audit-${name}-${fileTag}.csv`)

  const thCls = 'px-3 py-2.5 text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider whitespace-nowrap border-b border-neutral-200 bg-neutral-50'
  const tdCls = 'px-3 py-2 text-sm text-neutral-800 border-b border-neutral-100 whitespace-nowrap'
  const selCls = 'h-9 px-3 border border-neutral-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-400'
  const lbl = 'block text-xs font-semibold text-neutral-500 uppercase tracking-wider mb-1'
  const tab = (on: boolean) => `px-4 py-2 text-sm font-semibold rounded-lg border transition-colors ${on ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-neutral-700 border-neutral-200 hover:bg-neutral-50'}`

  const aggTable = (list: Agg[], head: string) => (
    <Card className="overflow-x-auto p-0">
      <table className="w-full text-left">
        <thead><tr>
          <th className={thCls}>{head}</th>
          {['Tests held', 'Audited', 'Flagged', 'Pending', 'Done %', 'Marks entered', 'Cancelled', 'Upcoming'].map((h) => <th key={h} className={thCls + ' text-center'}>{h}</th>)}
        </tr></thead>
        <tbody>
          {list.length === 0 ? <tr><td colSpan={9} className={tdCls + ' text-center text-neutral-400 py-8'}>No tests for these filters.</td></tr> : list.map((a) => {
            const p = pct(a)
            return (
              <tr key={a.key} className="hover:bg-neutral-50">
                <td className={tdCls + ' font-medium'}>{a.label}</td>
                <td className={tdCls + ' text-center font-semibold'}>{a.total}</td>
                <td className={tdCls + ' text-center text-emerald-700'}>{a.audited}</td>
                <td className={tdCls + ' text-center text-red-600'}>{a.flagged}</td>
                <td className={tdCls + ' text-center ' + (a.pending ? 'text-amber-700 font-semibold' : 'text-neutral-400')}>{a.pending}</td>
                <td className={tdCls + ' text-center'}>
                  <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${p >= 90 ? 'bg-emerald-100 text-emerald-800' : p >= 50 ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-700'}`}>{a.total ? p + '%' : '—'}</span>
                </td>
                <td className={tdCls + ' text-center'}>{a.marks}/{a.total}</td>
                <td className={tdCls + ' text-center text-neutral-500'}>{a.cancelled}</td>
                <td className={tdCls + ' text-center text-sky-700'}>{a.upcoming}</td>
              </tr>
            )
          })}
          {list.length > 1 && (
            <tr className="bg-neutral-50 font-semibold">
              <td className={tdCls}>Total</td><td className={tdCls + ' text-center'}>{kpi.total}</td><td className={tdCls + ' text-center'}>{kpi.audited}</td>
              <td className={tdCls + ' text-center'}>{kpi.flagged}</td><td className={tdCls + ' text-center'}>{kpi.pending}</td><td className={tdCls + ' text-center'}>{pct(kpi)}%</td>
              <td className={tdCls + ' text-center'}>{kpi.marks}/{kpi.total}</td><td className={tdCls + ' text-center'}>{kpi.cancelled}</td><td className={tdCls + ' text-center'}>{kpi.upcoming}</td>
            </tr>
          )}
        </tbody>
      </table>
    </Card>
  )

  return (
    <div className="space-y-5">
      {missingTable && <Alert type="error">The test audit table is not set up yet — run scripts/migration-test-audit.sql in Supabase. Tests are listed, but all show as pending.</Alert>}
      {error && <Alert type="error">Could not load tests: {error}</Alert>}

      <Card className="p-4">
        <div className="flex flex-wrap gap-3 items-end">
          <div><label className={lbl}>From</label><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>To</label><input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={selCls} /></div>
          <div><label className={lbl}>Centre</label>
            <select value={fCentre} onChange={(e) => setFCentre(e.target.value)} className={selCls + ' min-w-[160px]'}>
              <option value="">All centres</option>{centreOptions.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
            </select></div>
          <div><label className={lbl}>Batch Owner</label>
            <select value={fOwner} onChange={(e) => setFOwner(e.target.value)} className={selCls + ' min-w-[160px]'}>
              <option value="">All owners</option><option value="__none__">Unassigned</option>{ownerOptions.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
            </select></div>
          <div><label className={lbl}>Status</label>
            <select value={fStatus} onChange={(e) => setFStatus(e.target.value)} className={selCls}>
              <option value="">All</option><option value="pending">⏳ Pending</option><option value="audited">✅ Audited</option><option value="flagged">🚩 Flagged</option>
              <option value="cancelled">✖ Cancelled</option><option value="upcoming">📅 Upcoming</option>
            </select></div>
          <div><label className={lbl}>Type</label>
            <select value={fType} onChange={(e) => setFType(e.target.value)} className={selCls}>
              <option value="">All</option>{typeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
            </select></div>
          <div className="flex-1 min-w-[160px]"><label className={lbl}>Search</label><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Test, batch, subject…" className={selCls + ' w-full'} /></div>
          <BtnSecondary onClick={() => { setFCentre(''); setFOwner(''); setFStatus(''); setFType(''); setQ('') }}>Clear</BtnSecondary>
          <BtnPrimary onClick={load} disabled={loading}>{loading ? 'Loading…' : '↻ Refresh'}</BtnPrimary>
        </div>
      </Card>

      {loading ? <Card className="p-10 text-center text-neutral-400">Loading tests…</Card> : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
            {[
              { label: 'Tests held', value: kpi.total, color: 'text-neutral-700' },
              { label: 'Audited', value: kpi.audited, color: 'text-emerald-600' },
              { label: 'Flagged', value: kpi.flagged, color: 'text-red-600' },
              { label: 'Pending', value: kpi.pending, color: 'text-amber-600' },
              { label: 'Done %', value: kpi.total ? pct(kpi) + '%' : '—', color: 'text-violet-700' },
              { label: 'Marks entered', value: `${kpi.marks}/${kpi.total}`, color: 'text-sky-700' },
              { label: 'Cancelled · Upcoming', value: `${kpi.cancelled} · ${kpi.upcoming}`, color: 'text-neutral-500' },
            ].map((s) => (
              <Card key={s.label} className="p-4 text-center">
                <div className={`text-2xl font-bold ${s.color}`}>{s.value}</div>
                <div className="text-xs text-neutral-500 mt-1">{s.label}</div>
              </Card>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex gap-2">
              <button onClick={() => setView('owner')} className={tab(view === 'owner')}>👤 By batch owner</button>
              <button onClick={() => setView('centre')} className={tab(view === 'centre')}>🏢 By centre</button>
              <button onClick={() => setView('detail')} className={tab(view === 'detail')}>📋 All tests</button>
            </div>
            <BtnPrimary onClick={() => view === 'owner' ? csvAgg(byOwner, 'Batch owner', 'by-owner') : view === 'centre' ? csvAgg(byCentre, 'Centre', 'by-centre') : csvDetail()} disabled={!filtered.length}>
              ⬇ Download CSV
            </BtnPrimary>
          </div>

          {view === 'owner' && aggTable(byOwner, 'Batch owner')}
          {view === 'centre' && aggTable(byCentre, 'Centre')}
          {view === 'detail' && (
            <Card className="overflow-x-auto p-0">
              <table className="w-full text-left">
                <thead><tr>
                  {['Date', 'Time', 'Test', 'Subject', 'Batch(es)', 'Centre', 'Owner', 'Invigilator'].map((h) => <th key={h} className={thCls}>{h}</th>)}
                  {['Held', 'Duration', 'Paper'].map((h) => <th key={h} className={thCls + ' text-center'}>{h}</th>)}
                  {['Paper link', 'Remarks', 'Marks', 'Status', 'Audited by'].map((h) => <th key={h} className={thCls}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {filtered.length === 0 ? <tr><td colSpan={16} className={tdCls + ' text-center text-neutral-400 py-8'}>No tests for these filters.</td></tr> : filtered.map((r) => {
                    const s = statusOf(r)
                    return (
                      <tr key={r.test_id} className={`hover:bg-neutral-50 ${s === 'audited' ? 'bg-emerald-50/30' : s === 'flagged' ? 'bg-red-50/30' : s === 'cancelled' ? 'bg-neutral-100/70 text-neutral-500' : ''}`}>
                        <td className={tdCls}>{fmtDate(r.test_date)}</td>
                        <td className={tdCls}>{fmtTime(r.start_time)} <span className="text-neutral-400 text-xs">({r.duration_minutes}m)</span></td>
                        <td className={tdCls + ' font-medium'}>{r.name}<div className="text-[11px] text-neutral-400">{r.test_type} · {r.part_type}</div></td>
                        <td className={tdCls}>{r.subject_name}</td>
                        <td className={tdCls + ' max-w-[220px] whitespace-normal'}>{r.batch_names}</td>
                        <td className={tdCls + ' text-neutral-500'}>{Array.from(new Set(r.batch_list.map((b) => b.centre_name))).join(', ')}</td>
                        <td className={tdCls}>{r.owner_name ? <span className="px-2 py-0.5 text-xs font-semibold bg-violet-100 text-violet-800 rounded-full">{r.owner_name}</span> : <span className="text-neutral-400 text-xs">Unassigned</span>}</td>
                        <td className={tdCls + ' text-neutral-600'}>{r.faculty_name}</td>
                        <td className={tdCls + ' text-center'}>{r.held_check ? '✅' : '—'}</td>
                        <td className={tdCls + ' text-center'}>{r.duration_check ? '✅' : '—'}</td>
                        <td className={tdCls + ' text-center'}>{r.paper_check ? '✅' : '—'}</td>
                        <td className={tdCls + ' max-w-[150px]'}>{r.paper_link ? <a href={r.paper_link} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline text-xs truncate block max-w-[140px]">🔗 {r.paper_link.replace(/^https?:\/\//, '').slice(0, 28)}…</a> : <span className="text-neutral-300 text-xs">—</span>}</td>
                        <td className={tdCls + ' max-w-[200px] whitespace-normal text-xs text-neutral-600'}>{s === 'cancelled' ? (r.cancel_reason || 'Cancelled') : (r.remarks || '—')}</td>
                        <td className={tdCls + ' text-center'}>{s === 'upcoming' || s === 'cancelled' ? <span className="text-neutral-300">—</span> : r.marks_entered > 0 ? <span className="text-emerald-700 font-semibold">{r.marks_entered}</span> : <span className="text-amber-700 text-xs font-semibold">none</span>}</td>
                        <td className={tdCls}><span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${STATUS_TONE[s]}`}>{STATUS_LABEL[s]}</span></td>
                        <td className={tdCls + ' text-neutral-500 text-xs'}>{r.audited_by_name ?? '—'}{r.audited_at && <div className="text-neutral-400">{fmtDateTime(r.audited_at)}</div>}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
