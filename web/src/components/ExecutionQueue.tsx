import { useEffect, useRef, useState } from 'react'
import { formatDurationSeconds } from '../lib/helpers'
import type { NodeRecord } from '../lib/types'
import { Play, Stop } from './Icons'

export function ExecutionCancelButton({ node, onCancel }: { node: NodeRecord; onCancel: (node: NodeRecord) => void }) {
  const running = node.orchestrator_state?.status === 'running'
  const label = running ? `Stop ${node.title}` : `Remove ${node.title} from queue`
  const Icon = running ? Stop : Play
  return (
    <button type="button" className={`round-node-action nodrag nopan ${running ? 'stop-action' : 'queued-action'}`}
      title={label} aria-label={label} onDoubleClick={event => event.stopPropagation()}
      onClick={event => { event.stopPropagation(); onCancel(node) }}>
      <Icon width={20} height={20} />
    </button>
  )
}

export function ExecutionTimer({ startedAt, clockOffsetMs, className }: { startedAt?: string | null; clockOffsetMs: number; className: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 100)
    return () => window.clearInterval(timer)
  }, [])
  const started = Date.parse(startedAt ?? '')
  if (!Number.isFinite(started)) return null
  return <span className={className} title="Current execution time">{formatDurationSeconds((now + clockOffsetMs - started) / 1000)}</span>
}

function RunningProgress({ node, clockOffsetMs }: { node: NodeRecord; clockOffsetMs: number }) {
  const state = node.orchestrator_state
  const cell = node.execution_meta?.run_id === state?.run_id ? node.execution_meta?.current_cell : null
  return <span className="running-progress">
    <span>{cell?.cell_number != null ? `Cell ${cell.cell_number}/${cell.total_cells ?? '?'}` : 'Running'}</span>
    <ExecutionTimer startedAt={state?.started_at} clockOffsetMs={clockOffsetMs} className="elapsed" />
  </span>
}

type QueueProps = {
  running: NodeRecord[]
  queued: NodeRecord[]
  clockOffsetMs: number
  onCancel: (node: NodeRecord) => void
  onHover: (id: string | null) => void
  onCenter: (id: string) => void
}

export function ExecutionQueue({ running, queued, clockOffsetMs, onCancel, onHover, onCenter }: QueueProps) {
  const [open, setOpen] = useState(false)
  const active = running.length + queued.length > 0
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!active) {
      setOpen(false)
      return
    }
    if (!open) return
    function outside(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false)
        trigger.current?.focus()
      }
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
      onHover(null)
    }
  }, [active, open, onHover])

  return <div className={`execution-queue${active ? ' is-active' : ''}`} ref={container} aria-hidden={!active}>
    <button className="topbar-control queue-counter" ref={trigger} tabIndex={active ? undefined : -1}
      aria-expanded={active && open} aria-controls={active && open ? 'execution-queue-panel' : undefined}
      title="Notebook queue" onClick={() => setOpen(!open)}>
      <span>{running.length} running</span><span>{queued.length} queued</span>
    </button>
    {active && open && <div className="panel queue-panel" id="execution-queue-panel" aria-label="Notebook queue" role="region">
      {([['Running', running], ['Queued', queued]] as const).map(([heading, nodes]) => nodes.length > 0 && (
        <ul key={heading} aria-label={`${heading} notebooks`}>{nodes.map(node => (
          <li key={node.id} onPointerEnter={() => onHover(node.id)} onPointerLeave={() => onHover(null)}
            onFocus={() => onHover(node.id)} onBlur={() => onHover(null)}>
            <button className="queue-notebook" aria-label={`Center view on ${node.title}`} title={`Center view on ${node.title}`} onClick={() => onCenter(node.id)}>
              <strong>{node.title}</strong>
              {heading === 'Running' && <RunningProgress node={node} clockOffsetMs={clockOffsetMs} />}
            </button>
            <ExecutionCancelButton node={node} onCancel={entry => { setOpen(false); onCancel(entry) }} />
          </li>
        ))}</ul>
      ))}
    </div>}
  </div>
}
