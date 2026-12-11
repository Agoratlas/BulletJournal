import { memo, useLayoutEffect, useRef } from 'react'
import { SimpleMarkdown } from './SimpleMarkdown'

const MIN_FONT_SIZE = 12
const MAX_FONT_SIZE = 28

function largestFit(low: number, high: number, fits: (value: number) => boolean) {
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return low
}

// Copy a prefix of the rendered Markdown, so the ellipsis wraps with the final
// text run and the source (including nested formatting) stays intact on resize.
function cropMarkdown(source: HTMLElement, preview: HTMLElement, fits: () => boolean) {
  const range = document.createRange()
  range.setStart(source, 0)
  function showPrefix(length: number) {
    if (length === 0) {
      preview.textContent = '…'
      return fits()
    }
    const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (length > node.length) {
        length -= node.length
        continue
      }
      // Keep both UTF-16 code units of a character on the same side of the cut.
      if ((node.data.codePointAt(length - 1) ?? 0) > 0xffff) length--
      range.setEnd(node, length)
      const fragment = range.cloneContents()
      let last = fragment.lastChild!
      while (last.lastChild) last = last.lastChild
      last.textContent = (last.textContent ?? '').trimEnd() + '…'
      preview.replaceChildren(fragment)
      return fits()
    }
    return false
  }

  // Probe from the start rather than cloning half of a potentially very long note.
  let high = 64
  while (showPrefix(high)) high *= 2
  const length = largestFit(0, high - 1, showPrefix)
  if (!showPrefix(length)) preview.replaceChildren()
}

export const NoteText = memo(function NoteText({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = ref.current!
    const source = box.firstElementChild as HTMLElement
    const preview = previewRef.current!
    function fit() {
      source.hidden = false
      preview.hidden = true
      const height = box.getBoundingClientRect().height
      function fits(content: HTMLElement) {
        return content.getBoundingClientRect().height <= height && content.scrollWidth <= box.clientWidth
      }
      function fitsFont(size: number) {
        box.style.fontSize = `${size}px`
        return fits(source)
      }
      if (fitsFont(MAX_FONT_SIZE)) return
      if (fitsFont(MIN_FONT_SIZE)) {
        box.style.fontSize = `${largestFit(MIN_FONT_SIZE, MAX_FONT_SIZE - 1, fitsFont)}px`
        return
      }
      source.hidden = true
      preview.hidden = false
      cropMarkdown(source, preview, () => fits(preview))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(box)
    document.fonts.addEventListener('loadingdone', fit)
    return () => {
      observer.disconnect()
      document.fonts.removeEventListener('loadingdone', fit)
    }
  }, [text])

  return <div ref={ref} className="note-text">
    <SimpleMarkdown text={text} preserveLineBreaks />
    <div ref={previewRef} className="simple-markdown" hidden />
  </div>
})
