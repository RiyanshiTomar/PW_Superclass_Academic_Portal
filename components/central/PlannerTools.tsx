'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { arrangeBySyllabus, pastNotHeldFor, decidePastLectures, type PastNotHeld } from '@/lib/planners'

const fmt = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })

// Live-batch tools in Edit Planner, for one subject:
//  • Arrange the upcoming topics in syllabus (Concept Tags) order.
//  • Past lectures that had no class that day — Central decides: taught, or
//    put back at the front of the upcoming topics.
export default function PlannerTools({ batchId, subjectId, subjectName, onChanged }: {
  batchId: string; subjectId: string; subjectName: string; onChanged: () => Promise<void> | void
}) {
  const supabase = createClient()
  const [past, setPast] = useState<PastNotHeld[] | null>(null)
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const loadPast = async () => {
    const list = await pastNotHeldFor(supabase, batchId, subjectId)
    setPast(list); setPicked(new Set())
  }
  // eslint-disable-next-line react-hooks/set-state-in-effect, react-hooks/exhaustive-deps
  useEffect(() => { setPast(null); setOpen(false); setMsg(null); void loadPast() }, [batchId, subjectId])

  const arrange = async () => {
    if (!confirm(`Arrange ${subjectName}'s upcoming topics in syllabus order?\n\nChapters follow the order in Concept Tags; topics of a chapter keep their order. Only lectures from tomorrow move — nothing is deleted.`)) return
    setBusy(true); setMsg(null)
    const r = await arrangeBySyllabus(supabase, batchId, subjectId)
    setBusy(false)
    setMsg(r.ok ? { ok: true, text: r.changed ? `Done — ${r.changed} lecture(s) re-ordered by syllabus and re-flowed onto the class dates.` : 'Already in syllabus order.' } : { ok: false, text: r.error ?? 'Could not arrange.' })
    await onChanged()
  }

  const decide = async (decision: 'taught' | 'again', ids: string[]) => {
    if (!ids.length) return
    const q = decision === 'taught'
      ? `Mark ${ids.length} lecture(s) as TAUGHT (conducted)?`
      : `Put ${ids.length} lecture(s) back to be TAUGHT AGAIN?\n\nThey go to the front of ${subjectName}'s upcoming topics, in their order, and later topics move ahead.`
    if (!confirm(q)) return
    setBusy(true); setMsg(null)
    const r = await decidePastLectures(supabase, batchId, ids, decision)
    setBusy(false)
    setMsg(r.ok ? { ok: true, text: decision === 'taught' ? `${ids.length} marked taught.` : `${ids.length} put back — they are now the next ${subjectName} classes.` } : { ok: false, text: r.error ?? 'Could not save.' })
    await loadPast()
    await onChanged()
  }

  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const n = past?.length ?? 0

  return (
    <div className="mt-3 pt-3 border-t border-neutral-100">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={arrange} disabled={busy} className="h-9 px-3 rounded-lg text-sm font-semibold bg-sky-50 text-sky-800 border border-sky-200 hover:bg-sky-100 disabled:opacity-40">↕ Arrange in syllabus order</button>
        <button onClick={() => setOpen((v) => !v)} disabled={past == null} className={`h-9 px-3 rounded-lg text-sm font-semibold border ${n ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100' : 'bg-neutral-50 text-neutral-500 border-neutral-200'}`}>
          {past == null ? 'Checking past lectures…' : `Past lectures with no class: ${n}`}
        </button>
        <span className="text-xs text-neutral-400">for {subjectName}</span>
      </div>
      {msg && <div className={`mt-2 text-xs font-semibold ${msg.ok ? 'text-emerald-700' : 'text-red-700'}`}>{msg.text}</div>}
      {open && past && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/40 p-3">
          {n === 0 ? <p className="text-xs text-neutral-500">None — every past lecture had a class on its date.</p> : (
            <>
              <p className="text-xs text-neutral-600 mb-2">
                On these dates the timetable had no {subjectName} class, so the topic may never have been taught (or that day&apos;s timetable was changed later).
                Decide for each: <b>Taught</b> marks it conducted; <b>Teach again</b> puts it back as the next class.
                <span className="text-emerald-700"> Audited</span> = an audit exists (it was very likely taught).
              </p>
              <div className="flex flex-wrap gap-2 mb-2">
                <button disabled={busy || !picked.size} onClick={() => decide('taught', Array.from(picked))} className="h-8 px-3 rounded-lg text-xs font-semibold bg-emerald-600 text-white disabled:opacity-40">✓ Taught ({picked.size})</button>
                <button disabled={busy || !picked.size} onClick={() => decide('again', Array.from(picked))} className="h-8 px-3 rounded-lg text-xs font-semibold bg-amber-600 text-white disabled:opacity-40">↺ Teach again ({picked.size})</button>
                <button disabled={busy} onClick={() => setPicked(new Set(past.filter((p) => p.audited).map((p) => p.id)))} className="h-8 px-3 rounded-lg text-xs font-semibold border border-neutral-200 bg-white">Select audited</button>
                <button disabled={busy} onClick={() => setPicked(new Set(past.map((p) => p.id)))} className="h-8 px-3 rounded-lg text-xs font-semibold border border-neutral-200 bg-white">Select all</button>
                <button disabled={busy} onClick={() => setPicked(new Set())} className="h-8 px-3 rounded-lg text-xs font-semibold border border-neutral-200 bg-white">Clear</button>
              </div>
              <div className="max-h-72 overflow-y-auto rounded border border-neutral-200 bg-white">
                <table className="w-full text-xs">
                  <thead><tr className="bg-neutral-50 text-neutral-500 text-left"><th className="px-2 py-1.5 w-6" /><th className="px-2 py-1.5">Date</th><th className="px-2 py-1.5">Chapter · Topic</th><th className="px-2 py-1.5">Hints</th></tr></thead>
                  <tbody className="divide-y divide-neutral-100">
                    {past.map((p) => (
                      <tr key={p.id} className={picked.has(p.id) ? 'bg-amber-50' : ''}>
                        <td className="px-2 py-1"><input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} /></td>
                        <td className="px-2 py-1 whitespace-nowrap">{fmt(p.planned_date)}{p.start_time ? ` · ${p.start_time.slice(0, 5)}` : ''}</td>
                        <td className="px-2 py-1">{p.chapter} · {p.topic_name}</td>
                        <td className="px-2 py-1 whitespace-nowrap">
                          {p.audited && <span className="mr-1 px-1.5 rounded bg-emerald-100 text-emerald-700">Audited</span>}
                          {p.plannedLater && <span className="px-1.5 rounded bg-sky-100 text-sky-700">Same topic planned later</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
