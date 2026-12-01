import { applyOptimisticGraphOperations } from './appHelpers.ts'
import { inputsForNode, outputsForNode } from './helpers.ts'
import { conditionalConnectionNotice, typeCompatibility } from './typeCompatibility.ts'
import type { GraphPatchOperation, ProjectSnapshot, TypeCatalog } from './types'

export type ConnectionTypes = { source: string; target: string }

// Only explicit add_edge operations are user connections. A pipeline template's
// internal edges are trusted, and editing a port does not recreate existing edges.
export function connectionTypesForOperations(snapshot: ProjectSnapshot, operations: GraphPatchOperation[]): ConnectionTypes[] {
  if (!operations.some((operation) => operation.type === 'add_edge')) return []
  const prospective = applyOptimisticGraphOperations(snapshot, operations.filter((operation) => operation.type !== 'add_edge'))?.snapshot ?? snapshot
  return operations.flatMap((operation) => {
    if (operation.type !== 'add_edge') return []
    if (snapshot.graph.edges.some((edge) => edge.source_node === operation.source_node && edge.source_port === operation.source_port && edge.target_node === operation.target_node && edge.target_port === operation.target_port)) return []
    const sourceNode = prospective.graph.nodes.find((node) => node.id === operation.source_node)
    const targetNode = prospective.graph.nodes.find((node) => node.id === operation.target_node)
    const source = sourceNode?.kind === 'organizer'
      ? sourceNode.ui?.organizer_ports?.find((port) => port.key === operation.source_port)?.data_type
      : sourceNode && outputsForNode(sourceNode).find((port) => port.name === operation.source_port)?.data_type
    const target = targetNode?.kind === 'organizer'
      ? targetNode.ui?.organizer_ports?.find((port) => port.key === operation.target_port)?.data_type
      : targetNode && inputsForNode(targetNode).find((port) => port.name === operation.target_port)?.data_type
    return source && target ? [{ source, target }] : []
  })
}

export async function approveConnections(
  connections: ConnectionTypes[], catalog: TypeCatalog | undefined,
  confirm: (message: string) => Promise<boolean>, alreadyConfirmed = false,
): Promise<boolean> {
  if (connections.some(({ source, target }) => typeCompatibility(source, target, catalog) === 'incompatible')) return false
  const notices = [...new Set(connections.flatMap(({ source, target }) => {
    const notice = conditionalConnectionNotice(source, target, catalog)
    return notice ? [notice] : []
  }))]
  return alreadyConfirmed || !notices.length || await confirm(notices.join('\n\n'))
}
