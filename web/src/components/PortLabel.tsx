import { formatType } from '../lib/helpers'
import type { TypeCatalog } from '../lib/types'
import { typeColor } from '../lib/typeColors'

export { TYPE_COLORS } from '../lib/typeColors'

type PortLabelProps = {
  name: string
  label?: string | null
  dataType: string
  typeCatalog?: TypeCatalog
  className: string
  title?: string
  showTypeDot?: boolean
  typeDotPosition?: 'before' | 'after'
}

export function displayPortName({ name, label }: { name: string; label?: string | null }): string {
  return label?.trim() || name
}

export function PortLabel({ name, label, dataType, typeCatalog, className, title, showTypeDot = false, typeDotPosition = 'after' }: PortLabelProps) {
  const displayName = displayPortName({ name, label })
  const color = typeColor(dataType, typeCatalog)

  return (
    <div className={className} title={title ?? `${displayName} (${dataType})`}>
      <strong>{displayName}</strong>
      <span className={`port-type-label ${typeDotPosition === 'before' ? 'dot-before' : 'dot-after'}`}>
        {showTypeDot && typeDotPosition === 'before' ? <span className="port-type-dot" style={{ backgroundColor: color }} aria-hidden="true" /> : null}
        <span className="port-type-text">{formatType(dataType)}</span>
        {showTypeDot && typeDotPosition === 'after' ? <span className="port-type-dot" style={{ backgroundColor: color }} aria-hidden="true" /> : null}
      </span>
    </div>
  )
}
