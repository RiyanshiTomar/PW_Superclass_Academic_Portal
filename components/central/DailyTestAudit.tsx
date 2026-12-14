'use client'

import { useEffect, useMemo, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { loadTestAudits, saveTestAudit, type TestAuditRow } from '@/lib/test-audit'
import { Alert, Card } from '@/components/PortalShell'

// Tests of one date (the same tests the Calendar shows, cancelled ones marked)
// with an audit row each — shown under the lectures in Daily Lecture Audit.

type Edit = { paper_link: string; held_check: boolean; duration_check: boolean; paper_check: boolean; remarks: string }

const fmt = (t: string | null) => (t ? t.slice(0, 5) : '—')
const endOf = (t: string | null, mins: number) => {
  if (!t) return ''
  const [h, m] = t.slice(0, 5).split(':').map(Number)
  const e = h * 60 + m + mins
  return `${String(Math.floor(e / 60) % 24).padStart(2, '0')}:${String(e % 60).padStart(2, '0')}`
}

export default function DailyTestAudit({ date, batchIds, appUserId, filterStatus }: {
  date: string
  batchIds: string[] | null      // null = every batch
  appUserId: string | null
  filterStatus: string
}) {
  const supabase = createClient()
  const [rows, setRows] = useState<TestAuditRow[]>([])
  const [edits, setEdits] = useState<Record<string, Edit>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState('')
  const [missingTable, setMissingTable] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const scopeKey = batchIds === null ? '*' : batchIds.join(',')

  useEffect(() => {
    let off = false
    ;(async () => {
      setLoading(true); setMessage(null)
      const r = await loadTestAudits(supabase, { from: date, to: date, batchIds })
      if (off) return
      if (r.error) setMessage({ type: 'error', text: 'Could not load tests: ' + r.error })
      setMissingTable(r.missingTable)
      setRows(r.rows)
      setEdits(Object.fromEntries(r.rows.map((x) => [x.test_id, { paper_link: x.paper_link, held_check: x.held_check, duration_check: x.duration_check, paper_check: x.paper_check, remarks: x.remarks }])))
      setLoading(false)
    })()
    return () => { off = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, scopeKey])

  const shown = useMemo(() => {
    const list = rows.filter((r) => !filterStatus || r.audit_status === filterStatus)
    return [...list.filter((r) => !r.cancelled), ...list.filter((r) => r.cancelled)]
  }, [rows, filterStatus])
  const live = rows.filter((r) => !r.cancelled)
  const stats = {
    total: live.length,
    pending: live.filter((r) => r.audit_status === 'pending').length,
    done: live.filter((r) => r.audit_status === 'audited' || r.audit_status === 'flagged').length,
    cancelled: rows.length - live.length,
  }

  const set = (id: string, patch: Partial<Edit>) => setEdits((p) => ({ ...p, [id]: { ...p[id], ...patch } }))

  const save = async (r: TestAuditRow) => {
    const e = edits[r.test_id]
    if (!e) return
    setSaving(r.test_id); setMessage(null)
    const res = await saveTestAudit(supabase, r, e, appUserId)
    setSaving('')
    if (!res.ok) { setMessage({ type: 'error', text: 'Save failed: ' + res.error }); return }
    setRows((p) => p.map((x) => (x.test_id === r.test_id ? { ...x, ...e, audit_status: res.status } : x)))
    setMessage({ type: 'success', text: res.status === 'audited' ? '✅ Test audited.' : res.status === 'flagged' ? '🚩 Test flagged.' : '⏳ Saved.' })
  }

  const badge = (s: TestAuditRow['audit_status']) => {
    const map = { pending: 'bg-amber-100 text-amber-800 border-amber-300', audited: 'bg-emerald-100 text-emerald-800 border-emerald-300', flagged: 'bg-red-100 text-red-800 border-red-300', cancelled: 'bg-neutral-100 text-neutral-600 border-neutral-300' }
    const icon = { pending: '⏳', audited: '✅', flagged: '🚩', cancelled: '✖' }
    return <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-semibold rounded-full border ${map[s]}`}>{icon[s]} {s.charAt(0).toUpperCase() + s.slice(1)}</span>
  }

  const thCls = 'px-3 py-2 text-left text-xs font-semibold text-neutral-500 uppercase tracking-wider whitespace-nowrap border-b border-neutral-200 bg-neutral-50'
  const tdCls = 'px-3 py-2 text-sm text-neutral-800 border-b border-neutral-100 align-top'
  const inputCls = 'w-full h-8 px-2 border border-neutral-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-violet-400'

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3 pt-2">
        <div>
          <h2 className="text-lg font-bold text-neutral-950">Tests · audit</h2>
          <p className="text-xs text-neutral-500">Every test scheduled on this date (as on the Calendar). Tick what was in order, add the paper / answer-key link and remarks, then Save.</p>
        </div>
        {!loading && (
          <div className="flex gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-full bg-neutral-100 text-neutral-700 font-semibold">Tests {stats.total}</span>
            <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 font-semibold">Pending {stats.pending}</span>
            <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 font-semibold">Done {stats.done}</span>
            {stats.cancelled > 0 && <span className="px-2.5 py-1 rounded-full bg-neutral-200 text-neutral-700 font-semibold">Cancelled {stats.cancelled}</span>}
          </div>
        )}
      </div>

      {missingTable && <Alert type="error">Test audit is not set up yet — run <b>scripts/migration-test-audit.sql</b> in Supabase. Tests are listed, but audits can&apos;t be saved until then.</Alert>}
      {message && <Alert type={message.type}>{message.text}</Alert>}

      {loading ? (
        <Card className="p-6 text-center text-neutral-400 text-sm">Loading tests…</Card>
      ) : shown.length === 0 ? (
        <Card className="p-6 text-center text-neutral-400 text-sm">No tests {filterStatus ? 'with this status ' : ''}on this date.</Card>
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full text-left min-w-[1150px]">
            <thead>
              <tr>
                <th className={thCls}>Time</th>
                <th className={thCls}>Test</th>
                <th className={thCls}>Batch(es)</th>
                <th className={thCls}>Centre</th>
                <th className={thCls}>Subject</th>
                <th className={thCls}>Faculty</th>
                <th className={thCls + ' text-center'}>Marks</th>
                <th className={thCls + ' min-w-[170px]'}>Paper / key link</th>
                <th className={thCls + ' text-center'}>Held ✓</th>
                <th className={thCls + ' text-center'}>Duration ✓</th>
                <th className={thCls + ' text-center'}>Paper ✓</th>
                <th className={thCls + ' min-w-[150px]'}>Remarks</th>
                <th className={thCls + ' text-center'}>Status</th>
                <th className={thCls + ' text-center'}>Save</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const e = edits[r.test_id] ?? { paper_link: '', held_check: false, duration_check: false, paper_check: false, remarks: '' }
                const all = e.held_check && e.duration_check && e.paper_check
                const any = e.held_check || e.duration_check || e.paper_check || e.paper_link.trim() || e.remarks.trim()
                const info = (
                  <>
                    <td className={tdCls + ' whitespace-nowrap font-medium'}>{fmt(r.start_time)}–{endOf(r.start_time, r.duration_minutes)}<span className="text-neutral-400 text-xs ml-1">({r.duration_minutes}m)</span></td>
                    <td className={tdCls + ' min-w-[160px]'}>
                      <div className="font-medium">{r.name}</div>
                      <div className="text-[11px] text-neutral-500">{r.test_type} · {r.part_type}</div>
                    </td>
                    <td className={tdCls + ' font-medium'}>{r.batch_names}</td>
                    <td className={tdCls + ' whitespace-nowrap text-neutral-500'}>{r.centre_name}</td>
                    <td className={tdCls + ' whitespace-nowrap'}>{r.subject_name}</td>
                    <td className={tdCls + ' whitespace-nowrap text-neutral-600'}>{r.faculty_name}</td>
                  </>
                )
                if (r.cancelled) return (
                  <tr key={r.test_id} className="bg-neutral-50 text-neutral-500">
                    {info}
                    <td className={tdCls + ' text-center text-neutral-300'}>—</td>
                    <td colSpan={5} className={tdCls + ' text-xs'}>
                      <span className="inline-block px-1.5 py-0.5 mr-1.5 text-[10px] font-bold uppercase rounded bg-red-100 text-red-700 border border-red-200">Cancelled</span>
                      {r.cancel_reason ? `Reason: ${r.cancel_reason}` : 'Test cancelled.'}
                    </td>
                    <td className={tdCls + ' text-center'}>{badge('cancelled')}</td>
                    <td className={tdCls + ' text-center text-neutral-300'}>—</td>
                  </tr>
                )
                return (
                  <tr key={r.test_id} className={r.audit_status === 'audited' ? 'bg-emerald-50/40' : r.audit_status === 'flagged' ? 'bg-red-50/40' : ''}>
                    {info}
                    <td className={tdCls + ' text-center whitespace-nowrap text-xs'} title="Students with marks or absent recorded">{r.marks_entered > 0 ? <span className="text-emerald-700 font-semibold">{r.marks_entered} entered</span> : <span className="text-neutral-400">none yet</span>}</td>
                    <td className={tdCls}><input type="url" value={e.paper_link} onChange={(ev) => set(r.test_id, { paper_link: ev.target.value })} placeholder="https://…" className={inputCls} /></td>
                    <td className={tdCls + ' text-center'}><input type="checkbox" checked={e.held_check} onChange={(ev) => set(r.test_id, { held_check: ev.target.checked })} title="Test held as scheduled" className="w-4 h-4 rounded border-neutral-300 text-violet-600" /></td>
                    <td className={tdCls + ' text-center'}><input type="checkbox" checked={e.duration_check} onChange={(ev) => set(r.test_id, { duration_check: ev.target.checked })} title="Ran for the scheduled duration" className="w-4 h-4 rounded border-neutral-300 text-violet-600" /></td>
                    <td className={tdCls + ' text-center'}><input type="checkbox" checked={e.paper_check} onChange={(ev) => set(r.test_id, { paper_check: ev.target.checked })} title="Question paper / answer key in order" className="w-4 h-4 rounded border-neutral-300 text-violet-600" /></td>
                    <td className={tdCls}><input type="text" value={e.remarks} onChange={(ev) => set(r.test_id, { remarks: ev.target.value })} placeholder="Notes…" className={inputCls} /></td>
                    <td className={tdCls + ' text-center'}>{badge(r.audit_status)}</td>
                    <td className={tdCls + ' text-center'}>
                      <button onClick={() => save(r)} disabled={saving === r.test_id || missingTable}
                        className={`px-3 py-1 text-xs font-semibold rounded-lg text-white disabled:opacity-50 ${all ? 'bg-emerald-600 hover:bg-emerald-700' : any ? 'bg-red-500 hover:bg-red-600' : 'bg-violet-600 hover:bg-violet-700'}`}>
                        {saving === r.test_id ? '…' : all ? '✅ Save' : any ? '🚩 Save' : 'Save'}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  )
}
