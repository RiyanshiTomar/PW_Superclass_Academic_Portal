// "from <batch>" for a student merged in from another batch. For students of a
// merged batch whose origin wasn't recorded (merges before it was tracked),
// the batch from the student sheet is shown as a hint.
export default function OriginBadge({ from, sheet, showSheet }: { from?: string | null; sheet?: string | null; showSheet?: boolean }) {
  if (from) return <span className="inline-block ml-1.5 px-1.5 py-0.5 rounded bg-violet-100 text-violet-800 border border-violet-200 text-[10px] font-semibold align-middle whitespace-nowrap" title="Merged in from this batch">from {from}</span>
  if (showSheet && sheet) return <span className="inline-block ml-1.5 text-[10px] text-neutral-400 align-middle whitespace-nowrap" title="Batch as written in the student sheet">sheet: {sheet}</span>
  return null
}
