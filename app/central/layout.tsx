import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import PortalShell from '@/components/PortalShell'
import { getAppUser } from '@/lib/auth'

const NAV = [
  { label: 'Central Hub', href: '/central', icon: '🎛️' },
  { label: 'Batch Progress', href: '/central/progress', icon: '📈' },
  { label: 'Daily Audit (Lectures & Tests)', href: '/central/lecture-audit', icon: '🔍' },
  { label: 'Faculty Schedule View', href: '/faculty-schedule', icon: '👥' },
  { label: 'Concept Tags', href: '/central/concept-tags', icon: '🏷️' },
  { label: 'Students', href: '/central/students', icon: '🎓' },
  { label: 'Calendar', href: '/central/timetable', icon: '📆' },
  { label: 'Test Scheduler', href: '/central/tests', icon: '📝' },
  { label: 'Test Overview', href: '/central/test-overview', icon: '🧾' },
  { label: 'Marks Entry', href: '/central/marks-entry', icon: '✍️' },
  { label: 'Results', href: '/central/results', icon: '📊' },
  { label: 'Student Overview', href: '/central/student-overview', icon: '🧑‍🎓' },
  { label: 'Reschedule Requests', href: '/central/reschedule-requests', icon: '🔁' },
  { label: 'Attendance', href: '/central/attendance', icon: '🗓️' },
]

export default async function CentralLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  const appUser = await getAppUser(supabase, user)

  return (
    <PortalShell
      role="central_team"
      fullName={appUser?.full_name ?? user.email ?? ''}
      homeHref="/central"
      navItems={NAV}
    >
      {children}
    </PortalShell>
  )
}
