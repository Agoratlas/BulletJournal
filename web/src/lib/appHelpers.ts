import { appUrl } from './api'
import { NOTE_SIZE } from './note'
import { CONSTANT_NODE_HEIGHT, CONSTANT_NODE_WIDTH, GRID_SIZE, PORT_ROW_HEIGHT, STANDARD_NODE_HEADER_HEIGHT, artifactsAfterGraphOperations, dependencyNodeIds, inputBindingSource, pipelineTemplateNodeTitle, removedOrganizerPortKeys } from './helpers'
import type { ArtifactRecord, DashboardRecord, GraphPatchOperation, GraphPatchResponse, LayoutRecord, NodeRecord, ProjectSnapshot, TemplateRecord } from './types'
import type { AppNotice, ConstantValueType, GraphMutationPlan, OptimisticGraphState, PaletteEntry, PalettePreviewBlock, PortActionMenuState, SnapshotLike } from '../appTypes'

type EditorSessionNoticeDetails = {
  session_id: string
  session_url: string
  ready?: boolean
}

const MARKDOWN_CODE_SPAN_PATTERN = /(`[^`]*`)/g
const MARKDOWN_VALUE_PATTERN = /(^|[^A-Za-z0-9`])([A-Za-z0-9]+(?:[._/-][A-Za-z0-9]+)+)(?=$|[^A-Za-z0-9`])/g

export const DATAFRAME_CSV_DOWNLOAD_MAX_BYTES = 100_000_000

export function blockCreateMode(entry: PaletteEntry): 'notebook' | 'constant' | 'pipeline' | null {
  if (entry.kind === 'pipeline') {
    return 'pipeline'
  }
  if (entry.kind === 'constant') {
    return 'constant'
  }
  if (entry.kind === 'organizer' || entry.kind === 'area' || entry.kind === 'note') {
    return null
  }
  return 'notebook'
}

export function normalizeNodeId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
}

export function edgeIdForPorts(sourceNode: string, sourcePort: string, targetNode: string, targetPort: string): string {
  return `${sourceNode}.${sourcePort}__${targetNode}.${targetPort}`
}

export function copiedTitle(title: string): string {
  return title.endsWith(' Copy') ? title : `${title} Copy`
}

export function uniqueCopiedNodeId(baseNodeId: string, existingNodeIds: Set<string>): string {
  const baseCopyId = normalizeNodeId(`${baseNodeId}_copy`) || 'node_copy'
  if (!existingNodeIds.has(baseCopyId)) {
    return baseCopyId
  }
  let index = 2
  while (existingNodeIds.has(`${baseCopyId}_${index}`)) {
    index += 1
  }
  return `${baseCopyId}_${index}`
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

function suffixedNodeId(nodeIdSuffix: string | null | undefined, templateNodeId: string): string {
  const normalizedSuffix = normalizeNodeId(nodeIdSuffix ?? '')
  return normalizedSuffix ? `${templateNodeId}_${normalizedSuffix}` : templateNodeId
}

export function artifactEndpoint(artifact: ArtifactRecord, action: 'download' | 'content'): string {
  const nodeId = encodeURIComponent(artifact.node_id)
  const artifactName = encodeURIComponent(artifact.artifact_name)
  return appUrl(`/api/v1/artifacts/${nodeId}/${artifactName}/${action}`)
}

export function createClientNotice(
  issueId: string,
  severity: 'error' | 'warning',
  code: string,
  message: string,
  options: { nodeId?: string | null; details?: Record<string, unknown> } = {},
): AppNotice {
  return {
    issue_id: issueId,
    node_id: options.nodeId ?? null,
    severity,
    code,
    message: autoFormatMarkdownValues(message),
    details: options.details ?? {},
    created_at: new Date().toISOString(),
    origin: 'client',
  }
}

export function formatMarkdownCode(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``
}

export function autoFormatMarkdownValues(text: string): string {
  return text
    .split(MARKDOWN_CODE_SPAN_PATTERN)
    .map((segment) => {
      if (segment.startsWith('`') && segment.endsWith('`')) {
        return segment
      }
      return segment.replace(MARKDOWN_VALUE_PATTERN, (_match, prefix: string, value: string) => `${prefix}${formatMarkdownCode(value)}`)
    })
    .join('')
}

function describeNodeLabel(title: string, nodeId: string): string {
  if (title === nodeId) {
    return formatMarkdownCode(nodeId)
  }
  return `${formatMarkdownCode(title)} (${formatMarkdownCode(nodeId)})`
}

export function runFailureMessage(response: Record<string, unknown>, fallback: string): string {
  const directError = response.error
  if (typeof directError === 'string' && directError.trim()) {
    return directError
  }
  const nodeResults = response.node_results
  if (nodeResults && typeof nodeResults === 'object') {
    const nestedError = (nodeResults as { error?: unknown }).error
    if (typeof nestedError === 'string' && nestedError.trim()) {
      return nestedError
    }
  }
  return fallback
}

export function runFailureNodeId(response: Record<string, unknown>): string | null {
  if (typeof response.node_id === 'string' && response.node_id.trim()) {
    return response.node_id
  }
  const nodeResults = response.node_results
  if (nodeResults && typeof nodeResults === 'object') {
    const nestedNodeId = (nodeResults as { node_id?: unknown }).node_id
    if (typeof nestedNodeId === 'string' && nestedNodeId.trim()) {
      return nestedNodeId
    }
  }
  return null
}

export function formatRunFailureMessage(snapshot: ProjectSnapshot | null | undefined, response: Record<string, unknown>, fallback: string): string {
  const message = autoFormatMarkdownValues(runFailureMessage(response, fallback))
  const nodeId = runFailureNodeId(response)
  if (!nodeId) {
    return message
  }
  const failedNode = snapshot?.graph.nodes.find((node) => node.id === nodeId)
  if (!failedNode) {
    return `Run failed in ${formatMarkdownCode(nodeId)}. ${message}`
  }
  return `Run failed in ${describeNodeLabel(failedNode.title, failedNode.id)}. ${message}`
}

function describeNode(snapshot: ProjectSnapshot | null | undefined, nodeId: string): string {
  const node = snapshot?.graph.nodes.find((entry) => entry.id === nodeId)
  if (!node) {
    return formatMarkdownCode(nodeId)
  }
  return describeNodeLabel(node.title, node.id)
}

export function formatRunBlockedMessage(
  snapshot: ProjectSnapshot | null | undefined,
  nodeId: string | null | undefined,
  response: Record<string, unknown>,
): string {
  const blockedInputs = Array.isArray(response.blocked_inputs) ? response.blocked_inputs : []
  const runLabel = typeof nodeId === 'string' && nodeId.trim() ? `Run for ${describeNode(snapshot, nodeId)} ` : 'This run '
  if (!blockedInputs.length) {
    return `${runLabel}is blocked by missing or pending inputs.`
  }
  const summaries = blockedInputs
    .map((blockedInput) => {
      if (!blockedInput || typeof blockedInput !== 'object') {
        return null
      }
      const record = blockedInput as { name?: unknown; source?: unknown; state?: unknown }
      const name = typeof record.name === 'string' && record.name.trim() ? record.name : 'unknown input'
      const source = typeof record.source === 'string' && record.source.trim() ? ` from \`${record.source}\`` : ''
      const state = typeof record.state === 'string' && record.state.trim() ? record.state : 'missing'
      return `\`${name}\`${source} is ${state}`
    })
    .filter((summary): summary is string => summary !== null)
  if (!summaries.length) {
    return `${runLabel}is blocked by missing or pending inputs.`
  }
  return `${runLabel}is blocked by missing or pending inputs: ${summaries.join(', ')}.`
}

export function isManagedRunFailure(response: Record<string, unknown>): boolean {
  return response.status === 'failed' && typeof response.run_id === 'string'
}

export function isEditorOpenConflict(message: string): boolean {
  return message.includes('An editor is open for this notebook.')
}

export function isFreezeConflict(message: string): boolean {
  return message.toLowerCase().includes('frozen') && message.includes('Unfreeze')
}

export function editorSessionDetails(details: Record<string, unknown>): EditorSessionNoticeDetails | null {
  if (typeof details.session_id !== 'string' || typeof details.session_url !== 'string') {
    return null
  }
  return {
    session_id: details.session_id,
    session_url: details.session_url,
    ready: typeof details.ready === 'boolean' ? details.ready : undefined,
  }
}

export function artifactTargetForPort(snapshot: ProjectSnapshot, menu: PortActionMenuState): { nodeId: string; artifactName: string } | null {
  if (menu.side === 'output') {
    return { nodeId: menu.nodeId, artifactName: menu.portName }
  }
  const binding = inputBindingSource(snapshot, menu.nodeId, menu.portName)
  if (!binding) {
    return null
  }
  return { nodeId: binding.source_node, artifactName: binding.source_port }
}

export function edgeIdsForPort(snapshot: ProjectSnapshot, menu: PortActionMenuState): string[] {
  return snapshot.graph.edges
    .filter((edge) => {
      if (menu.side === 'output') {
        return edge.source_node === menu.nodeId && edge.source_port === menu.portName
      }
      return edge.target_node === menu.nodeId && edge.target_port === menu.portName
    })
    .map((edge) => edge.id)
}

function downstreamNodeIds(snapshot: ProjectSnapshot, rootNodeIds: string[]): Set<string> {
  return dependencyNodeIds(snapshot, rootNodeIds, 'downstream')
}

export function upstreamNodeIds(snapshot: ProjectSnapshot, nodeIds: string[]): string[] {
  const ancestors = dependencyNodeIds(snapshot, nodeIds, 'upstream')
  nodeIds.forEach((nodeId) => ancestors.delete(nodeId))
  return snapshot.graph.nodes.filter((node) => ancestors.has(node.id)).map((node) => node.id)
}

export function topologicallyOrderNodeIds(snapshot: ProjectSnapshot, nodeIds: string[]): string[] {
  const selected = new Set(nodeIds)
  const upstreamByNodeId = new Map<string, Set<string>>()
  const downstreamByNodeId = new Map<string, string[]>()
  for (const edge of snapshot.graph.edges) {
    const upstream = upstreamByNodeId.get(edge.target_node) ?? new Set<string>()
    upstream.add(edge.source_node)
    upstreamByNodeId.set(edge.target_node, upstream)
    const downstream = downstreamByNodeId.get(edge.source_node) ?? []
    downstream.push(edge.target_node)
    downstreamByNodeId.set(edge.source_node, downstream)
  }
  const indegree = new Map<string, number>()
  for (const nodeId of selected) {
    indegree.set(nodeId, [...(upstreamByNodeId.get(nodeId) ?? [])].filter((upstreamId) => selected.has(upstreamId)).length)
  }
  const queue = [...selected].filter((nodeId) => indegree.get(nodeId) === 0).sort()
  const ordered: string[] = []
  while (queue.length) {
    const nodeId = queue.shift() as string
    ordered.push(nodeId)
    for (const downstreamId of downstreamByNodeId.get(nodeId) ?? []) {
      if (!selected.has(downstreamId)) {
        continue
      }
      const remaining = (indegree.get(downstreamId) ?? 0) - 1
      indegree.set(downstreamId, remaining)
      if (remaining === 0) {
        queue.push(downstreamId)
        queue.sort()
      }
    }
  }
  return ordered
}

export function frozenBlockBlockersForStaleRoots(snapshot: ProjectSnapshot, rootNodeIds: string[]): NodeRecord[] {
  const affectedNodeIds = downstreamNodeIds(snapshot, rootNodeIds)
  return snapshot.graph.nodes.filter((node) => Boolean(node.ui?.frozen) && affectedNodeIds.has(node.id))
}

export function frozenBlockBlockersForDelete(snapshot: ProjectSnapshot, nodeId: string): NodeRecord[] {
  const blockers: NodeRecord[] = []
  const seen = new Set<string>()
  const node = snapshot.graph.nodes.find((entry) => entry.id === nodeId) ?? null
  if (node?.ui?.frozen) {
    blockers.push(node)
    seen.add(node.id)
  }
  const staleRoots = Array.from(new Set(
    snapshot.graph.edges
      .filter((edge) => edge.source_node === nodeId)
      .map((edge) => edge.target_node),
  ))
  for (const blocker of frozenBlockBlockersForStaleRoots(snapshot, staleRoots)) {
    if (seen.has(blocker.id)) {
      continue
    }
    blockers.push(blocker)
    seen.add(blocker.id)
  }
  return blockers
}

export function frozenBlockBlockersForRemovedEdges(snapshot: ProjectSnapshot, edgeIds: string[]): NodeRecord[] {
  const staleRoots = Array.from(new Set(
    snapshot.graph.edges
      .filter((edge) => edgeIds.includes(edge.id))
      .map((edge) => edge.target_node),
  ))
  return frozenBlockBlockersForStaleRoots(snapshot, staleRoots)
}

export function freezeBlockMessage(blockers: NodeRecord[]): string {
  const labels = blockers.map((node) => describeNodeLabel(node.title, node.id)).join(', ')
  if (blockers.length === 1) {
    return `This change is blocked because it would affect the frozen block ${labels}. Unfreeze it first.`
  }
  return `This change is blocked because it would affect frozen blocks ${labels}. Unfreeze them first.`
}

export function frozenFileBlockMessage(node: NodeRecord): string {
  return `This block is frozen. Unfreeze ${describeNodeLabel(node.title, node.id)} before replacing the file.`
}

export function cloneSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  return {
    ...snapshot,
    project: { ...snapshot.project },
    graph: {
      meta: { ...snapshot.graph.meta },
      nodes: snapshot.graph.nodes.map((node) => ({
        ...node,
        template: node.template ? { ...node.template } : node.template,
        ui: cloneUiState(node.ui),
        interface: node.interface
          ? {
              ...node.interface,
              inputs: node.interface.inputs.map((port) => ({ ...port })),
              outputs: node.interface.outputs.map((port) => ({ ...port })),
              issues: node.interface.issues.map((issue) => ({ ...issue })),
            }
          : node.interface,
      })),
      edges: snapshot.graph.edges.map((edge) => ({ ...edge })),
      layout: snapshot.graph.layout.map((entry) => ({ ...entry })),
    },
    validation_issues: snapshot.validation_issues.map((issue) => ({ ...issue })),
    notices: snapshot.notices.map((notice) => ({ ...notice })),
    artifacts: snapshot.artifacts.map((artifact) => ({ ...artifact, warnings: artifact.warnings.map((warning) => ({ ...warning })) })),
    runs: snapshot.runs.map((run) => ({ ...run, target_json: run.target_json, source_snapshot_json: run.source_snapshot_json })),
    checkpoints: snapshot.checkpoints.map((checkpoint) => ({ ...checkpoint })),
    templates: snapshot.templates.map((template) => ({ ...template })),
  }
}

export function mergeGraphIntoSnapshot(snapshot: SnapshotLike, graph: { meta: ProjectSnapshot['graph']['meta']; nodes: ProjectSnapshot['graph']['nodes']; edges: ProjectSnapshot['graph']['edges']; layout: ProjectSnapshot['graph']['layout'] }): ProjectSnapshot {
  const merged = cloneSnapshot(snapshot as ProjectSnapshot)
  merged.graph = {
    meta: { ...graph.meta },
    nodes: graph.nodes.map((node) => ({
      ...node,
      template: node.template ? { ...node.template } : node.template,
      ui: cloneUiState(node.ui),
      interface: node.interface
        ? {
            ...node.interface,
            inputs: node.interface.inputs.map((port) => ({ ...port })),
            outputs: node.interface.outputs.map((port) => ({ ...port })),
            issues: node.interface.issues.map((issue) => ({ ...issue })),
          }
        : node.interface,
    })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    layout: graph.layout.map((entry) => ({ ...entry })),
  }
  return merged
}

export function applyGraphPatchResponse(
  snapshot: ProjectSnapshot,
  response: GraphPatchResponse,
  operations: GraphPatchOperation[] = [],
): ProjectSnapshot {
  if (snapshot.graph.meta.graph_version > response.graph.meta.graph_version) {
    return snapshot
  }
  const next = { ...mergeGraphIntoSnapshot(snapshot, response.graph), server_time: response.server_time }
  const deletedNodeIds = new Set(operations.filter((operation) => operation.type === 'delete_node').map((operation) => operation.node_id))
  next.notices = next.notices.filter((notice) => !notice.node_id || !deletedNodeIds.has(notice.node_id))
  next.validation_issues = next.validation_issues.filter((issue) => !issue.node_id || !deletedNodeIds.has(issue.node_id))
  next.artifacts = artifactsAfterGraphOperations(next.artifacts, operations)
  return next
}

export function clampContextMenuPosition(position: { x: number; y: number }, estimatedSize: { width: number; height: number } = { width: 260, height: 320 }) {
  const margin = 12
  return {
    x: Math.max(margin, Math.min(position.x, window.innerWidth - estimatedSize.width - margin)),
    y: Math.max(margin, Math.min(position.y, window.innerHeight - estimatedSize.height - margin)),
  }
}

export { pipelineTemplateNodeTitle } from './helpers'

export function pipelineTemplateNodeRecords(
  snapshot: ProjectSnapshot,
  templateRef: string,
  nodeIdSuffix?: string | null,
): Array<{ nodeId: string; title: string }> {
  const template = snapshot.templates.find((entry) => entry.ref === templateRef && entry.kind === 'pipeline')
  return (template?.definition?.nodes ?? []).map((node) => {
    const nodeId = suffixedNodeId(nodeIdSuffix, node.id)
    return {
      nodeId,
      title: pipelineTemplateNodeTitle(snapshot, node),
    }
  })
}

export function expandMutationPlan(plan: GraphMutationPlan): GraphPatchOperation[] {
  return [...plan.operations, ...(plan.followUpOperations ?? [])]
}

function cloneNodeUi(node: NodeRecord): NonNullable<GraphPatchOperation & { type: 'add_notebook_node' }>['ui'] {
  return {
    frozen: Boolean(node.ui?.frozen),
  }
}

export function notebookAddOperationForNode(
  node: NodeRecord,
  layout: LayoutRecord,
  sourceText: string | null,
  nodeId: string,
  title: string,
): GraphPatchOperation {
  return {
    type: 'add_notebook_node',
    node_id: nodeId,
    title,
    template_ref: sourceText === null ? node.template?.ref : undefined,
    source_text: sourceText ?? undefined,
    ui: cloneNodeUi(node),
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
  }
}

export function constantAddOperationForNode(
  node: NodeRecord,
  layout: LayoutRecord,
  nodeId: string,
  title = 'Constant',
  value?: unknown,
): GraphPatchOperation {
  return {
    type: 'add_constant_node',
    node_id: nodeId,
    title,
    data_type: node.ui?.data_type ?? 'object',
    ...(value === undefined ? {} : { value }),
    ui: {
      artifact_name: node.ui?.artifact_name ?? 'value',
      data_type: node.ui?.data_type ?? 'object',
      frozen: Boolean(node.ui?.frozen),
    },
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
  }
}

export function organizerAddOperationForNode(node: NodeRecord, layout: LayoutRecord, nodeId: string, title = node.title): GraphPatchOperation {
  return {
    type: 'add_organizer_node',
    node_id: nodeId,
    title,
    ui: {
      frozen: Boolean(node.ui?.frozen),
      organizer_ports: (node.ui?.organizer_ports ?? []).map((port) => ({ ...port })),
    },
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
  }
}

export function areaAddOperationForNode(node: NodeRecord, layout: LayoutRecord, nodeId: string, title = node.title): GraphPatchOperation {
  return {
    type: 'add_area_node',
    node_id: nodeId,
    title,
    ui: {
      frozen: Boolean(node.ui?.frozen),
      title_position: node.ui?.title_position ?? 'top-left',
      area_color: node.ui?.area_color ?? 'blue',
      area_filled: node.ui?.area_filled ?? true,
    },
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
  }
}

export function dashboardAddOperationForNode(
  node: NodeRecord,
  layout: LayoutRecord,
  nodeId: string,
  title = node.title,
): GraphPatchOperation {
  return {
    type: 'add_dashboard_node',
    node_id: nodeId,
    title,
    ui: {
      source_count: node.ui?.source_count ?? 0,
      panel_count: node.ui?.panel_count ?? 0,
    },
    x: layout.x,
    y: layout.y,
    w: layout.w,
    h: layout.h,
  }
}

export function applyOptimisticDashboardSources(
  dashboard: DashboardRecord,
  payload: { title?: string; sourceNodeIds: string[] },
): DashboardRecord {
  const sourceNodeIds = Array.from(new Set(payload.sourceNodeIds))
  const sourceNodeIdSet = new Set(sourceNodeIds)
  return {
    ...dashboard,
    version: dashboard.version + 1,
    title: payload.title ?? dashboard.title,
    updated_at: new Date().toISOString(),
    sources: sourceNodeIds.map((nodeId) => ({ node_id: nodeId })),
    panels: dashboard.panels
      .filter((panel) => sourceNodeIdSet.has(panel.node_id))
      .map((panel, index) => ({
        ...panel,
        position: index,
      })),
  }
}

const addedNodeDefaults = {
  add_constant_node: { kind: 'constant', title: 'Constant', w: 360, h: 120 },
  add_organizer_node: { kind: 'organizer', title: 'Organizer', w: 160, h: 140 },
  add_area_node: { kind: 'area', title: 'Area', w: 480, h: 280 },
  add_note_node: { kind: 'note', title: 'Note', w: NOTE_SIZE, h: NOTE_SIZE },
  add_dashboard_node: { kind: 'dashboard', title: null, w: 240, h: 120 },
  add_notebook_node: { kind: 'notebook', title: null, w: 360, h: 220 },
} as const

export function applyOptimisticGraphOperations(snapshot: ProjectSnapshot, operations: GraphPatchOperation[]): OptimisticGraphState | null {
  const next = cloneSnapshot(snapshot)
  let changed = false
  let clearSelection = false
  let clearArtifacts = false

  for (const operation of operations) {
    const type = operation.type
    if (type === 'add_pipeline_template') {
      continue
    }
    if (type === 'add_notebook_node' || type === 'add_constant_node' || type === 'add_organizer_node' || type === 'add_area_node' || type === 'add_note_node' || type === 'add_dashboard_node') {
      const nodeId = String(operation.node_id)
      if (!next.graph.nodes.some((node) => node.id === nodeId)) {
        const defaults = addedNodeDefaults[type]
        const kind = defaults.kind
        next.graph.nodes.push({
          id: nodeId,
          kind,
          title: operation.title ?? defaults.title ?? nodeId,
          path: kind === 'notebook' ? `${nodeId}.py` : null,
          template: null,
          template_status: null,
          ui: type === 'add_constant_node'
            ? {
              artifact_name: String((operation.ui as { artifact_name?: unknown } | undefined)?.artifact_name ?? 'value'),
              data_type: String(operation.data_type ?? (operation.ui as { data_type?: unknown } | undefined)?.data_type ?? 'object'),
              frozen: Boolean((operation.ui as { frozen?: unknown } | undefined)?.frozen),
            }
            : type === 'add_organizer_node'
              ? {
                frozen: Boolean((operation.ui as { frozen?: unknown } | undefined)?.frozen),
                organizer_ports: Array.isArray((operation.ui as { organizer_ports?: unknown } | undefined)?.organizer_ports)
                  ? ((operation.ui as { organizer_ports: Array<{ key?: unknown; name?: unknown; data_type?: unknown }> }).organizer_ports).map((port) => ({
                    key: String(port.key ?? ''),
                    name: String(port.name ?? ''),
                    data_type: String(port.data_type ?? ''),
                  }))
                  : [],
              }
              : type === 'add_area_node'
                ? {
                  frozen: Boolean((operation.ui as { frozen?: unknown } | undefined)?.frozen),
                  title_position: String((operation.ui as { title_position?: unknown } | undefined)?.title_position ?? 'top-left'),
                  area_color: String((operation.ui as { area_color?: unknown } | undefined)?.area_color ?? 'blue'),
                  area_filled: Boolean((operation.ui as { area_filled?: unknown } | undefined)?.area_filled ?? true),
                }
              : type === 'add_note_node'
                ? { text: operation.text ?? '', color: operation.color ?? 'yellow' }
              : type === 'add_dashboard_node'
                ? {
                  source_count: Number((operation.ui as { source_count?: unknown } | undefined)?.source_count ?? 0),
                  panel_count: Number((operation.ui as { panel_count?: unknown } | undefined)?.panel_count ?? 0),
                }
              : {
                  frozen: Boolean((operation.ui as { frozen?: unknown } | undefined)?.frozen),
                },
          interface: type === 'add_notebook_node' && Array.isArray(operation.inputs) ? {
            node_id: nodeId, source_hash: '', outputs: [], docs: null, issues: [],
            inputs: (operation.inputs as Array<{ name: string; data_type: string; description: string; default_to_none: boolean }>).map((input, index) => ({
              name: input.name, data_type: input.data_type, description: input.description,
              default: null, has_default: input.default_to_none, role: null,
              kind: input.data_type === 'file' ? 'file' : 'value', direction: 'input', declaration_index: index,
            })),
          } : null,
          execution_meta: null,
          orchestrator_state: null,
          state: 'pending',
        })
        next.graph.layout.push({
          node_id: nodeId,
          x: Number(operation.x ?? 80),
          y: Number(operation.y ?? 80),
          w: operation.w ?? defaults.w,
          h: operation.h ?? defaults.h,
        })
        changed = true
      }
      continue
    }
    if (type === 'update_node_layout') {
      const nodeId = String(operation.node_id)
      const layout = next.graph.layout.find((entry) => entry.node_id === nodeId)
      if (layout) {
        layout.x = Number(operation.x)
        layout.y = Number(operation.y)
        if (operation.w !== undefined) {
          layout.w = Number(operation.w)
        }
        if (operation.h !== undefined) {
          layout.h = Number(operation.h)
        }
        changed = true
      }
      continue
    }
    if (type === 'rename_node') {
      const nodeId = String(operation.node_id)
      const newNodeId = String(operation.new_node_id ?? '').trim()
      const title = String(operation.title ?? '').trim()
      const node = next.graph.nodes.find((entry) => entry.id === nodeId)
      if (node && newNodeId && title) {
        node.id = newNodeId
        node.title = title
        if (node.kind === 'notebook') {
          node.path = `${newNodeId}.py`
        }
        next.graph.layout.forEach((entry) => {
          if (entry.node_id === nodeId) {
            entry.node_id = newNodeId
          }
        })
        next.graph.edges.forEach((edge) => {
          if (edge.source_node === nodeId) {
            edge.source_node = newNodeId
          }
          if (edge.target_node === nodeId) {
            edge.target_node = newNodeId
          }
          edge.id = edgeIdForPorts(edge.source_node, edge.source_port, edge.target_node, edge.target_port)
        })
        next.artifacts.forEach((artifact) => {
          if (artifact.node_id === nodeId) {
            artifact.node_id = newNodeId
          }
        })
        next.validation_issues.forEach((issue) => {
          if (issue.node_id === nodeId) {
            issue.node_id = newNodeId
          }
        })
        next.notices.forEach((notice) => {
          if (notice.node_id === nodeId) {
            notice.node_id = newNodeId
          }
        })
        next.runs.forEach((run) => {
          renameNodeRefsInObject(run.target_json, nodeId, newNodeId)
          renameNodeRefsInObject(run.source_snapshot_json, nodeId, newNodeId)
          renameNodeRefsInObject(run.failure_json, nodeId, newNodeId)
        })
        changed = true
      }
      continue
    }
    if (type === 'delete_node') {
      const nodeId = String(operation.node_id)
      next.graph.nodes = next.graph.nodes.filter((node) => node.id !== nodeId)
      next.graph.layout = next.graph.layout.filter((entry) => entry.node_id !== nodeId)
      next.graph.edges = next.graph.edges.filter((edge) => edge.source_node !== nodeId && edge.target_node !== nodeId)
      next.artifacts = next.artifacts.filter((artifact) => artifact.node_id !== nodeId)
      next.validation_issues = next.validation_issues.filter((issue) => issue.node_id !== nodeId)
      next.notices = next.notices.filter((notice) => notice.node_id !== nodeId)
      clearSelection = true
      clearArtifacts = true
      changed = true
      continue
    }
    if (type === 'remove_edge') {
      const edgeId = String(operation.edge_id)
      next.graph.edges = next.graph.edges.filter((edge) => edge.id !== edgeId)
      changed = true
      continue
    }
    if (type === 'add_edge') {
      const sourceNode = String(operation.source_node)
      const sourcePort = String(operation.source_port)
      const targetNode = String(operation.target_node)
      const targetPort = String(operation.target_port)
      const id = edgeIdForPorts(sourceNode, sourcePort, targetNode, targetPort)
      if (!next.graph.edges.some((edge) => edge.id === id)) {
        next.graph.edges.push({ id, source_node: sourceNode, source_port: sourcePort, target_node: targetNode, target_port: targetPort })
        changed = true
      }
      continue
    }
    if (type === 'update_node_frozen') {
      const node = next.graph.nodes.find((entry) => entry.id === String(operation.node_id))
      if (node) {
        node.ui = { ...(node.ui ?? {}), frozen: Boolean(operation.frozen) }
        changed = true
      }
      continue
    }
    if (type === 'update_constant_node') {
      const node = next.graph.nodes.find((entry) => entry.id === String(operation.node_id))
      if (node) {
        node.ui = {
          ...(node.ui ?? {}),
          data_type: String(operation.data_type ?? 'object'),
        }
        changed = true
      }
      continue
    }
    if (type === 'update_organizer_ports') {
      const node = next.graph.nodes.find((entry) => entry.id === String(operation.node_id))
      if (node) {
        const previousPorts = node.ui?.organizer_ports ?? []
        const nextPorts = Array.isArray(operation.ports)
          ? operation.ports.map((port) => ({
            key: String((port as { key?: unknown }).key ?? ''),
            name: String((port as { name?: unknown }).name ?? ''),
            data_type: String((port as { data_type?: unknown }).data_type ?? ''),
          }))
          : []
        const removedKeys = removedOrganizerPortKeys(previousPorts, nextPorts)
        node.ui = {
          ...(node.ui ?? {}),
          organizer_ports: nextPorts,
        }
        if (removedKeys.length) {
          next.graph.edges = next.graph.edges.filter((edge) => {
            if (edge.source_node === node.id && removedKeys.includes(edge.source_port)) {
              return false
            }
            if (edge.target_node === node.id && removedKeys.includes(edge.target_port)) {
              return false
            }
            return true
          })
        }
        changed = true
      }
    }
    if (type === 'update_note_node') {
      const node = next.graph.nodes.find((entry) => entry.id === operation.node_id && entry.kind === 'note')
      if (node) {
        node.ui = { ...node.ui, text: operation.text, color: operation.color }
        changed = true
      }
    }
    if (type === 'update_area_style') {
      const node = next.graph.nodes.find((entry) => entry.id === String(operation.node_id))
      if (node) {
        node.ui = {
          ...(node.ui ?? {}),
          title_position: String(operation.title_position ?? 'top-left'),
          area_color: String(operation.color ?? 'blue'),
          area_filled: Boolean(operation.filled),
        }
        changed = true
      }
    }
  }

  if (!changed) {
    return null
  }

  next.graph.meta = {
    ...next.graph.meta,
    graph_version: next.graph.meta.graph_version + 1,
    updated_at: new Date().toISOString(),
  }

  return {
    snapshot: next,
    clearSelection,
    clearArtifacts,
  }
}

function cloneUiState(ui: NodeRecord['ui'] | undefined): NodeRecord['ui'] | undefined {
  if (!ui) {
    return ui
  }
  return {
    ...ui,
    organizer_ports: ui.organizer_ports ? ui.organizer_ports.map((port) => ({ ...port })) : ui.organizer_ports,
    title_position: ui.title_position,
    area_color: ui.area_color,
    area_filled: ui.area_filled,
  }
}

function renameNodeRefsInObject(payload: unknown, oldNodeId: string, newNodeId: string): void {
  if (!payload || typeof payload !== 'object') {
    return
  }
  if (Array.isArray(payload)) {
    payload.forEach((item) => renameNodeRefsInObject(item, oldNodeId, newNodeId))
    return
  }
  const record = payload as Record<string, unknown>
  for (const [key, value] of Object.entries(record)) {
    if (key === 'node_id' && value === oldNodeId) {
      record[key] = newNodeId
      continue
    }
    if ((key === 'source_node' || key === 'target_node' || key === 'current_node') && value === oldNodeId) {
      record[key] = newNodeId
      continue
    }
    if ((key === 'node_ids' || key === 'plan') && Array.isArray(value)) {
      record[key] = value.map((item) => item === oldNodeId ? newNodeId : item)
      continue
    }
    if ((key === 'logical_artifact_id' || key === 'artifact' || key === 'source') && typeof value === 'string' && value.startsWith(`${oldNodeId}/`)) {
      record[key] = `${newNodeId}${value.slice(oldNodeId.length)}`
      continue
    }
    if (key === 'id' && value === oldNodeId && 'kind' in record && 'title' in record) {
      record[key] = newNodeId
      continue
    }
    renameNodeRefsInObject(value, oldNodeId, newNodeId)
  }
  if (
    typeof record.source_node === 'string'
    && typeof record.source_port === 'string'
    && typeof record.target_node === 'string'
    && typeof record.target_port === 'string'
  ) {
    record.id = edgeIdForPorts(record.source_node, record.source_port, record.target_node, record.target_port)
  }
}

export const SNAPSHOT_REFRESH_EVENTS = [
  'artifact.state_changed',
  'asset.state_changed',
  'asset.version_created',
  'asset.annotation_updated',
  'checkpoint.created',
  'checkpoint.restored',
  'dashboard.deleted',
  'dashboard.updated',
  'graph.updated',
  'notebook.reparsed',
  'notice.created',
  'notice.dismissed',
  'project.opened',
  'run.failed',
  'run.finished',
  'run.progress',
  'run.queued',
  'run.started',
  'session.created',
  'session.ready',
  'session.stopped',
  'validation.updated',
]

export const SNAPSHOT_REFRESH_THROTTLE_MS = 1000

export function validationIssuesForNode(snapshot: ProjectSnapshot, nodeId: string) {
  return snapshot.validation_issues.filter((issue) => issue.node_id === nodeId)
}

export function formatIssueDetails(details: Record<string, unknown>): string | null {
  const removedEdges = details.removed_edges
  if (Array.isArray(removedEdges) && removedEdges.length > 0) {
    return removedEdges
      .map((edge) => {
        if (!edge || typeof edge !== 'object') {
          return JSON.stringify(edge)
        }
        const record = edge as Record<string, unknown>
        return [
          `Removed edge ${record.id ?? '?'}`,
          `from ${record.source_node ?? '?'}/${record.source_port ?? '?'}`,
          `to ${record.target_node ?? '?'}/${record.target_port ?? '?'}`,
        ].join('\n')
      })
      .join('\n\n')
  }
  const parts: string[] = []
  if (typeof details.cell_number === 'number') {
    parts.push(`Cell: ${details.cell_number}`)
  }
  if (typeof details.line === 'number') {
    parts.push(`Line: ${details.line}`)
  }
  if (typeof details.line_in_cell === 'number') {
    parts.push(`Line in cell: ${details.line_in_cell}`)
  }
  if (typeof details.column === 'number') {
    parts.push(`Column: ${details.column}`)
  }
  if (typeof details.source_line === 'string' && details.source_line.trim()) {
    parts.push(`Code: ${details.source_line}`)
  } else if (typeof details.source === 'string' && details.source.trim()) {
    parts.push(`Code: ${details.source}`)
  }
  if (parts.length > 0) {
    return parts.join('\n')
  }
  const entries = Object.entries(details)
  if (!entries.length) {
    return null
  }
  return JSON.stringify(details, null, 2)
}

function runTargetsNode(run: ProjectSnapshot['runs'][number], nodeId: string) {
  if (run.failure_json && typeof run.failure_json.node_id === 'string') {
    return run.failure_json.node_id === nodeId
  }
  const target = run.target_json
  if (typeof target.node_id === 'string') {
    return target.node_id === nodeId
  }
  if (Array.isArray(target.plan)) {
    return target.plan.includes(nodeId)
  }
  if (Array.isArray(target.node_ids)) {
    return target.node_ids.includes(nodeId)
  }
  return false
}

export function latestNodeRunFailure(snapshot: ProjectSnapshot, nodeId: string) {
  const run = snapshot.runs.find((entry) => runTargetsNode(entry, nodeId))
  if (!run || run.status !== 'failed' || !run.failure_json) {
    return null
  }
  return run
}

const notebookBaseHeight = STANDARD_NODE_HEADER_HEIGHT + GRID_SIZE * 4 + 1

export function creationBlockSize(kind: NodeRecord['kind'] | 'empty', notebook?: TemplateRecord, laneCount = 0) {
  switch (kind) {
    case 'note': return { width: NOTE_SIZE, height: NOTE_SIZE }
    case 'area': return { width: 480, height: 280 }
    case 'constant': return { width: CONSTANT_NODE_WIDTH, height: CONSTANT_NODE_HEIGHT }
    case 'organizer': return { width: 160, height: PORT_ROW_HEIGHT * Math.max(1, laneCount) }
    case 'dashboard': return { width: 240, height: 140 }
    case 'empty': return { width: 360, height: notebookBaseHeight }
    default: return {
      width: 360,
      height: notebookBaseHeight + PORT_ROW_HEIGHT * Math.max(notebook?.input_count ?? 0, notebook?.output_count ?? 0),
    }
  }
}

export function palettePreview(entry: PaletteEntry, templates: TemplateRecord[]): Pick<PaletteEntry, 'previewBlocks' | 'previewSize'> {
  const template = templates.find((item) => item.ref === entry.templateRef)
  const layout = template?.definition?.layout ?? []
  const nodes = template?.definition?.nodes ?? []
  let previewBlocks: PalettePreviewBlock[] = []
  if (entry.kind === 'pipeline' && layout.length) {
    const minX = Math.min(...layout.map((item) => item.x))
    const minY = Math.min(...layout.map((item) => item.y))
    const nodesById = new Map(nodes.map((node) => [node.id, node]))
    previewBlocks = layout.flatMap((item) => {
      const node = nodesById.get(item.node_id)
      if (!node) return []
      const notebook = templates.find((record) => record.ref === node.template_ref)
      const defaults = creationBlockSize(node.kind, notebook, node.ui?.organizer_ports?.length)
      const resizable = node.kind === 'area' || node.kind === 'note'
      return [{
        key: node.id,
        title: pipelineTemplateNodeTitle({ templates }, node),
        kind: node.kind,
        x: snapToGrid(item.x - minX),
        y: snapToGrid(item.y - minY),
        width: (resizable ? item.w : undefined) ?? defaults.width,
        height: (resizable ? item.h : undefined) ?? defaults.height,
      }]
    })
  }
  if (!previewBlocks.length) {
    const kind = entry.kind === 'empty' || entry.kind === 'template' || entry.kind === 'pipeline' ? 'notebook' : entry.kind
    previewBlocks = [{
      key: entry.key, title: entry.title, kind, x: 0, y: 0,
      ...creationBlockSize(entry.kind === 'empty' ? 'empty' : kind, template),
    }]
  }
  return {
    previewBlocks,
    previewSize: {
      width: Math.max(...previewBlocks.map((block) => block.x + block.width)),
      height: Math.max(...previewBlocks.map((block) => block.y + block.height)),
    },
  }
}

export function creationTopLeft(center: { x: number; y: number }, size: { width: number; height: number }) {
  return { x: snapToGrid(center.x - size.width / 2), y: snapToGrid(center.y - size.height / 2) }
}

export function snapToGrid(value: number): number {
  return Math.round(value / GRID_SIZE) * GRID_SIZE
}
