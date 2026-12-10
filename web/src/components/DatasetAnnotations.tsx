import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import type { DatasetDescription } from '../lib/types'

export const DatasetDescriptionContext = createContext<DatasetDescription | null>(null)

function hasAnnotations(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
}

export function DatasetAnnotations({ annotations }: { annotations?: Record<string, unknown> }) {
  if (!hasAnnotations(annotations)) return null
  return (
    <details className="dataset-annotations">
      <summary>Dataset annotations</summary>
      <pre className="code-block">{JSON.stringify(annotations, null, 2)}</pre>
    </details>
  )
}

export function DatasetColumnLabel({ column, title = column }: { column: string; title?: string }) {
  const description = useContext(DatasetDescriptionContext)
  const primaryKey = description?.primary_key === column
  const values = description?.columns?.[column]?.annotations
  const annotations = hasAnnotations(values) ? values : undefined
  if (!primaryKey && !annotations) {
    return <span className="asset-table-column-title" title={title}>{title}</span>
  }
  return <AnnotatedLabel title={title} primaryKey={primaryKey} annotations={annotations} />
}

function AnnotatedLabel({ title, primaryKey, annotations }: {
  title: string
  primaryKey: boolean
  annotations?: Record<string, unknown>
}) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const tooltip = useRef<HTMLDivElement>(null)
  const id = useId()
  const popover = { id, popover: 'auto' }
  const trigger = { popovertarget: id, popovertargetaction: 'show' }

  useEffect(() => {
    if (!open) return
    const anchor = button.current!
    const panel = tooltip.current!
    const header = anchor.closest('th')!
    const scrollArea = header.closest('.table-wrap')!
    function position() {
      const rect = header.getBoundingClientRect()
      const bounds = scrollArea.getBoundingClientRect()
      if (rect.right <= bounds.left || rect.left >= bounds.right || rect.bottom <= 0 || rect.top >= window.innerHeight) {
        setOpen(false)
        return
      }
      const left = Math.min(anchor.getBoundingClientRect().left, window.innerWidth - panel.offsetWidth - 4)
      const below = window.innerHeight - rect.bottom
      const top = panel.offsetHeight > below && rect.top > below ? rect.top - panel.offsetHeight : rect.bottom
      panel.style.left = `${Math.max(4, left)}px`
      panel.style.top = `${Math.max(0, top)}px`
    }
    function leave(event: MouseEvent) {
      if (!header.contains(event.relatedTarget as Node) && !header.contains(document.activeElement)) setOpen(false)
    }
    function syncOpen() {
      if (!panel.matches(':popover-open')) setOpen(false)
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    panel.showPopover?.()
    position()
    panel.addEventListener('toggle', syncOpen)
    header.addEventListener('mouseleave', leave)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('keydown', dismissOnEscape, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      panel.removeEventListener('toggle', syncOpen)
      header.removeEventListener('mouseleave', leave)
      document.removeEventListener('keydown', dismissOnEscape, true)
    }
  }, [open, title, annotations, primaryKey])

  return (
    <div className={`dataset-column-label${primaryKey ? ' dataset-primary-key' : ''}`} onBlur={(event) => {
      if (event.relatedTarget !== button.current && !tooltip.current?.contains(event.relatedTarget)) setOpen(false)
    }}>
      <button
        {...trigger} ref={button} type="button" className="dataset-column-trigger"
        aria-label={`${title}${primaryKey ? ', primary key' : ''}${annotations ? ', annotations' : ''}`}
        aria-describedby={open ? id : undefined}
        onMouseEnter={() => setOpen(true)} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      >
        <span className="asset-table-column-title">{title}</span>
        {annotations && <span className="dataset-annotation-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div {...popover} ref={tooltip} role="tooltip" tabIndex={-1} className="dataset-column-tooltip">
          <strong>{title}</strong>
          {primaryKey && <span className="dataset-key-caption">Primary key</span>}
          {annotations && <pre className="code-block">{JSON.stringify(annotations, null, 2)}</pre>}
        </div>
      )}
    </div>
  )
}
