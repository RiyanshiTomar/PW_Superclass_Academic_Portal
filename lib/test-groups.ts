// ============================================================
// One sitting = tests of a batch with the SAME name on the SAME date. They are
// set up as separate papers (each subject / faculty has its own), but students
// sat one exam — so result views show them as ONE combined row (marks added up,
// max marks added up). Pass/fail per paper and subject-wise scoring still use
// the individual papers.
// ============================================================

type TestLike = { id: string; name: string; test_date: string; max_marks: number | null; pass_marks: number | null; subject_id: string | null; test_type: string; part_type: string }
type MarkLike = { marks: number | null; absent: boolean }

export const sittingKey = (t: { name: string; test_date: string }) => `${t.name.toLowerCase().replace(/\s+/g, ' ').trim()}|${t.test_date}`

export type Sitting<T extends TestLike> = {
  /** The combined test (a single paper is returned as it is). */
  test: T & { papers: T[] }
  papers: T[]
}

/** Group tests into sittings, keeping the input order. `passOf` gives a
 *  paper's pass marks (its own, else the program rule). */
export function groupSittings<T extends TestLike>(tests: T[], passOf: (t: T) => number | null): Sitting<T>[] {
  const order: string[] = []
  const by = new Map<string, T[]>()
  for (const t of tests) {
    const k = sittingKey(t)
    if (!by.has(k)) { by.set(k, []); order.push(k) }
    by.get(k)!.push(t)
  }
  return order.map((k) => {
    const papers = by.get(k)!
    if (papers.length === 1) return { test: { ...papers[0], papers }, papers }
    const maxes = papers.map((p) => p.max_marks)
    const passes = papers.map((p) => passOf(p))
    const test = {
      ...papers[0],
      id: papers.map((p) => p.id).join('+'),
      subject_id: null,
      max_marks: maxes.every((m) => m != null) ? maxes.reduce((a, m) => a + (m as number), 0) : null,
      pass_marks: passes.every((m) => m != null) ? passes.reduce((a, m) => a + (m as number), 0) : null,
      papers,
    } as T & { papers: T[] }
    return { test, papers }
  })
}

/** A student's combined mark for a sitting: only once every paper is entered;
 *  absent in all papers = absent; otherwise marks add up (an absent paper = 0). */
export function combineMarks(per: (MarkLike | undefined)[]): MarkLike | undefined {
  if (!per.length || per.some((m) => !m || (!m.absent && m.marks == null))) return per.length === 1 ? per[0] : undefined
  if (per.every((m) => m!.absent)) return { marks: null, absent: true }
  return { marks: per.reduce((a, m) => a + (m!.absent ? 0 : (m!.marks as number)), 0), absent: false }
}
