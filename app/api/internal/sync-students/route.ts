import { NextResponse } from 'next/server'
import { syncStudents } from '@/lib/student-sync'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { realignBatchPlanner } from '@/lib/realign'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  try {
    const rawAccount = process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    if (!rawAccount) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not configured.')
    const started = Date.now()
    const summary = await syncStudents({ serviceAccount: JSON.parse(rawAccount), supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL, serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY, sheetId: process.env.STUDENTS_SHEET_ID })
    // Daily safety net: every batch's planner flows on its timetable (topics in
    // order, no gaps) — so anything a save left half-done is fixed by morning.
    const db = createServiceClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
    const { data: batches } = await db.from('batches').select('id').neq('status', 'Merged')
    const flow = { batches: 0, moved: 0, errors: 0, skipped: 0 }
    for (const b of batches ?? []) {
      if (Date.now() - started > 240_000) { flow.skipped++; continue } // stay inside the 300 s limit
      const r = await realignBatchPlanner(db, b.id as string)
      flow.batches++; flow.moved += r.moved; if (!r.ok) flow.errors++
    }
    return NextResponse.json({ ok: true, ...summary, flow })
  } catch (error) {
    console.error('Scheduled student sync failed', error)
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Student sync failed.' }, { status: 500 })
  }
}
