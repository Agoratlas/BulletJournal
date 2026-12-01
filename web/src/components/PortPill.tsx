import { PortLabel } from './PortLabel'
import { typeColor } from '../lib/typeColors'
import type { TypeCatalog } from '../lib/types'

type PortPillProps = {
  name: string
  label?: string | null
  dataType: string
  typeCatalog?: TypeCatalog
  side: 'input' | 'output'
  compact?: boolean
}

export function PortPill({ name, label, dataType, typeCatalog, side, compact = false }: PortPillProps) {
  const color = typeColor(dataType, typeCatalog)

  return (
    <div className={`port-pill port-pill-${side} ${compact ? 'compact' : ''}`}>
      <span className="port-circle" style={{ backgroundColor: color }} />
      <PortLabel name={name} label={label} dataType={dataType} typeCatalog={typeCatalog} className="port-copy" />
    </div>
  )
}
