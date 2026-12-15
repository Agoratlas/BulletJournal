import { useEffect, useRef, type ReactNode } from 'react'

export function viewportPopoverPlacement(
  anchor: Pick<DOMRect, 'top' | 'right' | 'bottom'>,
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
) {
  const gap = 8
  const below = Math.min(viewport.height - gap, Math.max(gap, anchor.bottom + gap))
  const above = Math.min(viewport.height - gap, Math.max(gap, anchor.top - gap))
  const spaceBelow = viewport.height - gap - below
  const spaceAbove = above - gap
  const placeBelow = panel.height <= spaceBelow || spaceBelow >= spaceAbove
  return {
    left: Math.max(gap, Math.min(anchor.right - panel.width, viewport.width - gap - panel.width)),
    top: placeBelow ? below : null,
    bottom: placeBelow ? null : viewport.height - above,
    maxHeight: placeBelow ? spaceBelow : spaceAbove,
  }
}

export function ViewportPopover({ open, onDismiss, className, children }: {
  open: boolean
  onDismiss?: () => void
  className: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const panel = ref.current
    // Render the panel directly after its trigger to keep the keyboard order.
    const anchor = panel?.previousElementSibling
    if (!open || !panel || !anchor) return

    const position = () => {
      if (!panel.matches(':popover-open')) return
      const { clientWidth: width, clientHeight: height } = document.documentElement
      const placement = viewportPopoverPlacement(anchor.getBoundingClientRect(), {
        width: panel.offsetWidth,
        height: panel.scrollHeight + panel.offsetHeight - panel.clientHeight,
      }, { width, height })
      panel.style.left = `${placement.left}px`
      panel.style.top = placement.top === null ? 'auto' : `${placement.top}px`
      panel.style.bottom = placement.bottom === null ? 'auto' : `${placement.bottom}px`
      panel.style.setProperty('--popover-max-height', `${placement.maxHeight}px`)
    }

    panel.showPopover()
    position()
    const observer = new ResizeObserver(position)
    observer.observe(anchor)
    observer.observe(panel)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      if (panel.matches(':popover-open')) panel.hidePopover()
    }
  }, [open])

  useEffect(() => {
    const panel = ref.current
    if (!open || !onDismiss || !panel) return
    const syncOpen = () => {
      if (!panel.matches(':popover-open')) onDismiss()
    }
    panel.addEventListener('toggle', syncOpen)
    return () => panel.removeEventListener('toggle', syncOpen)
  }, [open, onDismiss])

  const popover = { popover: onDismiss ? 'auto' : 'manual' }
  return <div {...popover} ref={ref} className={`viewport-popover ${className}`}>{children}</div>
}
