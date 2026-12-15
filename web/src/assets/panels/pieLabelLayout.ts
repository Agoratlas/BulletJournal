import { expressionFunction } from 'vega'

import { VEGA_PANEL_FONT_FAMILY } from '../shared/fonts'

export const PIE_LABEL_FONT_WEIGHT = 600

let labelContext: CanvasRenderingContext2D | null | undefined

function measureLabel(text: string, fontSize: number) {
  if (typeof document !== 'undefined') {
    labelContext ??= document.createElement('canvas').getContext('2d')
  }
  if (!labelContext) {
    // Headless Vega views can still lay out the chart without a browser canvas.
    return { halfWidth: text.length * fontSize * 0.4, halfHeight: fontSize * 0.55, dx: 0, dy: fontSize * 0.3 }
  }

  labelContext.font = `${PIE_LABEL_FONT_WEIGHT} ${fontSize}px "${VEGA_PANEL_FONT_FAMILY}"`
  labelContext.textAlign = 'center'
  labelContext.textBaseline = 'alphabetic'
  const { actualBoundingBoxLeft, actualBoundingBoxRight, actualBoundingBoxAscent, actualBoundingBoxDescent } = labelContext.measureText(text)
  return {
    halfWidth: (actualBoundingBoxLeft + actualBoundingBoxRight) / 2,
    halfHeight: (actualBoundingBoxAscent + actualBoundingBoxDescent) / 2,
    dx: (actualBoundingBoxLeft - actualBoundingBoxRight) / 2,
    dy: (actualBoundingBoxAscent - actualBoundingBoxDescent) / 2,
  }
}

// Ease from an edge anchor to a corner anchor within about 14.5° of the horizontal axis.
const AXIS_TRANSITION = 0.25

function easeAxisAnchor(component: number, halfSize: number, edge: number, halfAngle: number) {
  const center = component * edge + halfSize * component / AXIS_TRANSITION
  // Keep the contact inside the slice, with a margin from the neighboring slice.
  const minAngle = Math.max(0, Math.asin(component) - 0.9 * halfAngle)
  const contact = Math.max(edge * Math.sin(minAngle), center - halfSize)
  return { component: contact / edge, offset: contact > 0 ? halfSize : center }
}

function pieLabelLayout(
  label: string,
  angle: number,
  halfAngle: number,
  fontSize: number,
  position: number,
  outerRadius: number,
  innerRadius: number,
  strokeWidth: number,
  width: number,
  height: number,
) {
  const text = label.replace(/[ \t\r\n]+/g, ' ').trim()
  const outwardX = Math.sin(angle)
  const outwardY = -Math.cos(angle)
  const x = Math.abs(outwardX)
  const y = Math.abs(outwardY)
  // Keep labels centered on the corresponding axis at exact cardinal angles.
  const sideX = x < 1e-6 ? 0 : Math.sign(outwardX)
  const sideY = y < 1e-6 ? 0 : Math.sign(outwardY)
  const target = outerRadius * position / 100
  const outside = position >= 100
  const edge = outerRadius + strokeWidth / 2

  function place(text: string) {
    const { halfWidth, halfHeight, dx, dy } = measureLabel(text, fontSize)
    // Offset the center away from the pie so the polar anchor is on the inward edge or corner.
    const offsetX = outside ? halfWidth * sideX : 0
    let offsetY = outside ? halfHeight * sideY : 0
    let anchorX = sideX === 0 ? 0 : x
    let anchorY = sideY === 0 ? 0 : y
    if (outside && anchorY < AXIS_TRANSITION) {
      const eased = easeAxisAnchor(anchorY, halfHeight, edge, halfAngle)
      anchorY = eased.component
      anchorX = Math.sqrt(1 - anchorY ** 2)
      offsetY = eased.offset * sideY
    }
    const maxX = width / 2 - 4 - halfWidth - Math.abs(offsetX)
    const maxY = height / 2 - 4 - halfHeight - Math.abs(offsetY)
    if (maxX < 0 || maxY < 0) return null
    const maxRadius = Math.min(anchorX === 0 ? Infinity : maxX / anchorX, anchorY === 0 ? Infinity : maxY / anchorY)
    if (outside) {
      if (maxRadius < edge) return null
      const theta = Math.atan2(anchorX * sideX, -anchorY * sideY)
      return { text, dx: dx + offsetX, dy: dy + offsetY, theta, radius: Math.min(maxRadius, target + strokeWidth / 2) }
    }

    const extent = target < innerRadius ? halfWidth * x + halfHeight * y : 0
    return { text, dx, dy, theta: angle, radius: Math.max(0, Math.min(maxRadius, target - extent)) }
  }

  const full = place(text)
  if (full) return full

  // Shorten the text before placing it so it can fit without crossing the pie edge.
  let shortened = place('…')
  if (!shortened) return { text: '', dx: 0, dy: 0, theta: angle, radius: 0 }

  const characters = Array.from(text)
  let first = 1
  let last = characters.length - 1
  while (first <= last) {
    const middle = Math.floor((first + last) / 2)
    const candidate = place(`${characters.slice(0, middle).join('').trimEnd()}…`)
    if (candidate) {
      shortened = candidate
      first = middle + 1
    } else {
      last = middle - 1
    }
  }
  return shortened
}

expressionFunction('bulletJournalPieLabelLayout', pieLabelLayout)
