import type { EdgeRecord, GraphPatchOperation, LayoutRecord, NodeRecord, NoticeRecord, ProjectSnapshot, TombstoneMutation } from './lib/types'

export type PalettePreviewBlock = {
  key: string
  title: string
  kind: NodeRecord['kind']
  x: number
  y: number
  width: number
  height: number
}

export type PaletteEntry = {
  key: string
  title: string
  description?: string
  documentation?: string
  kind: 'empty' | 'constant' | 'organizer' | 'area' | 'note' | 'dashboard' | 'template' | 'pipeline'
  templateRef?: string
  templateName?: string
  templateProvider?: string
  previewSize?: {
    width: number
    height: number
  }
  previewBlocks?: PalettePreviewBlock[]
}

export type PortActionMenuState = {
  nodeId: string
  portName: string
  side: 'input' | 'output'
  x: number
  y: number
}

// Includes Dataset types registered by the server's installed providers.
export type ConstantValueType = string

export type DataFrameUploadFormat = 'parquet' | 'csv_comma' | 'csv_semicolon' | 'csv_tab' | 'xlsx'

export type ConstantUploadProgress = { loaded: number; total: number; bytesPerSecond: number; complete: boolean }

export type ConstantEditorPayload = {
  dataType: ConstantValueType
  jsonText: string
  uploadFile: File | null
  jsonUploadFile: File | null
  dataframeFormat: DataFrameUploadFormat
  onUploadProgress: (progress: ConstantUploadProgress) => void
}

export type AppNotice = NoticeRecord & {
  origin: 'snapshot' | 'client'
}

export type GraphMutationPlan = {
  operations: GraphPatchOperation[]
  followUpOperations?: GraphPatchOperation[]
}

export type GraphHistoryEntry = {
  undo: GraphMutationPlan
  redo: GraphMutationPlan
  deletion?: TombstoneMutation[]
}

export type ClipboardNodeRecord = {
  node: NodeRecord
  layout: LayoutRecord
  sourceText: string | null
  constantValue: unknown
}

export type ClipboardGraph = {
  nodes: ClipboardNodeRecord[]
  edges: EdgeRecord[]
}

export type NodeActionItem = {
  key: string
  label: string
  href?: string
  newTab?: boolean
  tone?: 'default' | 'danger' | 'success'
  disabled?: boolean
  title?: string
  className?: string
  onClick?: () => void
}

export type OptimisticGraphState = {
  snapshot: ProjectSnapshot
  clearSelection?: boolean
  clearArtifacts?: boolean
}

export type SnapshotLike = Pick<ProjectSnapshot, 'project' | 'graph' | 'validation_issues' | 'notices' | 'artifacts' | 'runs' | 'checkpoints' | 'templates'>
