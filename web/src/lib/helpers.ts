import type { ArtifactRecord, ArtifactState, GraphPatchOperation, NodeRecord, Port, ProjectSnapshot, TemplateRecord } from './types'

export const GRID_SIZE = 20
export const PORT_ROW_HEIGHT = GRID_SIZE * 2
export const STANDARD_NODE_HEADER_HEIGHT = GRID_SIZE * 3
export const STANDARD_NODE_PORT_CENTER_OFFSET = GRID_SIZE * 4
export const ORGANIZER_NODE_PORT_CENTER_OFFSET = GRID_SIZE
export const CONSTANT_NODE_WIDTH = GRID_SIZE * 5
export const CONSTANT_NODE_HEIGHT = GRID_SIZE * 2
export const CONSTANT_NODE_PORT_CENTER_OFFSET = GRID_SIZE

export function pipelineTemplateNodeTitle(
  snapshot: Pick<ProjectSnapshot, 'templates'> | null,
  node: NonNullable<NonNullable<TemplateRecord['definition']>['nodes']>[number],
): string {
  if (node.kind !== 'notebook') {
    return node.title
  }
  return snapshot?.templates.find((entry) => entry.kind === 'notebook' && entry.ref === node.template_ref)?.title ?? node.id
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'node'
}

export function inputsForNode(node: NodeRecord): Port[] {
  return node.interface?.inputs ?? []
}

export function organizerPorts(node: NodeRecord): Array<{ key: string; name: string; data_type: string }> {
  return node.ui?.organizer_ports ?? []
}

export function outputsForNode(node: NodeRecord): Port[] {
  if (!node.interface && node.kind === 'constant') {
    return [{
      name: node.ui?.artifact_name ?? 'value', data_type: node.ui?.data_type ?? 'object',
      role: 'output', description: null, default: null, has_default: false,
      kind: 'artifact', direction: 'output',
    }]
  }
  return node.interface?.outputs ?? []
}

export function artifactsForDisplay(snapshot: ProjectSnapshot, artifacts: ArtifactRecord[]): ArtifactRecord[] {
  const nodeOrder = new Map(snapshot.graph.nodes.map((node, index) => [node.id, index]))
  const artifactOrder = new Map<string, Map<string, number>>()

  for (const node of snapshot.graph.nodes) {
    const ports = node.interface?.outputs ?? []
    if (!ports.length) {
      continue
    }
    const order = new Map<string, number>()
    ports
      .slice()
      .sort((left, right) => {
        const leftIndex = left.declaration_index ?? Number.MAX_SAFE_INTEGER
        const rightIndex = right.declaration_index ?? Number.MAX_SAFE_INTEGER
        if (leftIndex !== rightIndex) {
          return leftIndex - rightIndex
        }
        return 0
      })
      .forEach((port, index) => {
        order.set(port.name, index)
      })
    artifactOrder.set(node.id, order)
  }

  return artifacts.slice().sort((left, right) => {
    const leftNodeIndex = nodeOrder.get(left.node_id) ?? Number.MAX_SAFE_INTEGER
    const rightNodeIndex = nodeOrder.get(right.node_id) ?? Number.MAX_SAFE_INTEGER
    if (leftNodeIndex !== rightNodeIndex) {
      return leftNodeIndex - rightNodeIndex
    }

    const leftArtifactIndex = artifactOrder.get(left.node_id)?.get(left.artifact_name) ?? Number.MAX_SAFE_INTEGER
    const rightArtifactIndex = artifactOrder.get(right.node_id)?.get(right.artifact_name) ?? Number.MAX_SAFE_INTEGER
    if (leftArtifactIndex !== rightArtifactIndex) {
      return leftArtifactIndex - rightArtifactIndex
    }

    return 0
  })
}

export function removedOrganizerPortKeys(previousPorts: Array<{ key: string }>, nextPorts: Array<{ key: string }>): string[] {
  const nextKeys = new Set(nextPorts.map((port) => port.key))
  // A lane's stable key is its port identity; its label/type can change without
  // discarding wiring. Compatibility diagnostics belong to the backend.
  return previousPorts.filter((port) => !nextKeys.has(port.key)).map((port) => port.key)
}

export function artifactFor(snapshot: ProjectSnapshot, nodeId: string, artifactName: string): ArtifactRecord | undefined {
  return snapshot.artifacts.find(
    (artifact) => artifact.node_id === nodeId && artifact.artifact_name === artifactName,
  )
}

export function artifactsForRenamedNodes(artifacts: ArtifactRecord[], operations: GraphPatchOperation[]): ArtifactRecord[] {
  return operations.reduce((current, operation) => {
    if (operation.type !== 'rename_node') {
      return current
    }
    return current.map((artifact) => artifact.node_id === operation.node_id
      ? { ...artifact, node_id: operation.new_node_id }
      : artifact)
  }, artifacts)
}

export function artifactIsEmpty(artifact: ArtifactRecord | null | undefined): boolean {
  return artifact?.preview?.kind === 'empty'
}

export function inputBindingSource(snapshot: ProjectSnapshot, nodeId: string, inputName: string) {
  const direct = snapshot.graph.edges.find(
    (edge) => edge.target_node === nodeId && edge.target_port === inputName,
  )
  if (!direct) {
    return null
  }
  return resolveOutputBinding(snapshot, direct.source_node, direct.source_port)
}

export function inputSourcePath(snapshot: ProjectSnapshot, nodeId: string, inputName: string): { nodeId: string; portName: string; edgeIds: string[] } | null {
  const nodeById = new Map(snapshot.graph.nodes.map((node) => [node.id, node]))
  const edgeIds: string[] = []
  const visited = new Set<string>()
  let currentNodeId = nodeId
  let currentPortName = inputName
  while (true) {
    const signature = JSON.stringify([currentNodeId, currentPortName])
    if (visited.has(signature)) return null
    visited.add(signature)
    const edge = snapshot.graph.edges.find((entry) => entry.target_node === currentNodeId && entry.target_port === currentPortName)
    if (!edge) return null
    edgeIds.push(edge.id)
    const source = nodeById.get(edge.source_node)
    if (!source) return null
    if (source.kind === 'constant' || source.kind === 'notebook') {
      return { nodeId: source.id, portName: edge.source_port, edgeIds: edgeIds.reverse() }
    }
    if (source.kind !== 'organizer') return null
    currentNodeId = source.id
    currentPortName = edge.source_port
  }
}

export function resolveOutputBinding(snapshot: ProjectSnapshot, nodeId: string, portName: string): { source_node: string; source_port: string } | null {
  const nodeById = new Map(snapshot.graph.nodes.map((node) => [node.id, node]))
  let currentNodeId = nodeId
  let currentPortName = portName
  const visited = new Set<string>()
  while (true) {
    const signature = `${currentNodeId}:${currentPortName}`
    if (visited.has(signature)) {
      return null
    }
    visited.add(signature)
    const node = nodeById.get(currentNodeId)
    if (!node || node.kind !== 'organizer') {
      return { source_node: currentNodeId, source_port: currentPortName }
    }
    const upstream = snapshot.graph.edges.find(
      (edge) => edge.target_node === currentNodeId && edge.target_port === currentPortName,
    )
    if (!upstream) {
      return null
    }
    currentNodeId = upstream.source_node
    currentPortName = upstream.source_port
  }
}

export function dependencyNodeIds(snapshot: ProjectSnapshot, roots: string[], direction: 'upstream' | 'downstream'): Set<string> {
  const nodeById = new Map(snapshot.graph.nodes.map((node) => [node.id, node]))
  const pending: Array<{ nodeId: string; lane: string | null }> = roots.map((nodeId) => ({ nodeId, lane: null }))
  const visited = new Set<string>()
  const related = new Set(roots)
  while (pending.length) {
    const { nodeId, lane } = pending.pop()!
    const signature = JSON.stringify([nodeId, lane])
    if (visited.has(signature)) continue
    visited.add(signature)
    for (const edge of snapshot.graph.edges) {
      const upstream = direction === 'upstream'
      const endpoint = upstream ? edge.target_node : edge.source_node
      const port = upstream ? edge.target_port : edge.source_port
      if (endpoint !== nodeId || (lane !== null && port !== lane)) continue
      const neighbor = upstream ? edge.source_node : edge.target_node
      const neighborPort = upstream ? edge.source_port : edge.target_port
      const node = nodeById.get(neighbor)
      if (!node) continue
      related.add(neighbor)
      pending.push({ nodeId: neighbor, lane: node.kind === 'organizer' ? neighborPort : null })
    }
  }
  return related
}

export function inputState(snapshot: ProjectSnapshot, nodeId: string, port: Port): ArtifactState {
  const edge = inputBindingSource(snapshot, nodeId, port.name)
  if (!edge) {
    return port.has_default ? 'ready' : 'pending'
  }
  return artifactFor(snapshot, edge.source_node, edge.source_port)?.state ?? 'pending'
}

export function badgeForNode(snapshot: ProjectSnapshot, node: NodeRecord): { label: string; title: string; tone: 'input' | 'template' | 'template-modified' | 'custom' } {
  if (node.kind === 'constant') {
    return { label: 'K', title: 'Constant block', tone: 'input' }
  }
  if (node.kind === 'organizer') {
    return { label: 'O', title: 'Organizer block', tone: 'custom' }
  }
  if (node.kind === 'area') {
    return { label: 'A', title: 'Area block', tone: 'custom' }
  }
  if (node.kind === 'dashboard') {
    return { label: 'D', title: 'Saved dashboard', tone: 'custom' }
  }
  if (node.template?.ref) {
    const unchanged = node.template_status === 'template'
    return {
      label: unchanged ? 'T' : 'T*',
      title: unchanged ? 'Template notebook' : 'Template notebook edited after creation',
      tone: unchanged ? 'template' : 'template-modified',
    }
  }
  return { label: 'C', title: 'Custom notebook', tone: 'custom' }
}

export function artifactCounts(snapshot: ProjectSnapshot, nodeId: string) {
  const nodeArtifacts = snapshot.artifacts.filter((artifact) => artifact.node_id === nodeId)
  return {
    ready: nodeArtifacts.filter((artifact) => artifact.state === 'ready').length,
    stale: nodeArtifacts.filter((artifact) => artifact.state === 'stale').length,
    pending: nodeArtifacts.filter((artifact) => artifact.state === 'pending').length,
  }
}

export function globalArtifactCounts(snapshot: ProjectSnapshot) {
  return {
    ready: snapshot.artifacts.filter((artifact) => artifact.state === 'ready').length,
    stale: snapshot.artifacts.filter((artifact) => artifact.state === 'stale').length,
    pending: snapshot.artifacts.filter((artifact) => artifact.state === 'pending').length,
  }
}

export function currentRun(snapshot: ProjectSnapshot) {
  const inflight = snapshot.runs.filter(
    (run) => (run.status === 'queued' || run.status === 'running') && run.mode !== 'edit_run',
  )
  if (!inflight.length) {
    return null
  }
  return inflight.sort((left, right) => {
    const leftTime = new Date(left.started_at ?? left.ended_at ?? 0).getTime()
    const rightTime = new Date(right.started_at ?? right.ended_at ?? 0).getTime()
    return rightTime - leftTime
  })[0]
}

export function runNodeSequence(run: ProjectSnapshot['runs'][number] | null | undefined): string[] {
  if (!run || typeof run.target_json !== 'object' || run.target_json === null) {
    return []
  }
  const sequence: string[] = []
  const target = run.target_json as Record<string, unknown>
  const plan = Array.isArray(target.plan) ? target.plan : null
  const nodeIds = Array.isArray(target.node_ids) ? target.node_ids : null
  const directNodeId = typeof target.node_id === 'string' ? target.node_id : null

  if (plan) {
    sequence.push(...plan.filter((value): value is string => typeof value === 'string'))
  }
  if (!sequence.length && nodeIds) {
    sequence.push(...nodeIds.filter((value): value is string => typeof value === 'string'))
  }
  if (!sequence.length && directNodeId) {
    sequence.push(directNodeId)
  }
  return Array.from(new Set(sequence))
}

export function activeRunNodeId(snapshot: ProjectSnapshot, run: ProjectSnapshot['runs'][number] | null | undefined): string | null {
  const activeNode = snapshot.graph.nodes.find((node) => node.orchestrator_state?.status === 'running')
  return activeNode?.id ?? null
}

export function queuedRunNodeIds(snapshot: ProjectSnapshot, run: ProjectSnapshot['runs'][number] | null | undefined): string[] {
  return snapshot.graph.nodes
    .filter((node) => node.orchestrator_state?.status === 'queued')
    .map((node) => node.id)
}

export function templateByRef(snapshot: ProjectSnapshot, ref: string | null | undefined): TemplateRecord | null {
  if (!ref) {
    return null
  }
  return snapshot.templates.find((template) => template.ref === ref) ?? null
}

export function formatType(type: string): string {
  return type.replace('pandas.', '').replace('networkx.', '')
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) {
    return 'Not available'
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return date.toLocaleString()
}

export function formatBytes(value: number | null | undefined): string {
  const size = Math.max(0, value ?? 0)
  if (size < 1000) {
    return `${size} B`
  }
  if (size < 1_000_000) {
    return `${(size / 1000).toFixed(size >= 10_000 ? 0 : 1)} kB`
  }
  if (size < 1_000_000_000) {
    return `${(size / 1_000_000).toFixed(size >= 10_000_000 ? 0 : 1)} MB`
  }
  return `${(size / 1_000_000_000).toFixed(1)} GB`
}

export function formatDurationSeconds(value: number): string {
  const clampedValue = Math.max(0, value)
  if (clampedValue < 60) {
    return `${clampedValue.toFixed(1)}s`
  }
  const totalSeconds = Math.floor(clampedValue)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}h${minutes}m${seconds}s`
  }
  if (minutes > 0) {
    return `${minutes}m${seconds}s`
  }
  return `${seconds}s`
}

export function buildNodeLookup(snapshot: ProjectSnapshot): Record<string, NodeRecord> {
  return Object.fromEntries(snapshot.graph.nodes.map((node) => [node.id, node]))
}
