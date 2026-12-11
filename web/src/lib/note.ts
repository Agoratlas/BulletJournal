import type { LayoutRecord, NodeRecord, GraphPatchOperation } from './types'

export const NOTE_SIZE = 300
export const NOTE_COLORS = {
  yellow: '#ffeb85', peach: '#ffc893', coral: '#ffa79d', pink: '#ffb8d6',
  lavender: '#d8c3ff', blue: '#aad8ff', mint: '#9de6cf', lime: '#d1ed99',
}

export type NoteContent = { text: string; color: keyof typeof NOTE_COLORS }

export function noteContent(node?: NodeRecord): NoteContent {
  return { text: node?.ui?.text ?? '', color: node?.ui?.color ?? 'yellow' }
}

export function noteAddOperationForNode(node: NodeRecord, layout: LayoutRecord, nodeId: string, title = node.title): GraphPatchOperation {
  return { ...layout, type: 'add_note_node', node_id: nodeId, title, ...noteContent(node) }
}
