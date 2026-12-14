import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Connection, EdgeChange, Node } from 'reactflow'

import { appBasePath, appUrl, cancelNodeRun, clearConstantValue, createCheckpoint, currentProject, dashboardUrl, dismissNotice, downloadNotebookSource, getConstantValue, getDashboard, getSnapshot, listNodeAssets, listSessions, notebookAssetsUrl, notebookDownloadUrl, patchDashboard, patchGraph, redoGraphTombstone, restoreCheckpoint, restoreGraphTombstone, runAll, runNode, runSelection, setArtifactState, setConstantValue, setNodeOutputsState, stopSession, uploadConstantFile } from './lib/api'
import { parseStrictJson } from './lib/strictJson'
import { CONSTANT_NODE_HEIGHT, CONSTANT_NODE_PORT_CENTER_OFFSET, CONSTANT_NODE_WIDTH, GRID_SIZE, ORGANIZER_NODE_PORT_CENTER_OFFSET, PORT_ROW_HEIGHT, STANDARD_NODE_PORT_CENTER_OFFSET, artifactFor, artifactsForDisplay, dependencyNodeIds, formatTimestamp, globalArtifactCounts, inputState, inputsForNode, outputsForNode, templateByRef } from './lib/helpers'
import { areaSettings, type AreaColorKey, type AreaTitlePosition } from './lib/area'
import { NOTE_SIZE, noteAddOperationForNode, noteContent, type NoteContent } from './lib/note'
import { EditNoteDialog } from './components/EditNoteDialog'
import { useDocumentMetadata } from './lib/documentMetadata'
import { FAVORITES_DASHBOARD_ID } from './lib/api'
import type { ArtifactRecord, DashboardRecord, GraphPatchOperation, LayoutRecord, NodeRecord, ProjectSnapshot, SessionRecord, TemplateRecord } from './lib/types'
import type { AppNotice, ClipboardGraph, ClipboardNodeRecord, ConstantValueType, DataFrameUploadFormat, GraphHistoryEntry, GraphMutationPlan, NodeActionItem, OptimisticGraphState, PaletteEntry, PalettePreviewBlock, PortActionMenuState } from './appTypes'
import { applyGraphPatchResponse, applyOptimisticDashboardSources, applyOptimisticGraphOperations, areaAddOperationForNode, artifactTargetForPort, blockCreateMode, clampContextMenuPosition, cloneSnapshot, constantAddOperationForNode, copiedTitle, createClientNotice, dashboardAddOperationForNode, edgeIdForPorts, edgeIdsForPort, editorSessionDetails, expandMutationPlan, formatMarkdownCode, formatRunBlockedMessage, formatRunFailureMessage, freezeBlockMessage, frozenBlockBlockersForDelete, frozenBlockBlockersForRemovedEdges, frozenBlockBlockersForStaleRoots, isEditableTarget, isEditorOpenConflict, isFreezeConflict, isManagedRunFailure, normalizeNodeId, notebookAddOperationForNode, organizerAddOperationForNode, pipelineTemplateNodeRecords, pipelineTemplateNodeTitle, pipelineTopLeftForCenter, SNAPSHOT_REFRESH_EVENTS, SNAPSHOT_REFRESH_THROTTLE_MS, snapToGrid, topologicallyOrderNodeIds, uniqueCopiedNodeId, upstreamNodeIds } from './lib/appHelpers'
import { ArtifactCard } from './components/ArtifactCard'
import { ArtifactCounts } from './components/ArtifactCounts'
import { BlockPalette } from './components/BlockPalette'
import { ActionButtons } from './components/ActionButtons'
import { ConfirmDialog, CreateNotebookDialog, CreateOrganizerPortDialog, CreatePipelineDialog, EditAreaDialog, EditConstantDialog, EditOrganizerDialog, Modal } from './components/Dialogs'
import { GraphCanvas } from './components/GraphCanvas'
import { ExecutionQueue } from './components/ExecutionQueue'
import { NotebookInputDialog } from './components/NotebookInputDialog'
import { draftEdgeId, draftInputFromConnection, notebookDraftOperations, snapshotWithNotebookDrafts, type NotebookDraft, type NotebookDraftInput, type NotebookDraftInputEdit } from './lib/notebookDrafts'
import { approveConnections, connectionTypesForOperations } from './lib/connectionConfirmation'
import { Info, Play, Plus, Redo, Undo, X } from './components/Icons'
import { NodeInspector } from './components/NodeInspector'
import { NoticeOverlay } from './components/NoticeOverlay'
import { SessionLoadingScreen } from './components/SessionLoadingScreen'
import { SimpleMarkdown } from './components/SimpleMarkdown'
import { NotebookAssetPanels } from './assets/NotebookAssetPanels'
import { copyText } from './assets/shared/exports'
import { inputSourcePath, removedOrganizerPortKeys } from './lib/helpers'

const NotebookAssetsPage = lazy(async () => {
  const module = await import('./assets/NotebookAssetsPage')
  return { default: module.NotebookAssetsPage }
})

const DashboardPage = lazy(async () => {
  const module = await import('./dashboard/DashboardPage')
  return { default: module.DashboardPage }
})

function PageLoadFallback({ title, message }: { title: string; message: string }) {
  return (
    <div className="assets-page-shell">
      <div className="canvas-underlay" />
      <div className="assets-page">
        <div className="panel assets-empty-state">
          <h2>{title}</h2>
          <p>{message}</p>
        </div>
      </div>
    </div>
  )
}

type ThemeMode = 'system' | 'light' | 'dark'

type PendingBlockCreation = {
  entry: PaletteEntry
  x: number
  y: number
  presetConstantType?: ConstantValueType
  connectToInput?: { nodeId: string; portName: string } | null
}

type ConstantNodeEditState = {
  nodeId: string
  dataType: ConstantValueType
  initialJsonValue: string
  initialJsonTooLarge: boolean
  frozen: boolean
}

type NodeActionMenuState = {
  nodeIds: string[]
  x: number
  y: number
  grouped?: boolean
  selectionCount?: number
}

type PendingPipelineCreation = {
  entry: PaletteEntry
  x: number
  y: number
  template: TemplateRecord
  suggestedSuffix: string
  requireSuffix: boolean
}

type PendingOrganizerConnection = {
  organizerNodeId: string
  insertIndex: number
  dataType: string
  portKey: string
  suggestedName: string
  sourceNode: string
  sourcePort: string
  targetNode: string
  targetPort: string
}

type PendingAreaCreation = {
  x: number
  y: number
}

type ServerEventMessage = {
  eventType: string
  graphVersion: number | null
  payload: Record<string, unknown> | null
}

type QueuedGraphMutation = {
  operations: GraphPatchOperation[]
  history?: GraphHistoryEntry | null
  onSuccess?: () => void
  resolve: (success: boolean) => void
}

function parseServerEventMessage(event?: MessageEvent): ServerEventMessage | null {
  if (!event || typeof event.data !== 'string') {
    return null
  }
  try {
    const parsed = JSON.parse(event.data) as {
      event_type?: unknown
      graph_version?: unknown
      payload?: unknown
    }
    return {
      eventType: typeof parsed.event_type === 'string' ? parsed.event_type : event.type,
      graphVersion: typeof parsed.graph_version === 'number' ? parsed.graph_version : null,
      payload: parsed.payload && typeof parsed.payload === 'object' ? parsed.payload as Record<string, unknown> : null,
    }
  } catch {
    return null
  }
}

function shouldRefreshSnapshotForDashboardEvent(
  eventGraphVersion: number | null,
  currentGraphVersion: number | null,
): boolean {
  if (eventGraphVersion === null || currentGraphVersion === null) {
    return true
  }
  return eventGraphVersion > currentGraphVersion
}

type OrganizerNodeEditState = {
  nodeId: string
  title: string
  ports: Array<{ key: string; name: string; data_type: string }>
  frozen: boolean
}

type AreaNodeEditState = {
  nodeId: string
  title: string
  titlePosition: AreaTitlePosition
  color: AreaColorKey
  filled: boolean
}

const NEW_NODE_WIDTH = 360
const NEW_NODE_HEIGHT = 220
const ORGANIZER_NODE_WIDTH = 160
const ORGANIZER_NODE_HEIGHT = 140
const AREA_NODE_WIDTH = 480
const AREA_NODE_HEIGHT = 280
const DASHBOARD_NODE_WIDTH = GRID_SIZE * 12
const DASHBOARD_NODE_HEIGHT = GRID_SIZE * 7
const PLACEMENT_PADDING = 40
const PLACEMENT_SEARCH_STEP = GRID_SIZE * 2
const MAX_PLACEMENT_RINGS = 24
const ASSET_REFRESH_BATCH_MS = 250
const GRAPH_HISTORY_LIMIT = 100
const SUPPORTED_CONSTANT_DATA_TYPES = new Set<ConstantValueType>(['int', 'float', 'bool', 'str', 'list', 'dict', 'file', 'pandas.DataFrame'])

type PlacementRect = {
  left: number
  top: number
  right: number
  bottom: number
}

type ArtifactMutationState = 'ready' | 'stale'
type NotebookRunScope = 'node' | 'ancestors' | 'descendants'

type NoticeFocusRequest = {
  nodeId: string
  token: number
}

type DashboardSourceUpdatePayload = {
  title?: string
  sourceNodeIds: string[]
}

type OptimisticDashboardEntry = {
  dashboard: DashboardRecord
  mutationId: number
}

type ConfirmationState =
  | {
      kind: 'conditional-connection'
      message: string
      resolve: (confirmed: boolean) => void
    }
  | {
      kind: 'run-upstream'
      nodeId: string | null
      nodeIds?: string[]
      mode: 'run_stale' | 'run_all'
      scope: NotebookRunScope
      message: string
      useStaleDisabled: boolean
      useStaleDisabledReason?: string
    }
  | {
      kind: 'run-all'
    }
  | {
      kind: 'cancel-execution'
      nodeId: string
      runId: string
    }
  | {
      kind: 'node-outputs-state'
      nodeIds: string[]
      state: ArtifactMutationState
      onlyCurrentState: ArtifactMutationState | 'pending' | null
      title: string
      message: string
    }
  | {
      kind: 'artifact-state'
      nodeId: string
      artifactName: string
      state: ArtifactMutationState
      title: string
      message: string
    }
  | {
      kind: 'node-frozen'
      nodeIds: string[]
      ancestorNodeIds: string[]
      frozen: boolean
      title: string
      message: string
    }
  | {
      kind: 'delete-nodes'
      nodeIds: string[]
      edgeIds: string[]
      createCheckpoint: boolean
      title: string
      message: string
    }

function setSnapshotData(
  queryClient: ReturnType<typeof useQueryClient>,
  fallbackSnapshot: ProjectSnapshot,
  updater: (current: ProjectSnapshot) => ProjectSnapshot,
) {
  queryClient.setQueryData(['snapshot'], (current: ProjectSnapshot | undefined) => updater(current ?? fallbackSnapshot))
  queryClient.setQueryData(['project-current'], (current: ProjectSnapshot | undefined) => updater(current ?? fallbackSnapshot))
}

function App() {
  const queryClient = useQueryClient()
  const [clientNotices, setClientNotices] = useState<AppNotice[]>([])
  const [dismissedNoticeIds, setDismissedNoticeIds] = useState<Set<string>>(new Set())
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([])
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([])
  const [artifactNodeId, setArtifactNodeId] = useState<string | null>(null)
  const [artifactExplorerOpen, setArtifactExplorerOpen] = useState(false)
  const [rightPanelMode, setRightPanelMode] = useState<'inspector' | 'assets' | null>(null)
  const [artifactFilter, setArtifactFilter] = useState('')
  const [artifactExplorerColumns, setArtifactExplorerColumns] = useState<1 | 2 | 3>(1)
  const [paletteInfoEntry, setPaletteInfoEntry] = useState<PaletteEntry | null>(null)
  const [showProjectInfo, setShowProjectInfo] = useState(false)
  const [templatesCollapsed, setTemplatesCollapsed] = useState(true)
  const paletteToggleRef = useRef<HTMLButtonElement>(null)
  const paletteSearchRef = useRef<HTMLInputElement>(null)
  const [showHiddenTemplates, setShowHiddenTemplates] = useState(false)
  const [paletteSearch, setPaletteSearch] = useState('')
  const [draggedPaletteEntry, setDraggedPaletteEntry] = useState<PaletteEntry | null>(null)
  const [paletteViewport, setPaletteViewport] = useState<{ center: { x: number; y: number }; zoom: number } | null>(null)
  const [pendingBlockCreation, setPendingBlockCreation] = useState<PendingBlockCreation | null>(null)
  const [notebookDrafts, setNotebookDrafts] = useState<NotebookDraft[]>([])
  const [notebookDraftInputEdit, setNotebookDraftInputEdit] = useState<NotebookDraftInputEdit | null>(null)
  const creatingNotebookDraftIds = useRef(new Set<string>())
  const [pendingPipelineCreation, setPendingPipelineCreation] = useState<PendingPipelineCreation | null>(null)
  const [pendingOrganizerConnection, setPendingOrganizerConnection] = useState<PendingOrganizerConnection | null>(null)
  const [pendingAreaCreation, setPendingAreaCreation] = useState<PendingAreaCreation | null>(null)
  const [constantNodeEdit, setConstantNodeEdit] = useState<ConstantNodeEditState | null>(null)
  const [organizerNodeEdit, setOrganizerNodeEdit] = useState<OrganizerNodeEditState | null>(null)
  const [areaNodeEdit, setAreaNodeEdit] = useState<AreaNodeEditState | null>(null)
  const [noteEditor, setNoteEditor] = useState<{ node: NodeRecord } | { x: number; y: number } | null>(null)
  const [nodeActionMenu, setNodeActionMenu] = useState<NodeActionMenuState | null>(null)
  const [portActionMenu, setPortActionMenu] = useState<PortActionMenuState | null>(null)
  const [optimisticGraph, setOptimisticGraph] = useState<OptimisticGraphState | null>(null)
  const [optimisticDashboards, setOptimisticDashboards] = useState<Record<string, OptimisticDashboardEntry>>({})
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [explicitInspectorNodeId, setExplicitInspectorNodeId] = useState<string | null>(null)
  const [confirmationState, setConfirmationState] = useState<ConfirmationState | null>(null)
  const [clipboardGraph, setClipboardGraph] = useState<ClipboardGraph | null>(null)
  const [graphHistoryPast, setGraphHistoryPast] = useState<GraphHistoryEntry[]>([])
  const [graphHistoryFuture, setGraphHistoryFuture] = useState<GraphHistoryEntry[]>([])
  const [serverClock, setServerClock] = useState(() => ({
    serverNowMs: Date.now(),
    clientAnchorMs: Date.now(),
  }))
  const [pasteSequence, setPasteSequence] = useState(0)
  const [editorSessions, setEditorSessions] = useState<Record<string, SessionRecord>>({})
  const [hoveredNoticeNodeId, setHoveredNoticeNodeId] = useState<string | null>(null)
  const [noticeFocusRequest, setNoticeFocusRequest] = useState<NoticeFocusRequest | null>(null)
  const [notebookAssetCountsByNodeId, setNotebookAssetCountsByNodeId] = useState<Record<string, { pending: number; stale: number; ready: number }>>({})
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const stored = window.localStorage.getItem('bulletjournal-theme')
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored
    }
    return 'system'
  })
  const eventSourceRef = useRef<EventSource | null>(null)
  const hadEventConnectionRef = useRef(false)
  const nodeActionMenuRef = useRef<HTMLDivElement | null>(null)
  const portActionMenuRef = useRef<HTMLDivElement | null>(null)
  const snapshotRefreshTimeoutRef = useRef<number | null>(null)
  const snapshotRefreshInFlightRef = useRef<Promise<void> | null>(null)
  const snapshotRefreshQueuedRef = useRef(false)
  const latestGraphVersionRef = useRef<number | null>(null)
  const pendingClickSelectionRef = useRef<{ nodeIds: string[]; edgeIds: string[]; token: number } | null>(null)
  const pendingClickSelectionTokenRef = useRef(0)
  const dismissingAssetExplorerRef = useRef(false)
  const [sourcePortFocus, setSourcePortFocus] = useState<{ nodeId: string; portName: string; token: number } | null>(null)
  const dashboardUpdateQueueRef = useRef(new Map<string, Promise<boolean>>())
  const dashboardMutationIdRef = useRef(0)
  const graphMutationQueueRef = useRef<QueuedGraphMutation[]>([])
  const graphMutationInFlightRef = useRef<QueuedGraphMutation[]>([])
  const graphMutationProcessorRef = useRef<Promise<void> | null>(null)
  const graphMutationFlushScheduledRef = useRef(false)
  const deferredGraphEventRef = useRef(false)
  const deferredGraphEventVersionRef = useRef<number | null>(null)
  const lastSnapshotRefreshAtRef = useRef(0)
  const startupSearch = useMemo(() => new URLSearchParams(window.location.search), [])
  const [pathname, setPathname] = useState(() => window.location.pathname)
  const notebookAssetsNodeId = useMemo(() => resolveNotebookAssetsNodeId(pathname), [pathname])
  const savedDashboardId = useMemo(() => resolveDashboardPageId(pathname), [pathname])
  const loadingSession = startupSearch.get('session_id')
    ? {
        sessionId: startupSearch.get('session_id') as string,
        nodeId: startupSearch.get('node_id') ?? 'notebook',
      }
    : null
  const activeEditorNodeIds = useMemo(
    () => Array.from(new Set(Object.values(editorSessions).map((session) => session.node_id))),
    [editorSessions],
  )

  const projectQuery = useQuery({
    queryKey: ['project-current'],
    queryFn: currentProject,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const snapshot = projectQuery.data ?? null
  const projectId = snapshot?.project.project_id ?? null
  const viewerId = savedDashboardId ?? notebookAssetsNodeId
  useDocumentMetadata(
    viewerId ? null : projectId ?? 'BulletJournal',
    viewerId ? 'dashboard' : 'default',
  )

  const snapshotQuery = useQuery({
    queryKey: ['snapshot'],
    queryFn: () => getSnapshot(),
    enabled: Boolean(projectId),
  })

  const serverSnapshot = snapshotQuery.data ?? snapshot
  const liveSnapshot = optimisticGraph?.snapshot ?? serverSnapshot
  const canvasSnapshot = useMemo(() => liveSnapshot ? snapshotWithNotebookDrafts(liveSnapshot, notebookDrafts) : null, [liveSnapshot, notebookDrafts])

  useEffect(() => {
    setNotebookDrafts([])
    setNotebookDraftInputEdit(null)
  }, [projectId])

  function setOptimisticGraphState(
    next: OptimisticGraphState | null | ((current: OptimisticGraphState | null) => OptimisticGraphState | null),
  ) {
    setOptimisticGraph((current) => {
      const resolved = typeof next === 'function'
        ? (next as (current: OptimisticGraphState | null) => OptimisticGraphState | null)(current)
        : next
      return resolved
    })
  }

  function currentCommittedSnapshot(fallbackSnapshot: ProjectSnapshot | null = null): ProjectSnapshot | null {
    return (queryClient.getQueryData(['snapshot']) as ProjectSnapshot | undefined)
      ?? (queryClient.getQueryData(['project-current']) as ProjectSnapshot | undefined)
      ?? fallbackSnapshot
      ?? serverSnapshot
      ?? snapshot
      ?? null
  }

  function inMemoryGraphVersion(): number | null {
    // Query data is updated synchronously when a graph mutation response arrives.
    return currentCommittedSnapshot()?.graph.meta.graph_version ?? null
  }

  function processGraphUpdatedEvent(graphVersion: number | null) {
    if (graphMutationInFlightRef.current.length) {
      // The response may already contain this event's graph version.
      deferredGraphEventRef.current = true
      if (graphVersion !== null) {
        deferredGraphEventVersionRef.current = Math.max(deferredGraphEventVersionRef.current ?? graphVersion, graphVersion)
      }
      return
    }
    const currentVersion = inMemoryGraphVersion()
    if (graphVersion !== null && currentVersion !== null && graphVersion <= currentVersion) {
      return
    }
    void scheduleSnapshotRefresh()
  }

  function processDeferredGraphUpdatedEvent() {
    if (!deferredGraphEventRef.current) {
      return
    }
    const graphVersion = deferredGraphEventVersionRef.current
    deferredGraphEventRef.current = false
    deferredGraphEventVersionRef.current = null
    processGraphUpdatedEvent(graphVersion)
  }

  function allPendingGraphMutations(): QueuedGraphMutation[] {
    return [...graphMutationInFlightRef.current, ...graphMutationQueueRef.current]
  }

  function buildOptimisticGraphForMutations(
    baseSnapshot: ProjectSnapshot,
    mutations: QueuedGraphMutation[],
  ): OptimisticGraphState | null {
    let nextSnapshot = baseSnapshot
    let clearSelection = false
    let clearArtifacts = false
    let changed = false
    for (const mutation of mutations) {
      const optimistic = applyOptimisticGraphOperations(nextSnapshot, mutation.operations)
      if (!optimistic) {
        continue
      }
      nextSnapshot = optimistic.snapshot
      clearSelection = clearSelection || Boolean(optimistic.clearSelection)
      clearArtifacts = clearArtifacts || Boolean(optimistic.clearArtifacts)
      changed = true
    }
    if (!changed) {
      return null
    }
    return {
      snapshot: nextSnapshot,
      clearSelection,
      clearArtifacts,
    }
  }

  function syncGraphMutationOptimisticState(fallbackSnapshot: ProjectSnapshot | null = null) {
    const committedSnapshot = currentCommittedSnapshot(fallbackSnapshot)
    if (!committedSnapshot) {
      setOptimisticGraphState(null)
      return
    }
    setOptimisticGraphState(buildOptimisticGraphForMutations(committedSnapshot, allPendingGraphMutations()))
  }

  useEffect(() => {
    const handlePopState = () => setPathname(window.location.pathname)
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  function navigateToPath(path: string, options: { replace?: boolean } = {}) {
    if (options.replace) {
      window.history.replaceState({}, '', path)
    } else {
      window.history.pushState({}, '', path)
    }
    setPathname(window.location.pathname)
  }

  function canOpenInspectorForNode(nodeId: string | null): boolean {
    if (!nodeId || !liveSnapshot) {
      return false
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === nodeId)
    return node?.kind === 'notebook'
  }

  function applySelection(nodeIds: string[], edgeIds: string[], options: { openInspector?: boolean } = {}) {
    setSelectedNodeIds(nodeIds)
    setSelectedEdgeIds(edgeIds)
    const singleNodeId = nodeIds.length === 1 && edgeIds.length === 0 ? nodeIds[0] : null
    const canOpenInspector = !dismissingAssetExplorerRef.current && canOpenInspectorForNode(singleNodeId)
    setSelectedNodeId(singleNodeId)
    if (options.openInspector !== undefined) {
      setInspectorOpen(options.openInspector && canOpenInspector)
      if (options.openInspector && canOpenInspector && rightPanelMode !== 'assets') setRightPanelMode('inspector')
      return
    }
    setInspectorOpen(canOpenInspector)
    if (canOpenInspector && rightPanelMode !== 'assets') setRightPanelMode('inspector')
  }

  function selectSingleNode(nodeId: string | null, options: { openInspector?: boolean } = {}) {
    applySelection(nodeId ? [nodeId] : [], [], { openInspector: options.openInspector ?? Boolean(nodeId) })
  }

  function selectCreatedNodes(nodeIds: string[]) {
    if (!nodeIds.length) {
      return
    }
    applySelection(nodeIds, [], { openInspector: nodeIds.length === 1 })
  }

  function selectionMatches(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
      return false
    }
    const leftSet = new Set(left)
    return right.every((item) => leftSet.has(item))
  }

  function rememberPendingClickSelection(nodeIds: string[], edgeIds: string[]) {
    const token = pendingClickSelectionTokenRef.current + 1
    pendingClickSelectionTokenRef.current = token
    pendingClickSelectionRef.current = { nodeIds, edgeIds, token }
    window.requestAnimationFrame(() => {
      if (pendingClickSelectionRef.current?.token === token) {
        pendingClickSelectionRef.current = null
      }
    })
  }

  function toggleSelectionItem(items: string[], itemId: string): string[] {
    return items.includes(itemId) ? items.filter((item) => item !== itemId) : [...items, itemId]
  }

  function handleNodeSelection(nodeId: string, options: { additive?: boolean } = {}) {
    setExplicitInspectorNodeId(null)
    if (options.additive) {
      const nextNodeIds = toggleSelectionItem(selectedNodeIds, nodeId)
      rememberPendingClickSelection(nextNodeIds, selectedEdgeIds)
      applySelection(nextNodeIds, selectedEdgeIds, { openInspector: false })
      return
    }
    rememberPendingClickSelection([nodeId], [])
    selectSingleNode(nodeId)
  }

  function handleEdgeSelection(edgeId: string, options: { additive?: boolean } = {}) {
    setExplicitInspectorNodeId(null)
    if (options.additive) {
      const nextEdgeIds = toggleSelectionItem(selectedEdgeIds, edgeId)
      rememberPendingClickSelection(selectedNodeIds, nextEdgeIds)
      applySelection(selectedNodeIds, nextEdgeIds, { openInspector: false })
      return
    }
    rememberPendingClickSelection([], [edgeId])
    applySelection([], [edgeId], { openInspector: false })
  }

  function openSelectedNodeActionMenu(position: { x: number; y: number }, nodeIds = selectedNodeIds) {
    if (!nodeIds.length) {
      return
    }
    const clamped = clampContextMenuPosition(position)
    const usesCurrentSelection = nodeIds.length === selectedNodeIds.length
      && nodeIds.every((nodeId) => selectedNodeIds.includes(nodeId))
    const selectionCount = usesCurrentSelection ? selectedNodeIds.length + selectedEdgeIds.length : nodeIds.length
    setPortActionMenu(null)
    setNodeActionMenu({
      nodeIds,
      x: clamped.x,
      y: clamped.y,
      grouped: selectionCount > 1,
      selectionCount,
    })
  }

  useEffect(() => {
    return () => {
      if (snapshotRefreshTimeoutRef.current !== null) {
        window.clearTimeout(snapshotRefreshTimeoutRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (projectId) {
      return
    }
    if (snapshotRefreshTimeoutRef.current !== null) {
      window.clearTimeout(snapshotRefreshTimeoutRef.current)
      snapshotRefreshTimeoutRef.current = null
    }
    snapshotRefreshQueuedRef.current = false
    deferredGraphEventRef.current = false
    deferredGraphEventVersionRef.current = null
  }, [projectId])

  useEffect(() => {
    setGraphHistoryPast([])
    setGraphHistoryFuture([])
  }, [projectId])

  useEffect(() => {
    latestGraphVersionRef.current = liveSnapshot?.graph.meta.graph_version ?? null
  }, [liveSnapshot?.graph.meta.graph_version])

  useEffect(() => {
    if (!liveSnapshot?.server_time) {
      return
    }
    const parsedServerTime = Date.parse(liveSnapshot.server_time)
    if (Number.isNaN(parsedServerTime)) {
      return
    }
    const receivedAt = Date.now()
    setServerClock((current) => {
      const estimatedServerNow = current.serverNowMs + receivedAt - current.clientAnchorMs
      if (Math.abs(parsedServerTime - estimatedServerNow) <= 10_000) {
        return current
      }
      return {
        serverNowMs: parsedServerTime,
        clientAnchorMs: receivedAt,
      }
    })
  }, [liveSnapshot?.server_time])

  function upsertClientNotice(notice: AppNotice) {
    setClientNotices((current) => {
      const withoutMatch = current.filter((item) => item.issue_id !== notice.issue_id)
      return [...withoutMatch, notice]
    })
  }

  function dismissClientNotice(issueId: string) {
    setClientNotices((current) => current.filter((notice) => notice.issue_id !== issueId))
  }

  function reportClientError(
    issueId: string,
    code: string,
    message: string,
    options: { nodeId?: string | null; details?: Record<string, unknown> } = {},
  ) {
    upsertClientNotice(createClientNotice(issueId, 'error', code, message, options))
  }

  function reportClientWarning(
    issueId: string,
    code: string,
    message: string,
    options: { nodeId?: string | null; details?: Record<string, unknown> } = {},
  ) {
    upsertClientNotice(createClientNotice(issueId, 'warning', code, message, options))
  }

  const overlayNotices = useMemo<AppNotice[]>(() => {
    const persisted = (liveSnapshot?.notices ?? []).map<AppNotice>((notice) => ({
      ...notice,
      origin: 'snapshot',
    }))
    const nodeIds = new Set(liveSnapshot?.graph.nodes.map((node) => node.id) ?? [])
    return [...persisted, ...clientNotices]
      .filter((notice) => !dismissedNoticeIds.has(notice.issue_id) && (!notice.node_id || nodeIds.has(notice.node_id)))
      .sort((left, right) => {
      const leftRank = left.severity === 'error' ? 0 : 1
      const rightRank = right.severity === 'error' ? 0 : 1
      if (leftRank !== rightRank) {
        return leftRank - rightRank
      }
      const createdDelta = new Date(right.created_at).getTime() - new Date(left.created_at).getTime()
      if (createdDelta !== 0) {
        return createdDelta
      }
      return left.issue_id.localeCompare(right.issue_id)
    })
  }, [clientNotices, dismissedNoticeIds, liveSnapshot])

  const nodeNoticeSeverityById = useMemo<Record<string, 'error' | 'warning'>>(() => {
    const severityByNodeId: Record<string, 'error' | 'warning'> = {}
    for (const notice of overlayNotices) {
      if (!notice.node_id) {
        continue
      }
      const current = severityByNodeId[notice.node_id]
      if (current === 'error') {
        continue
      }
      severityByNodeId[notice.node_id] = notice.severity === 'error' ? 'error' : 'warning'
    }
    return severityByNodeId
  }, [overlayNotices])

  useEffect(() => {
    if (!serverSnapshot) {
      setOptimisticGraphState(null)
      return
    }
    if (graphMutationInFlightRef.current.length || graphMutationQueueRef.current.length) {
      syncGraphMutationOptimisticState(serverSnapshot)
      return
    }
    setOptimisticGraphState((current) => {
      if (!current) {
        return null
      }
      if (current.snapshot.graph.meta.graph_version > serverSnapshot.graph.meta.graph_version) {
        return current
      }
      if (current.clearSelection) {
        applySelection([], [], { openInspector: false })
      }
      if (current.clearArtifacts) {
        setArtifactNodeId(null)
      }
      return null
    })
  }, [serverSnapshot])

  useEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    function applyTheme() {
      const resolved = themeMode === 'system'
        ? (media.matches ? 'dark' : 'light')
        : themeMode
      root.dataset.theme = resolved
    }
    applyTheme()
    window.localStorage.setItem('bulletjournal-theme', themeMode)
    media.addEventListener('change', applyTheme)
    return () => media.removeEventListener('change', applyTheme)
  }, [themeMode])

  useEffect(() => {
    if (!loadingSession) {
      return
    }
    const session = editorSessions[loadingSession.sessionId]
    if (session?.ready && typeof session.url === 'string' && session.url) {
      window.location.replace(session.url)
    }
  }, [editorSessions, loadingSession])

  useEffect(() => {
    if (!projectId) {
      if (eventSourceRef.current) {
        eventSourceRef.current.close()
        eventSourceRef.current = null
      }
      hadEventConnectionRef.current = false
      dismissClientNotice('connection-sse-disconnected')
      dismissClientNotice('connection-sse-reset')
      return
    }
    if (eventSourceRef.current) {
      eventSourceRef.current.close()
    }
    const source = new EventSource(appUrl('/api/v1/events'))
    eventSourceRef.current = source
    let pendingAssetLists = new Set<string | null>()
    let pendingAssetPrepares = new Map<string, Set<string>>()
    let refreshAllAssetPrepares = false
    let assetRefreshTimer: number | undefined
    let assetRefreshInFlight = false
    let disposed = false

    function scheduleAssetRefresh() {
      if (disposed || assetRefreshTimer !== undefined || assetRefreshInFlight || !pendingAssetLists.size) {
        return
      }
      assetRefreshTimer = window.setTimeout(() => void flushAssetRefresh(), ASSET_REFRESH_BATCH_MS)
    }

    async function flushAssetRefresh() {
      assetRefreshTimer = undefined
      assetRefreshInFlight = true
      const assetLists = pendingAssetLists
      const assetPrepares = pendingAssetPrepares
      const allAssetPrepares = refreshAllAssetPrepares
      pendingAssetLists = new Set()
      pendingAssetPrepares = new Map()
      refreshAllAssetPrepares = false
      try {
        await queryClient.invalidateQueries({
          predicate: ({ queryKey: [kind, nodeId, assetName] }) => {
            if (kind === 'node-assets') {
              return assetLists.has(null) || (typeof nodeId === 'string' && assetLists.has(nodeId))
            }
            return kind === 'asset-prepare' && (allAssetPrepares || (
              typeof nodeId === 'string' && typeof assetName === 'string'
              && assetPrepares.get(nodeId)?.has(assetName) === true
            ))
          },
        })
      } finally {
        assetRefreshInFlight = false
        scheduleAssetRefresh()
      }
    }

    // Omit the asset name for list-only changes; null invalidates all prepared assets.
    function queueAssetRefresh(nodeId: string | null, assetName?: string | null) {
      pendingAssetLists.add(nodeId)
      if (assetName !== undefined && !refreshAllAssetPrepares) {
        if (!nodeId || !assetName) {
          refreshAllAssetPrepares = true
          pendingAssetPrepares.clear()
        } else {
          const names = pendingAssetPrepares.get(nodeId) ?? new Set<string>()
          names.add(assetName)
          pendingAssetPrepares.set(nodeId, names)
        }
      }
      scheduleAssetRefresh()
    }

    source.onopen = () => {
      if (hadEventConnectionRef.current) {
        dismissClientNotice('connection-sse-disconnected')
      }
      hadEventConnectionRef.current = true
    }
    const refreshSnapshot = (event?: MessageEvent) => {
      const parsedEvent = parseServerEventMessage(event)
      const eventType = parsedEvent?.eventType ?? event?.type ?? 'message'
      const eventGraphVersion = parsedEvent?.graphVersion ?? null
      const currentGraphVersion = latestGraphVersionRef.current
      const dashboardId = typeof parsedEvent?.payload?.dashboard_id === 'string' ? parsedEvent.payload.dashboard_id : null
      const dashboardVersion = typeof parsedEvent?.payload?.version === 'number' ? parsedEvent.payload.version : null
      const nodeId = typeof parsedEvent?.payload?.node_id === 'string' ? parsedEvent.payload.node_id : null
      const assetName = typeof parsedEvent?.payload?.asset_name === 'string' ? parsedEvent.payload.asset_name : null
      const sessionId = typeof parsedEvent?.payload?.session_id === 'string' ? parsedEvent.payload.session_id : null
      const sessionRunId = typeof parsedEvent?.payload?.run_id === 'string' ? parsedEvent.payload.run_id : ''
      const sessionUrl = typeof parsedEvent?.payload?.url === 'string' ? parsedEvent.payload.url : ''
      const sessionReady = typeof parsedEvent?.payload?.ready === 'boolean' ? parsedEvent.payload.ready : false

      if (eventType === 'session.created' || eventType === 'session.ready') {
        if (sessionId && nodeId) {
          upsertEditorSession({
            session_id: sessionId,
            node_id: nodeId,
            run_id: sessionRunId,
            url: sessionUrl,
            ready: sessionReady,
          })
        }
        return
      }

      if (eventType === 'session.stopped') {
        if (!sessionId) {
          return
        }
        removeEditorSession(sessionId)
        return
      }

      if (eventType === 'asset.annotation_updated') {
        if (nodeId) {
          queueAssetRefresh(nodeId)
        }
        return
      }

      if (eventType === 'asset.state_changed' || eventType === 'asset.version_created') {
        queueAssetRefresh(nodeId, assetName)
        void scheduleSnapshotRefresh()
        return
      }

      if (eventType === 'notebook.reparsed' || eventType === 'message') {
        void queryClient.invalidateQueries({ queryKey: ['dashboard', FAVORITES_DASHBOARD_ID], exact: true })
        queueAssetRefresh(null, null)
        void scheduleSnapshotRefresh()
        return
      }

      if (
        eventType === 'notice.created'
        || eventType === 'notice.dismissed'
        || eventType === 'run.queued'
        || eventType === 'run.started'
        || eventType === 'run.progress'
        || eventType === 'run.finished'
        || eventType === 'run.failed'
      ) {
        void scheduleSnapshotRefresh()
        return
      }

      if (eventType === 'dashboard.updated') {
        if (dashboardId) {
          const cachedDashboard = queryClient.getQueryData<DashboardRecord>(['dashboard', dashboardId])
          if (!cachedDashboard || dashboardVersion === null || dashboardVersion > cachedDashboard.version) {
            void queryClient.invalidateQueries({ queryKey: ['dashboard', dashboardId], exact: true })
          }
        } else {
          void queryClient.invalidateQueries({ queryKey: ['dashboard'] })
        }
        if (shouldRefreshSnapshotForDashboardEvent(eventGraphVersion, currentGraphVersion)) {
          void scheduleSnapshotRefresh()
        }
        return
      }

      if (eventType === 'graph.updated') {
        void queryClient.invalidateQueries({ queryKey: ['dashboard', FAVORITES_DASHBOARD_ID], exact: true })
        queueAssetRefresh(null)
        processGraphUpdatedEvent(eventGraphVersion)
        return
      }

      if (eventType === 'dashboard.deleted') {
        if (dashboardId) {
          void queryClient.invalidateQueries({ queryKey: ['dashboard', dashboardId], exact: true })
        } else {
          void queryClient.invalidateQueries({ queryKey: ['dashboard'] })
        }
        void scheduleSnapshotRefresh()
      }
    }
    source.onmessage = refreshSnapshot
    for (const eventType of SNAPSHOT_REFRESH_EVENTS) {
      source.addEventListener(eventType, refreshSnapshot)
    }
    source.addEventListener('stream.reset', () => {
      reportClientWarning(
        'connection-sse-reset',
        'event_stream_reset',
        'The live event stream fell behind and was resynced from the latest snapshot.',
      )
      void refreshSnapshotNow()
    })
    source.onerror = () => {
      reportClientError(
        'connection-sse-disconnected',
        'server_connection_lost',
        'The server connection was interrupted. Reconnecting now.',
      )
      void scheduleSnapshotRefresh()
    }
    return () => {
      disposed = true
      window.clearTimeout(assetRefreshTimer)
      for (const eventType of SNAPSHOT_REFRESH_EVENTS) {
        source.removeEventListener(eventType, refreshSnapshot)
      }
      source.close()
    }
  }, [projectId, queryClient])

  const selectedNode = useMemo(
    () => liveSnapshot?.graph.nodes.find((node) => node.id === selectedNodeId) ?? null,
    [liveSnapshot, selectedNodeId],
  )
  const inspectedNode = useMemo(
    () => explicitInspectorNodeId
      ? liveSnapshot?.graph.nodes.find((node) => node.id === explicitInspectorNodeId) ?? null
      : selectedNode,
    [explicitInspectorNodeId, liveSnapshot, selectedNode],
  )
  const selectedDashboardId = selectedNode?.kind === 'dashboard' ? selectedNode.id : null
  const selectedDashboardQuery = useQuery({
    queryKey: ['dashboard', selectedDashboardId],
    queryFn: () => getDashboard(selectedDashboardId as string),
    enabled: Boolean(selectedDashboardId) && !savedDashboardId && !notebookAssetsNodeId,
    retry: false,
    staleTime: 30_000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  })
  const selectedDashboard = useMemo(
    () => (selectedDashboardId
      ? optimisticDashboards[selectedDashboardId]?.dashboard ?? selectedDashboardQuery.data ?? null
      : null),
    [optimisticDashboards, selectedDashboardId, selectedDashboardQuery.data],
  )

  function dashboardRecordForId(dashboardId: string | null | undefined): DashboardRecord | null {
    if (!dashboardId) {
      return null
    }
    return optimisticDashboards[dashboardId]?.dashboard
      ?? (queryClient.getQueryData(['dashboard', dashboardId]) as DashboardRecord | undefined)
      ?? null
  }

  async function ensureDashboardRecord(dashboardId: string): Promise<DashboardRecord> {
    const dashboard = dashboardRecordForId(dashboardId)
    if (dashboard) {
      return dashboard
    }
    const fetched = await getDashboard(dashboardId)
    queryClient.setQueryData(['dashboard', dashboardId], fetched)
    return fetched
  }

  const dashboardPseudoLinks = useMemo(() => {
    const links = new Map<string, { sourceNodeId: string; dashboardNodeId: string }>()
    function addDashboardLinks(dashboardId?: string | null) {
      if (!dashboardId) {
        return
      }
      const dashboard = dashboardRecordForId(dashboardId)
      if (!dashboard) {
        return
      }
      for (const source of dashboard.sources) {
        links.set(`${source.node_id}__${dashboardId}`, {
          sourceNodeId: source.node_id,
          dashboardNodeId: dashboardId,
        })
      }
    }
    addDashboardLinks(selectedDashboardId)
    for (const edgeId of selectedEdgeIds) {
      const edge = dashboardPseudoEdgeNodes(edgeId)
      if (!edge) {
        continue
      }
      addDashboardLinks(edge.dashboardId)
    }
    return Array.from(links.values())
  }, [optimisticDashboards, queryClient, selectedDashboardId, selectedDashboardQuery.data, selectedEdgeIds])
  async function buildDashboardPanelsForSources(
    dashboard: { panels: Array<{ panel_id: string; node_id: string; asset_name: string; visible: boolean; panel_height: number | null; modifier_overrides: Record<string, unknown>; override_schema_hash: string | null }> },
    sourceNodeIds: string[],
  ) {
    const existingPanelsByLogicalId = new Map<string, (typeof dashboard.panels)[number]>(
      dashboard.panels.map((panel) => [`${panel.node_id}/${panel.asset_name}`, panel] as const),
    )
    const nextPanels: Array<{
      panel_id: string
      node_id: string
      asset_name: string
      visible: boolean
      position: number
      panel_height: number | null
      modifier_overrides: Record<string, unknown>
      override_schema_hash: string | null
    }> = []
    for (const sourceNodeId of sourceNodeIds) {
      const assets = await listNodeAssets(sourceNodeId)
      for (const asset of assets) {
        const logicalId = `${sourceNodeId}/${asset.asset_name}`
        const existingPanel = existingPanelsByLogicalId.get(logicalId)
        nextPanels.push({
          panel_id: logicalId,
          node_id: sourceNodeId,
          asset_name: asset.asset_name,
          visible: existingPanel?.visible ?? true,
          position: nextPanels.length,
          panel_height: existingPanel?.panel_height ?? null,
          modifier_overrides: existingPanel?.modifier_overrides ?? {},
          override_schema_hash: existingPanel?.override_schema_hash ?? asset.override_schema_hash,
        })
      }
    }
    return nextPanels
  }

  async function updateDashboardSources(
    dashboardId: string,
    payload: DashboardSourceUpdatePayload,
  ): Promise<boolean> {
    const currentDashboard = await ensureDashboardRecord(dashboardId)
    const mutationId = dashboardMutationIdRef.current + 1
    dashboardMutationIdRef.current = mutationId
    setOptimisticDashboards((current) => ({
      ...current,
      [dashboardId]: {
        dashboard: applyOptimisticDashboardSources(currentDashboard, payload),
        mutationId,
      },
    }))

    const previous = dashboardUpdateQueueRef.current.get(dashboardId) ?? Promise.resolve(true)
    let queuedUpdate: Promise<boolean>
    queuedUpdate = previous
      .catch(() => true)
      .then(async () => {
        const dashboard = await getDashboard(dashboardId)
        const nextPanels = await buildDashboardPanelsForSources(dashboard, payload.sourceNodeIds)
        const updatedDashboard = await patchDashboard(dashboardId, {
          dashboard_version: dashboard.version,
          title: payload.title ?? dashboard.title,
          sources: payload.sourceNodeIds.map((nodeId) => ({ node_id: nodeId })),
          panels: nextPanels,
        })
        queryClient.setQueryData(['dashboard', dashboardId], updatedDashboard)
        setOptimisticDashboards((current) => {
          const entry = current[dashboardId]
          if (!entry || entry.mutationId !== mutationId) {
            return current
          }
          const next = { ...current }
          delete next[dashboardId]
          return next
        })
        await refreshSnapshot()
        return true
      })
      .catch(async (err) => {
        setOptimisticDashboards((current) => {
          const entry = current[dashboardId]
          if (!entry || entry.mutationId !== mutationId) {
            return current
          }
          const next = { ...current }
          delete next[dashboardId]
          return next
        })
        await queryClient.invalidateQueries({ queryKey: ['dashboard', dashboardId], exact: true })
        await refreshSnapshot()
        const message = err instanceof Error ? err.message : 'Dashboard update failed.'
        reportClientError(`dashboard-update:${dashboardId}`, 'dashboard_update_failed', message, { nodeId: dashboardId })
        return false
      })
      .finally(() => {
        if (dashboardUpdateQueueRef.current.get(dashboardId) === queuedUpdate) {
          dashboardUpdateQueueRef.current.delete(dashboardId)
        }
      })
    dashboardUpdateQueueRef.current.set(dashboardId, queuedUpdate)
    return queuedUpdate
  }

  function dashboardPseudoEdgeNodes(edgeId: string): { dashboardId: string; notebookId: string } | null {
    if (!edgeId.startsWith('dashboard:')) {
      return null
    }
    const body = edgeId.slice('dashboard:'.length)
    const separatorIndex = body.lastIndexOf('__')
    if (separatorIndex === -1) {
      return null
    }
    const notebookId = body.slice(0, separatorIndex)
    const dashboardId = body.slice(separatorIndex + 2)
    if (!notebookId || !dashboardId) {
      return null
    }
    return { dashboardId, notebookId }
  }

  async function preloadNotebookAssetCount(nodeId: string) {
    try {
      const assets = await listNodeAssets(nodeId)
      setNotebookAssetCountsByNodeId((current) => ({
        ...current,
        [nodeId]: {
          pending: assets.filter((asset) => asset.state === 'pending').length,
          stale: assets.filter((asset) => asset.state === 'stale').length,
          ready: assets.filter((asset) => asset.state === 'ready').length,
        },
      }))
    } catch {
      setNotebookAssetCountsByNodeId((current) => ({ ...current, [nodeId]: { pending: 0, stale: 0, ready: 0 } }))
    }
  }

  async function handleToggleDashboardSource(nodeId: string) {
    if (!selectedDashboardId || !selectedDashboard) {
      return
    }
    const currentSourceNodeIds = selectedDashboard.sources.map((source) => source.node_id)
    const nextSourceNodeIds = currentSourceNodeIds.includes(nodeId)
      ? currentSourceNodeIds.filter((currentNodeId) => currentNodeId !== nodeId)
      : [...currentSourceNodeIds, nodeId]
    await updateDashboardSources(selectedDashboardId, {
      title: selectedDashboard.title,
      sourceNodeIds: nextSourceNodeIds,
    })
  }

  const nodeActionMenuNode = useMemo(
    () => {
      if (!liveSnapshot || !nodeActionMenu?.nodeIds.length) {
        return []
      }
      const nodeIdSet = new Set(nodeActionMenu.nodeIds)
      return liveSnapshot.graph.nodes.filter((node) => nodeIdSet.has(node.id))
    },
    [liveSnapshot, nodeActionMenu],
  )

  const primaryNodeActionMenuNode = nodeActionMenuNode[0] ?? null

  const portActionMenuNode = useMemo(
    () => liveSnapshot?.graph.nodes.find((node) => node.id === portActionMenu?.nodeId) ?? null,
    [liveSnapshot, portActionMenu],
  )

  const portActionArtifact = useMemo(
    () => (liveSnapshot && portActionMenu ? artifactTargetForPort(liveSnapshot, portActionMenu) : null),
    [liveSnapshot, portActionMenu],
  )

  const portActionSourcePath = useMemo(
    () => liveSnapshot && portActionMenu?.side === 'input'
      ? inputSourcePath(liveSnapshot, portActionMenu.nodeId, portActionMenu.portName)
      : null,
    [liveSnapshot, portActionMenu],
  )

  const portActionHead = useMemo(
    () => (liveSnapshot && portActionArtifact
      ? artifactFor(liveSnapshot, portActionArtifact.nodeId, portActionArtifact.artifactName)
      : null),
    [liveSnapshot, portActionArtifact],
  )

  const portActionEdgeIds = useMemo(
    () => (liveSnapshot && portActionMenu ? edgeIdsForPort(liveSnapshot, portActionMenu) : []),
    [liveSnapshot, portActionMenu],
  )

  const portActionMutationFrozenBlockers = useMemo(
    () => (liveSnapshot && portActionArtifact
      ? frozenBlockBlockersForStaleRoots(liveSnapshot, [portActionArtifact.nodeId])
      : []),
    [liveSnapshot, portActionArtifact],
  )

  const portDisconnectFrozenBlockers = useMemo(
    () => (liveSnapshot && portActionEdgeIds.length
      ? frozenBlockBlockersForRemovedEdges(liveSnapshot, portActionEdgeIds)
      : []),
    [liveSnapshot, portActionEdgeIds],
  )

  const portActionMutationBlockedReason = portActionMutationFrozenBlockers.length
    ? freezeBlockMessage(portActionMutationFrozenBlockers)
    : undefined

  const portDisconnectBlockedReason = portDisconnectFrozenBlockers.length
    ? freezeBlockMessage(portDisconnectFrozenBlockers)
    : undefined

  function nodeInputsAreReady(node: NodeRecord): boolean {
    if (!liveSnapshot || node.kind !== 'notebook') {
      return true
    }
    return (node.interface?.inputs ?? []).every((port) => inputState(liveSnapshot, node.id, port) === 'ready')
  }

  function nodeTitle(nodeId: string): string {
    return liveSnapshot?.graph.nodes.find((node) => node.id === nodeId)?.title ?? nodeId
  }

  function nodeLabel(nodeId: string): string {
    const title = nodeTitle(nodeId)
    return title === nodeId ? formatMarkdownCode(nodeId) : `${formatMarkdownCode(title)} (${formatMarkdownCode(nodeId)})`
  }

  function isOrganizerGhostHandle(handleId: string | null | undefined): boolean {
    return Boolean(handleId && (handleId.startsWith('ghost-in:') || handleId.startsWith('ghost-out:')))
  }

  function dashboardLinkConnectionNodes(connection: Connection): { dashboardId: string; notebookId: string } | null {
    if (!liveSnapshot || !connection.source || !connection.target || !connection.sourceHandle || !connection.targetHandle) {
      return null
    }
    if (!connection.sourceHandle.startsWith('dashboard-link:') || !connection.targetHandle.startsWith('dashboard-link:')) {
      return null
    }
    const sourceNode = liveSnapshot.graph.nodes.find((node) => node.id === connection.source)
    const targetNode = liveSnapshot.graph.nodes.find((node) => node.id === connection.target)
    if (!sourceNode || !targetNode || sourceNode.id === targetNode.id) {
      return null
    }
    if (sourceNode.kind === 'dashboard' && targetNode.kind === 'notebook') {
      return { dashboardId: sourceNode.id, notebookId: targetNode.id }
    }
    if (sourceNode.kind === 'notebook' && targetNode.kind === 'dashboard') {
      return { dashboardId: targetNode.id, notebookId: sourceNode.id }
    }
    return null
  }

  function organizerInsertIndexFromHandle(handleId: string): number {
    const index = Number(handleId.split(':')[1] ?? 0)
    return Number.isFinite(index) && index >= 0 ? index : 0
  }

  function nextAvailableNodeId(base: string): string {
    const normalizedBase = normalizeNodeId(base) || 'node'
    if (!existingNodeIdSet.has(normalizedBase)) {
      return normalizedBase
    }
    let index = 2
    while (existingNodeIdSet.has(`${normalizedBase}_${index}`)) {
      index += 1
    }
    return `${normalizedBase}_${index}`
  }

  function nextAvailableConstantNodeId(portName: string): string {
    const base = normalizeNodeId(`constant_${portName}`) || 'constant'
    if (!existingNodeIdSet.has(base)) {
      return base
    }
    let index = 1
    while (existingNodeIdSet.has(`${base}_${index}`)) {
      index += 1
    }
    return `${base}_${index}`
  }

  function supportedConstantDataType(value: string | null | undefined): ConstantValueType | null {
    if (!value || !SUPPORTED_CONSTANT_DATA_TYPES.has(value as ConstantValueType)) {
      return null
    }
    return value as ConstantValueType
  }

  function constantArtifactPreview(nodeId: string, artifactName = 'value') {
    return liveSnapshot?.artifacts.find((artifact) => artifact.node_id === nodeId && artifact.artifact_name === artifactName)?.preview ?? null
  }

  function constantInspectorText(nodeId: string, artifactName = 'value'): { text: string; truncated: boolean; editorText: string | null } {
    const preview = constantArtifactPreview(nodeId, artifactName) as { inspector_text?: unknown; inspector_truncated?: unknown; editor_text?: unknown } | null
    return {
      text: typeof preview?.inspector_text === 'string' ? preview.inspector_text : '',
      truncated: Boolean(preview?.inspector_truncated),
      editorText: typeof preview?.editor_text === 'string' ? preview.editor_text : null,
    }
  }

  function constantPlacementForInput(nodeId: string, portName: string): { x: number; y: number } | null {
    if (!liveSnapshot) {
      return null
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === nodeId)
    const layout = liveSnapshot.graph.layout.find((entry) => entry.node_id === nodeId)
    if (!node || !layout) {
      return null
    }
    const inputIndex = inputsForNode(node).findIndex((port) => port.name === portName)
    if (inputIndex === -1) {
      return null
    }
    const portCenterOffset = node.kind === 'organizer' ? ORGANIZER_NODE_PORT_CENTER_OFFSET : STANDARD_NODE_PORT_CENTER_OFFSET
    return {
      x: layout.x - CONSTANT_NODE_WIDTH - GRID_SIZE * 2,
      y: layout.y + portCenterOffset + inputIndex * PORT_ROW_HEIGHT - CONSTANT_NODE_PORT_CENTER_OFFSET,
    }
  }

  function nextOrganizerPortKey(existingKeys: Set<string>, suggestedName: string): string {
    const normalizedBase = normalizeNodeId(suggestedName) || 'port'
    if (!existingKeys.has(normalizedBase)) {
      return normalizedBase
    }
    let index = 2
    while (existingKeys.has(`${normalizedBase}_${index}`)) {
      index += 1
    }
    return `${normalizedBase}_${index}`
  }

  function isNodeQueuedForExecution(nodeId: string): boolean {
    if (!liveSnapshot) {
      return false
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === nodeId)
    return node?.orchestrator_state?.status === 'queued' || node?.orchestrator_state?.status === 'running'
  }

  function notebookDependencyClosure(nodeIds: string[], direction: 'upstream' | 'downstream'): string[] {
    if (!liveSnapshot || !nodeIds.length) {
      return []
    }
    const related = dependencyNodeIds(liveSnapshot, nodeIds, direction)
    return liveSnapshot.graph.nodes.filter((node) => node.kind === 'notebook' && related.has(node.id)).map((node) => node.id)
  }

  function plannedNotebookIdsForRun(nodeId: string, scope: NotebookRunScope, action: 'use_stale' | 'run_upstream' | null = null): string[] {
    if (scope === 'node') {
      return action === 'run_upstream' ? notebookDependencyClosure([nodeId], 'upstream') : [nodeId]
    }
    if (scope === 'ancestors') {
      return notebookDependencyClosure([nodeId], 'upstream')
    }
    const descendants = notebookDependencyClosure([nodeId], 'downstream')
    if (action !== 'run_upstream') {
      return descendants
    }
    return notebookDependencyClosure(descendants, 'upstream')
  }

  function plannedNotebookIdsForSelectionRun(nodeIds: string[], action: 'use_stale' | 'run_upstream' | null = null): string[] {
    const notebookNodeIds = (liveSnapshot?.graph.nodes ?? [])
      .filter((node) => node.kind === 'notebook' && nodeIds.includes(node.id))
      .map((node) => node.id)
    if (action !== 'run_upstream') {
      return notebookNodeIds
    }
    return notebookDependencyClosure(notebookNodeIds, 'upstream')
  }

  function runResponseHasPendingInputs(response: Record<string, unknown>): boolean {
    if (!Array.isArray(response.blocked_inputs)) {
      return false
    }
    return response.blocked_inputs.some((blockedInput) => {
      return Boolean(blockedInput && typeof blockedInput === 'object' && (blockedInput as { state?: unknown }).state === 'pending')
    })
  }

  function plannedNotebookIdsForRunAll(): string[] {
    if (!liveSnapshot) {
      return []
    }
    return liveSnapshot.graph.nodes
      .filter((node) => node.kind === 'notebook' && (
        node.state !== 'ready'
        || node.orchestrator_state?.status === 'queued'
        || node.orchestrator_state?.status === 'running'
      ))
      .map((node) => node.id)
  }

  async function openEditorSessionsForNodeIds(nodeIds: string[]): Promise<SessionRecord[]> {
    if (!nodeIds.length) {
      return []
    }
    const sessions = sessionsForNodeIds(nodeIds)
    if (sessions.length) {
      return sessions
    }
    const targetNodeIds = new Set(nodeIds)
    return activeEditorNodeIds
      .filter((nodeId) => targetNodeIds.has(nodeId))
      .map((nodeId) => ({ session_id: '', node_id: nodeId, run_id: '', url: '' }))
  }

  async function ensureNoOpenEditorsForRun(nodeIds: string[]): Promise<boolean> {
    const blockingSessions = await openEditorSessionsForNodeIds(nodeIds)
    if (!blockingSessions.length) {
      return true
    }
    const blockingNodeIds = Array.from(new Set(blockingSessions.map((session) => session.node_id)))
    const labels = blockingNodeIds.map((nodeId) => `\`${nodeTitle(nodeId)}\` (${nodeId})`).join(', ')
    if (blockingSessions.length === 1 && blockingSessions[0].session_id && blockingSessions[0].url) {
      const session = blockingSessions[0]
      reportClientWarning(
        `run-editor-open:${session.node_id}`,
        'editor_already_open',
        `Cannot start this orchestrated run while an editor is open for ${nodeLabel(session.node_id)}.`,
        {
          nodeId: session.node_id,
          details: { session_id: session.session_id, session_url: session.url, ready: session.ready },
        },
      )
      return false
    }
    reportClientWarning(
      `run-editor-open:${blockingNodeIds.join(',')}`,
      'editor_open_in_run_queue',
      `Cannot start this orchestrated run while editors are open for ${labels}. Close or kill those editors first.`,
      { nodeId: blockingNodeIds.length === 1 ? blockingNodeIds[0] : null, details: { node_ids: blockingNodeIds } },
    )
    return false
  }

  function reportEditorBlockedByExecution(nodeId: string) {
    const message = isNodeQueuedForExecution(nodeId)
      ? `Cannot open the editor for ${nodeLabel(nodeId)} while it is queued or running in the orchestrated execution queue.`
      : `Cannot open the editor for ${nodeLabel(nodeId)} right now.`
    reportClientWarning(`editor-blocked-by-run:${nodeId}`, 'editor_blocked_by_execution', message, { nodeId })
  }

  async function handleSetNodeOutputsStateForNodes(
    nodeIds: string[],
    state: ArtifactMutationState,
    onlyCurrentState: ArtifactMutationState | 'pending' | null = null,
  ) {
    if (!projectId || !nodeIds.length) {
      return
    }
    try {
      // Ready transitions can make a downstream selected block eligible.
      const orderedNodeIds = liveSnapshot ? topologicallyOrderNodeIds(liveSnapshot, nodeIds) : nodeIds
      for (const nodeId of orderedNodeIds) {
        await setNodeOutputsState(nodeId, state, onlyCurrentState)
      }
      await refreshSnapshot()
      await Promise.all(orderedNodeIds.map((nodeId) => preloadNotebookAssetCount(nodeId)))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Node output state update failed.'
      reportClientError(
        `node-output-state:${nodeIds.join(',')}:${state}:${onlyCurrentState ?? 'all'}`,
        'node_output_state_update_failed',
        message,
        { nodeId: nodeIds.length === 1 ? nodeIds[0] : null, details: { node_ids: nodeIds } },
      )
    }
  }

  async function handleSetNodesFrozen(nodeIds: string[], frozen: boolean) {
    if (!nodeIds.length) {
      return
    }
    const redo = {
      operations: nodeIds.map((nodeId) => ({ type: 'update_node_frozen', node_id: nodeId, frozen } satisfies GraphPatchOperation)),
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
    setNodeActionMenu(null)
  }

  function requestSetNodesFrozen(nodeIds: string[], frozen: boolean) {
    if (!nodeIds.length) {
      return
    }
    if (frozen) {
      void handleSetNodesFrozen(nodeIds, true)
      return
    }
    const ancestorNodeIds = liveSnapshot
      ? upstreamNodeIds(liveSnapshot, nodeIds).filter(
          (nodeId) => !nodeIds.includes(nodeId) && Boolean(liveSnapshot.graph.nodes.find((node) => node.id === nodeId)?.ui?.frozen),
        )
      : []
    setConfirmationState({
      kind: 'node-frozen',
      nodeIds,
      ancestorNodeIds,
      frozen: false,
      title: nodeIds.length === 1 ? 'Unfreeze block?' : 'Unfreeze selected blocks?',
      message: ancestorNodeIds.length
        ? 'This will unfreeze the selected blocks and any frozen descendants downstream of them. You can also unfreeze their ancestors.'
        : nodeIds.length === 1
          ? 'This will unfreeze the block and any frozen descendants downstream of it.'
          : `This will unfreeze ${nodeIds.length} selected blocks and any frozen descendants downstream of them.`,
    })
  }

  function requestDeleteSelection(nodeIds: string[], edgeIds: string[], options: { createCheckpoint?: boolean } = {}) {
    const draftIds = new Set(notebookDrafts.map((draft) => draft.id))
    for (const nodeId of nodeIds) if (draftIds.has(nodeId)) deleteNotebookDraft(nodeId)
    disconnectNotebookDraftEdges(edgeIds)
    nodeIds = nodeIds.filter((nodeId) => !draftIds.has(nodeId))
    edgeIds = edgeIds.filter((edgeId) => !notebookDrafts.some((draft) => draft.inputs.some((input) => draftEdgeId(draft.id, input.key) === edgeId)))
    if (!projectId || !liveSnapshot || (!nodeIds.length && !edgeIds.length)) {
      return
    }
    const dashboardEdgeIds = edgeIds.filter((edgeId) => dashboardPseudoEdgeNodes(edgeId) !== null)
    if (dashboardEdgeIds.length) {
      const dashboardIds = Array.from(new Set(
        dashboardEdgeIds
          .map((edgeId) => dashboardPseudoEdgeNodes(edgeId)?.dashboardId ?? null)
          .filter((dashboardId): dashboardId is string => dashboardId !== null),
      ))
      applySelection(dashboardIds, [], { openInspector: false })
      void handleDeleteSelection([], dashboardEdgeIds)
      return
    }
    if (!nodeIds.length) {
      void handleDeleteSelection(nodeIds, edgeIds)
      return
    }
    const nodes = nodeIds
      .map((nodeId) => liveSnapshot.graph.nodes.find((entry) => entry.id === nodeId) ?? null)
      .filter((node): node is NodeRecord => node !== null)
    if (!nodes.length) {
      return
    }
    const createCheckpointBeforeDelete = options.createCheckpoint ?? true
    const title = nodes.length === 1 ? 'Delete block?' : 'Delete selected blocks?'
    const message = nodes.length === 1
      ? `Delete block "${nodes[0].title}"?`
      : `Delete ${nodes.length} selected blocks?`
    setConfirmationState({
      kind: 'delete-nodes',
      nodeIds: nodes.map((node) => node.id),
      edgeIds,
      createCheckpoint: createCheckpointBeforeDelete,
      title,
      message,
    })
  }

  function nodeActionsForNode(node: NodeRecord, options: { dismissMenu?: () => void } = {}): NodeActionItem[] {
    const dismissMenu = options.dismissMenu ?? (() => undefined)
    const freezeBlockedOutputMutations = liveSnapshot ? frozenBlockBlockersForStaleRoots(liveSnapshot, [node.id]) : []
    const deleteFrozenBlockers = liveSnapshot ? frozenBlockBlockersForDelete(liveSnapshot, node.id) : []
    const outputMutationBlockedReason = freezeBlockedOutputMutations.length ? freezeBlockMessage(freezeBlockedOutputMutations) : undefined
    const deleteBlockedReason = deleteFrozenBlockers.length ? freezeBlockMessage(deleteFrozenBlockers) : undefined
    const artifactHeads = liveSnapshot
      ? (node.interface?.outputs ?? [])
          .map((port) => artifactFor(liveSnapshot, node.id, port.name))
          .filter((artifact): artifact is ArtifactRecord => artifact !== undefined && artifact.current_version_id !== null)
      : []
    const assetCounts = node.ui?.asset_counts ?? notebookAssetCountsByNodeId[node.id] ?? { pending: 0, stale: 0, ready: 0 }
    const canMarkOutputsStale = node.kind !== 'constant' && (artifactHeads.some((artifact) => artifact.state !== 'stale') || assetCounts.ready > 0)
    const canMarkOutputsReady = node.kind !== 'constant' && (artifactHeads.some((artifact) => artifact.state === 'stale') || assetCounts.stale > 0) && nodeInputsAreReady(node)
    const actions: NodeActionItem[] = []

    if (node.kind === 'notebook') {
      actions.push({
        key: 'run-node',
        label: 'Run',
        tone: 'success',
        onClick: () => {
          dismissMenu()
          void handleRunNode(node.id, 'run_stale')
        },
      })
    }

    if (node.kind === 'dashboard') {
      actions.push({
        key: 'open-dashboard',
        label: 'Open dashboard',
        onClick: () => {
          dismissMenu()
          navigateToPath(dashboardUrl(node.id))
        },
      })
    }

    if (node.kind === 'constant') {
      const artifact = liveSnapshot ? artifactFor(liveSnapshot, node.id, node.ui?.artifact_name ?? 'value') : undefined
      actions.push({
        key: 'edit-constant',
        label: 'Edit block',
        onClick: () => {
          dismissMenu()
          openConstantNodeEdit(node.id)
        },
      })
      actions.push({
        key: 'preview-constant-artifact',
        label: 'Preview artifact',
        disabled: !artifact || artifact.state === 'pending' || artifact.current_version_id === null,
        title: !artifact || artifact.state === 'pending' || artifact.current_version_id === null ? 'The constant value is pending.' : undefined,
        onClick: () => {
          dismissMenu()
          setArtifactNodeId(node.id)
          setArtifactExplorerOpen(true)
        },
      })
    }

    if (node.kind === 'organizer') {
      actions.push({
        key: 'edit-organizer',
        label: 'Edit block',
        onClick: () => {
          dismissMenu()
          openOrganizerNodeEdit(node.id)
        },
      })
    }

    if (node.kind === 'area' || node.kind === 'note') {
      actions.push({
        key: `edit-${node.kind}`,
        label: 'Edit block',
        onClick: () => {
          dismissMenu()
          openAnnotationEdit(node.id)
        },
      })
    }

    if (node.kind === 'notebook') {
      const assetCount = assetCounts.pending + assetCounts.stale + assetCounts.ready
      actions.push({
        key: 'view-assets',
        label: `View ${assetCount} asset${assetCount === 1 ? '' : 's'}`,
        href: notebookAssetsUrl(node.id),
        newTab: true,
        className: 'notebook-assets-action',
        disabled: assetCount === 0,
        onClick: () => dismissMenu(),
      })
      actions.push({
        key: 'download-notebook',
        label: 'Download notebook',
        href: notebookDownloadUrl(node.id),
        onClick: () => dismissMenu(),
      })
    }

    if (node.kind === 'notebook') {
      actions.push(
        {
          key: 'mark-outputs-stale',
          label: 'Mark all outputs stale',
          disabled: !canMarkOutputsStale || Boolean(outputMutationBlockedReason),
          title: outputMutationBlockedReason,
          onClick: () => {
            dismissMenu()
            void handleSetNodeOutputsStateAction(node.id, 'stale')
          },
        },
        {
          key: 'mark-stale-outputs-ready',
          label: 'Mark stale outputs ready',
          disabled: !canMarkOutputsReady || Boolean(outputMutationBlockedReason),
          title: outputMutationBlockedReason,
          onClick: () => {
            dismissMenu()
            setConfirmationState({
              kind: 'node-outputs-state',
              nodeIds: [node.id],
              state: 'ready',
              onlyCurrentState: 'stale',
              title: 'Mark stale outputs ready?',
              message: 'This bypasses consistency checks and marks every stale output on this block as ready.',
            })
          },
        },
      )
    }

    if (node.kind !== 'area' && node.kind !== 'note' && node.kind !== 'dashboard') {
      actions.push({
        key: 'toggle-frozen',
        label: node.ui?.frozen ? 'Unfreeze block' : 'Freeze block',
        onClick: () => {
          dismissMenu()
          requestSetNodesFrozen([node.id], !node.ui?.frozen)
        },
      })
    }

    actions.push({
      key: 'copy-link',
      label: 'Copy link',
      onClick: () => {
        dismissMenu()
        const url = new URL(window.location.href)
        url.hash = encodeURIComponent(node.id)
        void copyText(url.href).catch((error) => {
          reportClientError('copy-block-link-failed', 'copy_block_link_failed', `Could not copy block link: ${String(error)}`, { nodeId: node.id })
        })
      },
    })

    actions.push({
      key: 'delete-node',
      label: 'Delete block',
      tone: 'danger',
      disabled: Boolean(deleteBlockedReason),
      title: deleteBlockedReason,
      onClick: () => {
        dismissMenu()
        handleDeleteNodeAction(node.id)
      },
    })

    return actions
  }

  function nodeActionsForMenu(nodeIds: string[], options: { dismissMenu?: () => void } = {}): NodeActionItem[] {
    const dismissMenu = options.dismissMenu ?? (() => undefined)
    const menuNodes = nodeIds
      .map((nodeId) => liveSnapshot?.graph.nodes.find((node) => node.id === nodeId) ?? null)
      .filter((node): node is NodeRecord => node !== null)
    if (menuNodes.length === 1 && !nodeActionMenu?.grouped) {
      const node = menuNodes[0]
      const actions = nodeActionsForNode(node, options)
      if (node.kind === 'notebook') {
        return actions
      }
      return [{
        key: 'open-inspector',
        label: 'Open inspector',
        onClick: () => {
          dismissMenu()
          setExplicitInspectorNodeId(node.id)
          setInspectorOpen(true)
          setRightPanelMode('inspector')
        },
      }, ...actions]
    }
    if (!menuNodes.length) {
      return []
    }

    const freezableNodes = menuNodes.filter((node) => node.kind !== 'area' && node.kind !== 'note' && node.kind !== 'dashboard')
    const runnableNotebookNodeIds = menuNodes.filter((node) => node.kind === 'notebook').map((node) => node.id)
    const affectedOutputNodeIds = menuNodes.filter((node) => {
      if (!liveSnapshot) {
        return false
      }
      return (node.interface?.outputs ?? [])
        .some((port) => artifactFor(liveSnapshot, node.id, port.name)?.current_version_id !== null)
        || (node.ui?.asset_counts?.pending ?? 0) + (node.ui?.asset_counts?.stale ?? 0) + (node.ui?.asset_counts?.ready ?? 0) > 0
    }).map((node) => node.id)
    const staleMutationNodes = menuNodes.filter((node) => {
      if (!liveSnapshot) {
        return false
      }
      if (node.kind === 'constant') {
        return false
      }
      return (node.interface?.outputs ?? [])
        .some((port) => artifactFor(liveSnapshot, node.id, port.name)?.state !== 'stale')
        || (node.ui?.asset_counts?.ready ?? 0) > 0
    })
    const readyMutationNodes = menuNodes.filter((node) => {
      if (!liveSnapshot) {
        return false
      }
      if (node.kind === 'constant') {
        return false
      }
      const hasStaleOutputs = (node.interface?.outputs ?? [])
        .some((port) => artifactFor(liveSnapshot, node.id, port.name)?.state === 'stale')
      return hasStaleOutputs || (node.ui?.asset_counts?.stale ?? 0) > 0
    })
    const staleEligibleNodeIds = staleMutationNodes.map((node) => node.id)
    const readyEligibleNodeIds = readyMutationNodes.map((node) => node.id)
    const outputMutationFrozenBlockers = liveSnapshot
      ? Array.from(new Map(
          staleMutationNodes.flatMap((node) => frozenBlockBlockersForStaleRoots(liveSnapshot, [node.id]).map((blocker) => [blocker.id, blocker] as const)),
        ).values())
      : []
    const readyMutationFrozenBlockers = liveSnapshot
      ? Array.from(new Map(
          readyMutationNodes.flatMap((node) => frozenBlockBlockersForStaleRoots(liveSnapshot, [node.id]).map((blocker) => [blocker.id, blocker] as const)),
        ).values())
      : []
    const deleteFrozenBlockers = liveSnapshot
      ? Array.from(new Map(
          menuNodes.flatMap((node) => frozenBlockBlockersForDelete(liveSnapshot, node.id).map((blocker) => [blocker.id, blocker] as const)),
        ).values())
      : []
    const freezableNodeIds = freezableNodes.filter((node) => !node.ui?.frozen).map((node) => node.id)
    const unfreezableNodeIds = freezableNodes.filter((node) => node.ui?.frozen).map((node) => node.id)
    const outputMutationBlockedReason = outputMutationFrozenBlockers.length ? freezeBlockMessage(outputMutationFrozenBlockers) : undefined
    const readyMutationBlockedReason = readyMutationFrozenBlockers.length ? freezeBlockMessage(readyMutationFrozenBlockers) : undefined
    const deleteBlockedReason = deleteFrozenBlockers.length ? freezeBlockMessage(deleteFrozenBlockers) : undefined

    return [
      {
        key: 'run-selected-nodes',
        label: 'Run',
        tone: 'success',
        disabled: runnableNotebookNodeIds.length === 0,
        onClick: () => {
          dismissMenu()
          void handleRunSelection(runnableNotebookNodeIds)
        },
      },
      {
        key: 'mark-selected-outputs-stale',
        label: 'Mark outputs stale',
        disabled: staleEligibleNodeIds.length === 0 || affectedOutputNodeIds.length === 0 || Boolean(outputMutationBlockedReason),
        title: outputMutationBlockedReason,
        onClick: () => {
          dismissMenu()
          void handleSetNodeOutputsStateForNodes(staleEligibleNodeIds, 'stale')
        },
      },
      {
        key: 'mark-selected-stale-outputs-ready',
        label: 'Mark stale outputs ready',
        disabled: readyEligibleNodeIds.length === 0 || Boolean(readyMutationBlockedReason),
        title: readyMutationBlockedReason,
        onClick: () => {
          dismissMenu()
          setConfirmationState({
            kind: 'node-outputs-state',
            nodeIds: readyEligibleNodeIds,
            state: 'ready',
            onlyCurrentState: 'stale',
            title: 'Mark selected stale outputs ready?',
            message: `This bypasses consistency checks and marks stale outputs as ready on ${readyEligibleNodeIds.length} selected block${readyEligibleNodeIds.length === 1 ? '' : 's'}.`,
          })
        },
      },
      {
        key: 'freeze-selected-blocks',
        label: 'Freeze blocks',
        disabled: freezableNodeIds.length === 0,
        onClick: () => {
          dismissMenu()
          void handleSetNodesFrozen(freezableNodeIds, true)
        },
      },
      {
        key: 'unfreeze-selected-blocks',
        label: 'Unfreeze blocks',
        disabled: unfreezableNodeIds.length === 0,
        onClick: () => {
          dismissMenu()
          requestSetNodesFrozen(unfreezableNodeIds, false)
        },
      },
      {
        key: 'delete-selected-nodes',
        label: 'Delete blocks',
        tone: 'danger',
        disabled: Boolean(deleteBlockedReason),
        title: deleteBlockedReason,
        onClick: () => {
          dismissMenu()
          requestDeleteSelection(menuNodes.map((node) => node.id), [], { createCheckpoint: true })
        },
      },
    ]
  }

  useEffect(() => {
    if (!projectId || !selectedNode || selectedNode.execution_meta?.status !== 'running') {
      return
    }
    const interval = window.setInterval(() => {
      void scheduleSnapshotRefresh()
    }, 1000)
    return () => window.clearInterval(interval)
  }, [projectId, selectedNode?.id, selectedNode?.execution_meta?.status])

  useEffect(() => {
    if (!nodeActionMenu) {
      return
    }
    function handlePointerDown(event: PointerEvent) {
      if (nodeActionMenuRef.current?.contains(event.target as globalThis.Node)) {
        return
      }
      setNodeActionMenu(null)
    }
    window.addEventListener('pointerdown', handlePointerDown)
    return () => window.removeEventListener('pointerdown', handlePointerDown)
  }, [nodeActionMenu])

  useEffect(() => {
    function handlePointerDown(event: PointerEvent) {
      dismissingAssetExplorerRef.current = false
      if (rightPanelMode !== 'assets') return
      const target = event.target
      if (target instanceof Element && (target.closest('#right-side-panel') || target.closest('[aria-controls="right-side-panel"]'))) return
      dismissingAssetExplorerRef.current = true
      setExplicitInspectorNodeId(null)
      setRightPanelMode(null)
      setInspectorOpen(false)
    }
    window.addEventListener('pointerdown', handlePointerDown, true)
    return () => window.removeEventListener('pointerdown', handlePointerDown, true)
  }, [rightPanelMode])

  useEffect(() => {
    if (!portActionMenu) {
      return
    }
    function handlePointerDown(event: PointerEvent) {
      if (portActionMenuRef.current?.contains(event.target as globalThis.Node)) {
        return
      }
      setPortActionMenu(null)
    }
    window.addEventListener('pointerdown', handlePointerDown)
    return () => window.removeEventListener('pointerdown', handlePointerDown)
  }, [portActionMenu])

  useEffect(() => {
    if (!projectId || notebookAssetsNodeId || savedDashboardId) {
      setEditorSessions({})
      return
    }
    let cancelled = false
    async function loadSessions() {
      try {
        const sessions = await listSessions()
        if (!cancelled) {
          setEditorSessions(
            Object.fromEntries(sessions.map((session) => [session.session_id, session] satisfies [string, SessionRecord])),
          )
        }
      } catch {
        if (!cancelled) {
          setEditorSessions({})
        }
      }
    }
    void loadSessions()
    return () => {
      cancelled = true
    }
  }, [projectId, notebookAssetsNodeId, savedDashboardId])

  useEffect(() => {
    if (!liveSnapshot) {
      return
    }
    if (liveSnapshot.graph.nodes.length === 0) {
      setTemplatesCollapsed(false)
      return
    }
    setTemplatesCollapsed(true)
  }, [liveSnapshot?.graph.nodes.length])

  useEffect(() => {
    if (selectedNode?.kind !== 'notebook') {
      return
    }
    void preloadNotebookAssetCount(selectedNode.id)
  }, [selectedNode?.id, selectedNode?.kind, selectedNode?.execution_meta?.status, selectedNode?.execution_meta?.updated_at])

  const artifactNode = useMemo(
    () => liveSnapshot?.graph.nodes.find((node) => node.id === artifactNodeId) ?? null,
    [artifactNodeId, liveSnapshot],
  )

  const artifactList = useMemo(() => {
    if (!liveSnapshot) {
      return []
    }
    const selectedArtifacts = artifactNodeId
      ? liveSnapshot.artifacts.filter((artifact) => artifact.node_id === artifactNodeId)
      : liveSnapshot.artifacts
    const orderedArtifacts = artifactsForDisplay(liveSnapshot, selectedArtifacts)
    const needle = artifactFilter.trim().toLowerCase()
    if (!needle) {
      return orderedArtifacts
    }
    return orderedArtifacts.filter((artifact) => {
      return `${artifact.node_id}/${artifact.artifact_name}`.toLowerCase().includes(needle)
    })
  }, [artifactFilter, artifactNodeId, liveSnapshot])

  useEffect(() => {
    if (!artifactExplorerOpen) {
      return
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setArtifactExplorerOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [artifactExplorerOpen])

  const existingNodeIds = useMemo(
    () => [...(liveSnapshot?.graph.nodes.map((node) => node.id) ?? []), ...notebookDrafts.map((draft) => draft.nodeId)],
    [liveSnapshot, notebookDrafts],
  )

  const existingNodeIdSet = useMemo(
    () => new Set(existingNodeIds),
    [existingNodeIds],
  )

  function palettePreviewBlocks(
    title: string,
    kind: PaletteEntry['kind'],
    template: TemplateRecord | null = null,
  ): PalettePreviewBlock[] {
    if (kind === 'note') {
      return [{ key: `${kind}:${title}`, title, kind, x: 0, y: 0, width: NOTE_SIZE, height: NOTE_SIZE }]
    }
    if (kind === 'organizer') {
      return [{
        key: `${kind}:${title}`,
        title,
        kind: 'organizer',
        x: 0,
        y: 0,
        width: 160,
        height: 140,
      }]
    }
    if (kind === 'area') {
      return [{
        key: `${kind}:${title}`,
        title,
        kind: 'area',
        x: 0,
        y: 0,
        width: 320,
        height: 220,
      }]
    }
    if (kind === 'dashboard') {
      return [{
        key: `${kind}:${title}`,
        title,
        kind: 'dashboard',
        x: 0,
        y: 0,
        width: DASHBOARD_NODE_WIDTH,
        height: DASHBOARD_NODE_HEIGHT,
      }]
    }
    if (!template || template.kind !== 'pipeline') {
      return [{
        key: `${kind}:${title}`,
        title,
        kind: kind === 'constant' ? 'constant' : 'notebook',
        x: 0,
        y: 0,
        width: kind === 'constant' ? CONSTANT_NODE_WIDTH : NEW_NODE_WIDTH,
        height: kind === 'constant' ? CONSTANT_NODE_HEIGHT : NEW_NODE_HEIGHT,
      }]
    }
    const definitionNodes = template.definition?.nodes ?? []
    const layout = template.definition?.layout ?? []
    if (!definitionNodes.length || !layout.length) {
      return [{
        key: `${template.ref}:preview`,
        title,
        kind: 'notebook',
        x: 0,
        y: 0,
        width: NEW_NODE_WIDTH,
        height: NEW_NODE_HEIGHT,
      }]
    }
    const layoutByNodeId = Object.fromEntries(layout.map((entry) => [entry.node_id, entry]))
    const placedNodes = definitionNodes
      .map((node) => {
        const nodeLayout = layoutByNodeId[node.id]
        if (!nodeLayout) {
          return null
        }
        return {
          key: `${template.ref}:${node.id}`,
          title: pipelineTemplateNodeTitle(snapshot, node),
          kind: node.kind,
          x: nodeLayout.x,
          y: nodeLayout.y,
          width: node.kind === 'constant' ? CONSTANT_NODE_WIDTH : nodeLayout.w,
          height: node.kind === 'constant' ? CONSTANT_NODE_HEIGHT : nodeLayout.h,
        } satisfies PalettePreviewBlock
      })
      .filter((node): node is PalettePreviewBlock => node !== null)
    if (!placedNodes.length) {
      return [{
        key: `${template.ref}:preview`,
        title,
        kind: 'notebook',
        x: 0,
        y: 0,
        width: NEW_NODE_WIDTH,
        height: NEW_NODE_HEIGHT,
      }]
    }
    const minX = Math.min(...placedNodes.map((node) => node.x))
    const minY = Math.min(...placedNodes.map((node) => node.y))
    return placedNodes.map((node) => ({
      ...node,
      x: node.x - minX,
      y: node.y - minY,
    }))
  }

  function palettePreviewSize(blocks: PalettePreviewBlock[]): { width: number; height: number } {
    if (!blocks.length) {
      return { width: NEW_NODE_WIDTH, height: NEW_NODE_HEIGHT }
    }
    return {
      width: Math.max(...blocks.map((block) => block.x + block.width)),
      height: Math.max(...blocks.map((block) => block.y + block.height)),
    }
  }

  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    const builtins = [
      {
        key: 'empty',
        title: 'New notebook',
        description: 'Draft a notebook by dragging artifacts into its inputs, then create it when ready.',
        kind: 'empty',
        previewBlocks: palettePreviewBlocks('New notebook', 'empty'),
      },
      {
        key: 'constant',
        title: 'Constant',
        description: 'Create a single constant artifact, including files and JSON-backed values.',
        kind: 'constant',
        previewBlocks: palettePreviewBlocks('Constant', 'constant'),
      },
      {
        key: 'organizer',
        title: 'Organizer',
        description: 'Add a slim passthrough patch panel for grouping and routing connections.',
        kind: 'organizer',
        previewBlocks: palettePreviewBlocks('Organizer', 'organizer'),
      },
      {
        key: 'note',
        title: 'Note',
        description: 'Add a colored sticky note with Markdown text.',
        kind: 'note',
        previewBlocks: palettePreviewBlocks('Note', 'note'),
      },
      {
        key: 'area',
        title: 'Area',
        description: 'Add a visual grouping rectangle behind functional blocks.',
        kind: 'area',
        previewBlocks: palettePreviewBlocks('Area', 'area'),
      },
      {
        key: 'dashboard',
        title: 'Dashboard',
        description: 'Create a saved dashboard block that collects notebook assets.',
        kind: 'dashboard',
        previewBlocks: palettePreviewBlocks('Dashboard', 'dashboard'),
      },
    ] satisfies PaletteEntry[]
    const builtinsWithPreview = builtins.map<PaletteEntry>((entry) => ({
      ...entry,
      previewSize: palettePreviewSize(entry.previewBlocks ?? []),
    }))
    const templateEntries = (liveSnapshot?.templates ?? [])
      .filter(
        (template) => template.kind === 'notebook'
          && (showHiddenTemplates || !template.hidden),
      )
      .map<PaletteEntry>((template) => {
        const previewBlocks = palettePreviewBlocks(template.title, 'template')
        return {
          key: `template:${template.ref}`,
          title: template.title,
          documentation: template.documentation,
          kind: 'template',
          templateRef: template.ref,
          templateName: template.name,
          templateProvider: template.provider,
          previewBlocks,
          previewSize: palettePreviewSize(previewBlocks),
        }
      })
    const pipelineEntries = (liveSnapshot?.templates ?? [])
      .filter((template) => template.kind === 'pipeline')
      .map<PaletteEntry>((template) => {
        const previewBlocks = palettePreviewBlocks(template.title, 'pipeline', template)
        return {
          key: `pipeline:${template.ref}`,
          title: template.title,
          documentation: template.documentation,
          kind: 'pipeline',
          templateRef: template.ref,
          templateName: template.name,
          templateProvider: template.provider,
          previewBlocks,
          previewSize: palettePreviewSize(previewBlocks),
        }
      })
    const needle = paletteSearch.trim().toLowerCase()
    const allEntries = [...builtinsWithPreview, ...templateEntries, ...pipelineEntries]
    if (!needle) {
      return allEntries
    }
    return allEntries.filter((entry) => (
      `${entry.title} ${entry.description ?? ''} ${entry.documentation ?? ''} ${entry.templateName ?? ''} ${entry.templateProvider ?? ''}`
    ).toLowerCase().includes(needle))
  }, [liveSnapshot, paletteSearch, showHiddenTemplates])

  const groupTemplatesByProvider = useMemo(() => {
    const providers = new Set((liveSnapshot?.templates ?? []).map((template) => template.provider))
    return providers.size > 1
  }, [liveSnapshot])

  const paletteInfoTemplate = useMemo(() => {
    if (!liveSnapshot || !paletteInfoEntry?.templateRef) {
      return null
    }
    return templateByRef(liveSnapshot, paletteInfoEntry.templateRef)
  }, [liveSnapshot, paletteInfoEntry])

  const paletteInfoPipelineReferences = useMemo(() => {
    if (!liveSnapshot || paletteInfoTemplate?.kind !== 'pipeline') {
      return []
    }
    const refs = Array.from(new Set(
      (paletteInfoTemplate.definition?.nodes ?? [])
        .map((node) => (typeof node.template_ref === 'string' && node.template_ref ? node.template_ref : null))
        .filter((ref): ref is string => ref !== null),
    ))
    return refs.map((ref) => {
      const template = templateByRef(liveSnapshot, ref)
      return {
        ref,
        title: template?.title ?? ref,
      }
    })
  }, [liveSnapshot, paletteInfoTemplate])

  function openTemplateInfo(templateRef: string) {
    const template = liveSnapshot ? templateByRef(liveSnapshot, templateRef) : null
    setPaletteInfoEntry({
      key: `info:${templateRef}`,
      title: template?.title ?? templateRef,
      documentation: template?.documentation,
      kind: template?.kind === 'pipeline' ? 'pipeline' : 'template',
      templateRef,
      templateName: template?.name,
      templateProvider: template?.provider,
    })
  }

  function notebookNeedsInlineSource(node: NodeRecord): boolean {
    return node.kind === 'notebook' && !(node.template?.ref && node.template_status === 'template')
  }

  async function notebookSourceByNodeIds(nodeIds: string[]): Promise<Map<string, string>> {
    if (!liveSnapshot) {
      return new Map()
    }
    const notebookNodes = nodeIds
      .map((nodeId) => liveSnapshot.graph.nodes.find((node) => node.id === nodeId) ?? null)
      .filter((node): node is NodeRecord => node !== null && notebookNeedsInlineSource(node))
    const uniqueNodeIds = Array.from(new Set(notebookNodes.map((node) => node.id)))
    const entries = await Promise.all(
      uniqueNodeIds.map(async (nodeId) => [nodeId, await downloadNotebookSource(nodeId)] as const),
    )
    return new Map(entries)
  }

  function simpleHistoryEntryForPlan(snapshotData: ProjectSnapshot, redo: GraphMutationPlan): GraphHistoryEntry | null {
    const undoOperations: GraphPatchOperation[] = []
    for (const operation of [...expandMutationPlan(redo)].reverse()) {
      switch (operation.type) {
        case 'add_notebook_node':
        case 'add_constant_node':
        case 'add_organizer_node':
        case 'add_area_node':
        case 'add_note_node':
          undoOperations.push({ type: 'delete_node', node_id: operation.node_id })
          break
        case 'add_edge':
          undoOperations.push({
            type: 'remove_edge',
            edge_id: edgeIdForPorts(
              operation.source_node,
              operation.source_port,
              operation.target_node,
              operation.target_port,
            ),
          })
          break
        case 'remove_edge': {
          const edge = snapshotData.graph.edges.find((entry) => entry.id === operation.edge_id)
          if (!edge) {
            return null
          }
          undoOperations.push({
            type: 'add_edge',
            source_node: edge.source_node,
            source_port: edge.source_port,
            target_node: edge.target_node,
            target_port: edge.target_port,
          })
          break
        }
        case 'update_node_layout': {
          const layout = snapshotData.graph.layout.find((entry) => entry.node_id === operation.node_id)
          if (!layout) {
            return null
          }
          undoOperations.push({
            type: 'update_node_layout',
            node_id: operation.node_id,
            x: layout.x,
            y: layout.y,
            w: layout.w,
            h: layout.h,
          })
          break
        }
        case 'update_node_title': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) {
            return null
          }
          undoOperations.push({ type: 'update_node_title', node_id: operation.node_id, title: node.title })
          break
        }
        case 'rename_node': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) {
            return null
          }
          undoOperations.push({
            type: 'rename_node',
            node_id: String(operation.new_node_id),
            new_node_id: node.id,
            title: node.title,
          })
          break
        }
        case 'update_organizer_ports': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) {
            return null
          }
          const previousPorts = node.ui?.organizer_ports ?? []
          const nextPorts = operation.ports
          const removedKeys = removedOrganizerPortKeys(previousPorts, nextPorts)
          undoOperations.push({
            type: 'update_organizer_ports',
            node_id: operation.node_id,
            ports: previousPorts.map((port) => ({ ...port })),
          })
          undoOperations.push(
            ...snapshotData.graph.edges
              .filter((edge) => {
                if (edge.source_node === operation.node_id) {
                  return removedKeys.includes(edge.source_port)
                }
                if (edge.target_node === operation.node_id) {
                  return removedKeys.includes(edge.target_port)
                }
                return false
              })
              .map((edge) => ({
                type: 'add_edge',
                source_node: edge.source_node,
                source_port: edge.source_port,
                target_node: edge.target_node,
                target_port: edge.target_port,
              } satisfies GraphPatchOperation)),
          )
          break
        }
        case 'update_note_node': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) return null
          undoOperations.push({ type: 'update_note_node', node_id: node.id, ...noteContent(node) })
          break
        }
        case 'update_area_style': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) {
            return null
          }
          undoOperations.push({
            type: 'update_area_style',
            node_id: operation.node_id,
            title_position: String(node.ui?.title_position ?? 'top-left'),
            color: String(node.ui?.area_color ?? 'blue'),
            filled: Boolean(node.ui?.area_filled ?? true),
          })
          break
        }
        case 'update_node_frozen': {
          const node = snapshotData.graph.nodes.find((entry) => entry.id === operation.node_id)
          if (!node) {
            return null
          }
          undoOperations.push({
            type: 'update_node_frozen',
            node_id: operation.node_id,
            frozen: Boolean(node.ui?.frozen),
          })
          break
        }
        default:
          return null
      }
    }
    return {
      undo: { operations: undoOperations },
      redo,
    }
  }

  async function deleteHistoryEntry(nodeIds: string[]): Promise<GraphHistoryEntry | null> {
    if (!liveSnapshot || !nodeIds.length) {
      return null
    }
    const deletedNodeIdSet = new Set(nodeIds)
    const nodes = nodeIds
      .map((nodeId) => liveSnapshot.graph.nodes.find((node) => node.id === nodeId) ?? null)
      .filter((node): node is NodeRecord => node !== null)
    if (nodes.length !== nodeIds.length) {
      return null
    }
    const layouts = nodeIds
      .map((nodeId) => liveSnapshot.graph.layout.find((entry) => entry.node_id === nodeId) ?? null)
      .filter((entry): entry is LayoutRecord => entry !== null)
    if (layouts.length !== nodeIds.length) {
      return null
    }
    const sourceByNodeId = await notebookSourceByNodeIds(nodeIds)
    const layoutByNodeId = new Map(layouts.map((entry) => [entry.node_id, entry]))
    const undoNodeOperations: GraphPatchOperation[] = nodes.map((node) => {
      const layout = layoutByNodeId.get(node.id) as LayoutRecord
      if (node.kind === 'notebook') {
        return notebookAddOperationForNode(node, layout, sourceByNodeId.get(node.id) ?? null, node.id, node.title)
      }
      if (node.kind === 'constant') {
        return constantAddOperationForNode(node, layout, node.id, node.title)
      }
      if (node.kind === 'organizer') {
        return organizerAddOperationForNode(node, layout, node.id, node.title)
      }
      if (node.kind === 'note') {
        return noteAddOperationForNode(node, layout, node.id)
      }
      if (node.kind === 'area') {
        return areaAddOperationForNode(node, layout, node.id, node.title)
      }
      if (node.kind === 'dashboard') {
        return dashboardAddOperationForNode(node, layout, node.id, node.title)
      }
      throw new Error(`Unsupported node kind: ${node.kind}`)
    })
    const restoredEdges = liveSnapshot.graph.edges.filter(
      (edge) => deletedNodeIdSet.has(edge.source_node) || deletedNodeIdSet.has(edge.target_node),
    )
    const undoEdgeOperations: GraphPatchOperation[] = restoredEdges.map((edge) => ({
      type: 'add_edge',
      source_node: edge.source_node,
      source_port: edge.source_port,
      target_node: edge.target_node,
      target_port: edge.target_port,
    }))
    return {
      undo: { operations: [...undoNodeOperations, ...undoEdgeOperations] },
      redo: { operations: nodeIds.map((nodeId) => ({ type: 'delete_node', node_id: nodeId })) },
    }
  }

  async function deleteSelectionHistoryEntry(nodeIds: string[], edgeIds: string[]): Promise<GraphHistoryEntry | null> {
    if (!liveSnapshot || (!nodeIds.length && !edgeIds.length)) {
      return null
    }
    const deletedNodeIdSet = new Set(nodeIds)
    const detachedEdgeIds = edgeIds.filter((edgeId) => {
      const edge = liveSnapshot.graph.edges.find((entry) => entry.id === edgeId)
      if (!edge) {
        return false
      }
      return !deletedNodeIdSet.has(edge.source_node) && !deletedNodeIdSet.has(edge.target_node)
    })
    const nodeHistory = nodeIds.length ? await deleteHistoryEntry(nodeIds) : null
    const edgeHistory = detachedEdgeIds.length
      ? simpleHistoryEntryForPlan(
          liveSnapshot,
          {
            operations: detachedEdgeIds.map((edgeId) => ({ type: 'remove_edge', edge_id: edgeId } satisfies GraphPatchOperation)),
          },
        )
      : null
    if (nodeIds.length && !nodeHistory) {
      return null
    }
    if (detachedEdgeIds.length && !edgeHistory) {
      return null
    }
    const undoOperations = [
      ...(nodeHistory?.undo.operations ?? []),
      ...(edgeHistory?.undo.operations ?? []),
    ]
    const redoOperations = [
      ...(edgeHistory?.redo.operations ?? []),
      ...(nodeHistory?.redo.operations ?? []),
    ]
    if (!undoOperations.length || !redoOperations.length) {
      return null
    }
    return {
      undo: { operations: undoOperations },
      redo: { operations: redoOperations },
    }
  }

  async function clipboardGraphForSelection(nodeIds: string[]): Promise<ClipboardGraph | null> {
    if (!liveSnapshot || !nodeIds.length) {
      return null
    }
    const selectedNodeIdSet = new Set(nodeIds)
    const sourceByNodeId = await notebookSourceByNodeIds(nodeIds)
    const nodes = (await Promise.all(
      nodeIds.map(async (nodeId) => {
        const node = liveSnapshot.graph.nodes.find((entry) => entry.id === nodeId)
        const layout = liveSnapshot.graph.layout.find((entry) => entry.node_id === nodeId)
        if (!node || !layout) {
          return null
        }
        const artifactName = node.ui?.artifact_name ?? 'value'
        const artifact = artifactFor(liveSnapshot, nodeId, artifactName)
        const canCopyConstantValue = node.kind === 'constant'
          && artifact?.state === 'ready'
          && node.ui?.data_type !== 'file'
          && node.ui?.data_type !== 'pandas.DataFrame'
        return {
          node,
          layout,
          sourceText: sourceByNodeId.get(nodeId) ?? null,
          constantValue: canCopyConstantValue ? await getConstantValue(nodeId) : undefined,
        } satisfies ClipboardNodeRecord
      }),
    )).filter((entry): entry is ClipboardNodeRecord => entry !== null)
    if (nodes.length !== nodeIds.length) {
      return null
    }
    const edges = liveSnapshot.graph.edges.filter(
      (edge) => selectedNodeIdSet.has(edge.source_node) && selectedNodeIdSet.has(edge.target_node),
    )
    return { nodes, edges }
  }

  function queueSnapshotRefresh(delayMs: number) {
    if (snapshotRefreshTimeoutRef.current !== null) {
      return
    }
    snapshotRefreshTimeoutRef.current = window.setTimeout(() => {
      snapshotRefreshTimeoutRef.current = null
      if (!snapshotRefreshQueuedRef.current) {
        return
      }
      snapshotRefreshQueuedRef.current = false
      void refreshSnapshotNow()
    }, delayMs)
  }

  async function refreshSnapshotNow() {
    if (!projectId) {
      return
    }
    if (snapshotRefreshTimeoutRef.current !== null) {
      window.clearTimeout(snapshotRefreshTimeoutRef.current)
      snapshotRefreshTimeoutRef.current = null
    }
    if (snapshotRefreshInFlightRef.current) {
      snapshotRefreshQueuedRef.current = true
      await snapshotRefreshInFlightRef.current
      return
    }
    const refreshPromise = queryClient
      .fetchQuery({ queryKey: ['snapshot'], queryFn: getSnapshot })
      .then((fetchedSnapshot) => {
        queryClient.setQueryData(['snapshot'], fetchedSnapshot)
        queryClient.setQueryData(['project-current'], fetchedSnapshot)
        lastSnapshotRefreshAtRef.current = Date.now()
      })
      .finally(() => {
        snapshotRefreshInFlightRef.current = null
        if (!snapshotRefreshQueuedRef.current || !projectId) {
          return
        }
        const remainingDelay = Math.max(
          0,
          SNAPSHOT_REFRESH_THROTTLE_MS - (Date.now() - lastSnapshotRefreshAtRef.current),
        )
        snapshotRefreshQueuedRef.current = false
        if (remainingDelay === 0) {
          void refreshSnapshotNow()
          return
        }
        snapshotRefreshQueuedRef.current = true
        queueSnapshotRefresh(remainingDelay)
      })
    snapshotRefreshInFlightRef.current = refreshPromise
    await refreshPromise
  }

  function scheduleSnapshotRefresh() {
    if (!projectId) {
      return
    }
    snapshotRefreshQueuedRef.current = true
    if (snapshotRefreshInFlightRef.current) {
      return
    }
    const remainingDelay = Math.max(
      0,
      SNAPSHOT_REFRESH_THROTTLE_MS - (Date.now() - lastSnapshotRefreshAtRef.current),
    )
    if (remainingDelay === 0) {
      snapshotRefreshQueuedRef.current = false
      void refreshSnapshotNow()
      return
    }
    queueSnapshotRefresh(remainingDelay)
  }

  async function refreshSnapshot() {
    await refreshSnapshotNow()
  }

  async function flushQueuedGraphMutations() {
    if (graphMutationProcessorRef.current) {
      await graphMutationProcessorRef.current
      return
    }
    const processor = (async () => {
      while (graphMutationQueueRef.current.length) {
        const committedSnapshot = currentCommittedSnapshot()
        if (!committedSnapshot || !projectId) {
          const failed = [
            ...graphMutationInFlightRef.current,
            ...graphMutationQueueRef.current.splice(0, graphMutationQueueRef.current.length),
          ]
          graphMutationInFlightRef.current = []
          syncGraphMutationOptimisticState()
          failed.forEach((mutation) => mutation.resolve(false))
          return
        }
        const batch = graphMutationQueueRef.current.splice(0, graphMutationQueueRef.current.length)
        graphMutationInFlightRef.current = batch
        syncGraphMutationOptimisticState(committedSnapshot)
        try {
          const response = await patchGraph(
            committedSnapshot.graph.meta.graph_version,
            batch.flatMap((mutation) => mutation.operations),
          )
          const operations = batch.flatMap((mutation) => mutation.operations)
          const deletedNodeIds = new Set(operations.filter((operation) => operation.type === 'delete_node').map((operation) => operation.node_id))
          setClientNotices((current) => current.filter((notice) => !notice.node_id || !deletedNodeIds.has(notice.node_id)))
          setSnapshotData(queryClient, committedSnapshot, (current) => applyGraphPatchResponse(current, response, operations))
          graphMutationInFlightRef.current = []
          syncGraphMutationOptimisticState(currentCommittedSnapshot(committedSnapshot))
          processDeferredGraphUpdatedEvent()
          // Graph patches omit artifact heads, including newly declared pending outputs.
          if (deletedNodeIds.size || operations.some((operation) => operation.type === 'add_notebook_node' || operation.type === 'add_pipeline_template')) {
            scheduleSnapshotRefresh()
          }
          const historyEntries = batch
            .map((mutation) => {
              if (!mutation.history) {
                return null
              }
              const deletedNodeIds = new Set(
                mutation.operations.filter((operation) => operation.type === 'delete_node').map((operation) => operation.node_id),
              )
              const deletion = response.tombstone_mutations?.filter((item) => deletedNodeIds.has(item.node_id)) ?? []
              return deletion.length ? { ...mutation.history, deletion } : mutation.history
            })
            .filter((entry): entry is GraphHistoryEntry => Boolean(entry))
          if (historyEntries.length) {
            setGraphHistoryPast((current) => [...current, ...historyEntries].slice(-GRAPH_HISTORY_LIMIT))
            setGraphHistoryFuture([])
          }
          batch.forEach((mutation) => mutation.onSuccess?.())
          dismissClientNotice('graph-update')
          batch.forEach((mutation) => mutation.resolve(true))
        } catch (err) {
          graphMutationInFlightRef.current = []
          const pending = graphMutationQueueRef.current.splice(0, graphMutationQueueRef.current.length)
          syncGraphMutationOptimisticState(committedSnapshot)
          setSnapshotData(queryClient, committedSnapshot, () => committedSnapshot)
          const message = err instanceof Error ? err.message : 'Graph update failed.'
          if (isFreezeConflict(message)) {
            reportClientWarning('graph-update-frozen', 'frozen_block', message)
          } else {
            reportClientError('graph-update', 'graph_update_failed', message)
          }
          await refreshSnapshot()
          processDeferredGraphUpdatedEvent()
          ;[...batch, ...pending].forEach((mutation) => mutation.resolve(false))
          return
        }
      }
    })().finally(() => {
      graphMutationProcessorRef.current = null
    })
    graphMutationProcessorRef.current = processor
    await processor
  }

  function scheduleGraphMutationFlush() {
    if (graphMutationProcessorRef.current || graphMutationFlushScheduledRef.current) {
      return
    }
    graphMutationFlushScheduledRef.current = true
    queueMicrotask(() => {
      graphMutationFlushScheduledRef.current = false
      void flushQueuedGraphMutations()
    })
  }

  function sessionsForNodeIds(nodeIds: string[]): SessionRecord[] {
    if (!nodeIds.length) {
      return []
    }
    const targetNodeIds = new Set(nodeIds)
    return Object.values(editorSessions).filter((session) => targetNodeIds.has(session.node_id))
  }

  function upsertEditorSession(session: SessionRecord) {
    setEditorSessions((current) => ({
      ...current,
      [session.session_id]: session,
    }))
  }

  function removeEditorSession(sessionId: string) {
    setEditorSessions((current) => {
      if (!(sessionId in current)) {
        return current
      }
      const next = { ...current }
      delete next[sessionId]
      return next
    })
  }

  async function mutateGraph(
    operations: GraphPatchOperation[],
    options: { history?: GraphHistoryEntry | null; onSuccess?: () => void; connectionsConfirmed?: boolean } = {},
  ): Promise<boolean> {
    const currentSnapshot = currentCommittedSnapshot()
    if (!currentSnapshot || !projectId) {
      return false
    }
    if (!await approveConnections(connectionTypesForOperations(currentSnapshot, operations), currentSnapshot.type_catalog, confirmConditionalConnection, options.connectionsConfirmed)) {
      return false
    }
    await Promise.all([
      queryClient.cancelQueries({ queryKey: ['snapshot'], exact: true }),
      queryClient.cancelQueries({ queryKey: ['project-current'], exact: true }),
    ])
    return new Promise<boolean>((resolve) => {
      graphMutationQueueRef.current.push({
        operations,
        history: options.history,
        onSuccess: options.onSuccess,
        resolve,
      })
      syncGraphMutationOptimisticState(currentSnapshot)
      scheduleGraphMutationFlush()
    })
  }

  function confirmConditionalConnection(message: string): Promise<boolean> {
    return new Promise((resolve) => setConfirmationState({ kind: 'conditional-connection', message, resolve }))
  }

  async function stopEditorsForNodes(nodeIds: string[]) {
    if (!projectId || !nodeIds.length) {
      return
    }
    try {
      const matching = sessionsForNodeIds(nodeIds)
      await Promise.all(matching.map((session) => stopSession(session.session_id)))
    } catch {
      // Deletion still stops editors on the backend as a fallback.
    }
  }

  async function handleDeleteSelection(nodeIds: string[], edgeIds: string[]) {
    if (!projectId || !liveSnapshot || (!nodeIds.length && !edgeIds.length)) {
      return
    }
    const dashboardPseudoEdgeRecords = edgeIds
      .map((edgeId) => dashboardPseudoEdgeNodes(edgeId))
      .filter((edge): edge is { dashboardId: string; notebookId: string } => edge !== null)
    if (dashboardPseudoEdgeRecords.length && !nodeIds.length) {
      const dashboardIds = Array.from(new Set(dashboardPseudoEdgeRecords.map((edge) => edge.dashboardId)))
      for (const dashboardId of dashboardIds) {
        const dashboard = await ensureDashboardRecord(dashboardId)
        const removedNotebookIds = new Set(
          dashboardPseudoEdgeRecords
            .filter((edge) => edge.dashboardId === dashboardId)
            .map((edge) => edge.notebookId),
        )
        const nextSourceNodeIds = dashboard.sources
          .map((source) => source.node_id)
          .filter((sourceNodeId) => !removedNotebookIds.has(sourceNodeId))
        await updateDashboardSources(dashboardId, {
          title: dashboard.title,
          sourceNodeIds: nextSourceNodeIds,
        })
      }
      applySelection(dashboardIds, [], { openInspector: false })
      setNodeActionMenu(null)
      setPortActionMenu(null)
      return
    }
    const history = await deleteSelectionHistoryEntry(nodeIds, edgeIds)
    const deletedNodeIdSet = new Set(nodeIds)
    const dashboardPseudoEdges = edgeIds
      .map((edgeId) => dashboardPseudoEdgeNodes(edgeId))
      .filter((edge): edge is { dashboardId: string; notebookId: string } => edge !== null)
    const detachedEdgeIds = edgeIds.filter((edgeId) => {
      if (dashboardPseudoEdgeNodes(edgeId)) {
        return false
      }
      const edge = liveSnapshot.graph.edges.find((entry) => entry.id === edgeId)
      if (!edge) {
        return false
      }
      return !deletedNodeIdSet.has(edge.source_node) && !deletedNodeIdSet.has(edge.target_node)
    })
    if (!nodeIds.length && !detachedEdgeIds.length && !dashboardPseudoEdges.length) {
      return
    }
    if (nodeIds.length) {
      await stopEditorsForNodes(nodeIds)
    }
    const operations: GraphPatchOperation[] = [
      ...detachedEdgeIds.map((edgeId) => ({ type: 'remove_edge', edge_id: edgeId } satisfies GraphPatchOperation)),
      ...nodeIds.map((nodeId) => ({ type: 'delete_node', node_id: nodeId } satisfies GraphPatchOperation)),
    ]
    if (operations.length) {
      const success = await mutateGraph(operations, { history })
      if (!success) {
        return
      }
    }
    let preservedNodeIds: string[] = []
    if (dashboardPseudoEdges.length) {
      const dashboardRemovals = new Map<string, Set<string>>()
      for (const edge of dashboardPseudoEdges) {
        const notebookIds = dashboardRemovals.get(edge.dashboardId) ?? new Set<string>()
        notebookIds.add(edge.notebookId)
        dashboardRemovals.set(edge.dashboardId, notebookIds)
      }
      preservedNodeIds = Array.from(dashboardRemovals.keys())
      for (const [dashboardId, notebookIds] of dashboardRemovals) {
        const dashboard = await ensureDashboardRecord(dashboardId)
        const nextSourceNodeIds = dashboard.sources
          .map((source) => source.node_id)
          .filter((nodeId) => !notebookIds.has(nodeId))
        await updateDashboardSources(dashboardId, {
          title: dashboard.title,
          sourceNodeIds: nextSourceNodeIds,
        })
      }
    }
    applySelection(preservedNodeIds, [], { openInspector: false })
    setArtifactNodeId((current) => (current && deletedNodeIdSet.has(current) ? null : current))
    setNodeActionMenu(null)
    setPortActionMenu(null)
  }

  async function handleSetArtifactStateAction(nodeId: string, artifactName: string, state: ArtifactMutationState) {
    if (!projectId) {
      return
    }
    try {
      await setArtifactState(nodeId, artifactName, state)
      await refreshSnapshot()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Artifact state update failed.'
      reportClientError(
        `artifact-state:${nodeId}:${artifactName}:${state}`,
        'artifact_state_update_failed',
        message,
        { nodeId },
      )
    }
  }

  async function handleSetNodeOutputsStateAction(
    nodeId: string,
    state: ArtifactMutationState,
    onlyCurrentState: ArtifactMutationState | 'pending' | null = null,
  ) {
    if (!projectId) {
      return
    }
    try {
      await setNodeOutputsState(nodeId, state, onlyCurrentState)
      await refreshSnapshot()
      await preloadNotebookAssetCount(nodeId)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Node output state update failed.'
      reportClientError(
        `node-output-state:${nodeId}:${state}:${onlyCurrentState ?? 'all'}`,
        'node_output_state_update_failed',
        message,
        { nodeId },
      )
    }
  }

  async function handleDisconnectPort(menu: PortActionMenuState) {
    if (!liveSnapshot) {
      return
    }
    const edgeIds = edgeIdsForPort(liveSnapshot, menu)
    if (!edgeIds.length) {
      return
    }
    const redo = { operations: edgeIds.map((edgeId) => ({ type: 'remove_edge', edge_id: edgeId } satisfies GraphPatchOperation)) }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
    setPortActionMenu(null)
  }

  async function handleCreateNode(
    payload: { type: 'empty' | 'template' | 'constant' | 'organizer' | 'area' | 'dashboard'; nodeId: string; title: string; dataType?: ConstantValueType; templateRef?: string; sourceText?: string; area?: { titlePosition: AreaTitlePosition; color: AreaColorKey; filled: boolean } },
    placement?: { x: number; y: number },
  ) {
    const baseX = 120 + ((liveSnapshot?.graph.nodes.length ?? 0) % 4) * 420
    const baseY = 120 + Math.floor((liveSnapshot?.graph.nodes.length ?? 0) / 4) * 280
    const width = payload.type === 'constant' ? CONSTANT_NODE_WIDTH : payload.type === 'organizer' ? ORGANIZER_NODE_WIDTH : payload.type === 'area' ? AREA_NODE_WIDTH : payload.type === 'dashboard' ? DASHBOARD_NODE_WIDTH : NEW_NODE_WIDTH
    const height = payload.type === 'constant' ? CONSTANT_NODE_HEIGHT : payload.type === 'organizer' ? ORGANIZER_NODE_HEIGHT : payload.type === 'area' ? AREA_NODE_HEIGHT : payload.type === 'dashboard' ? DASHBOARD_NODE_HEIGHT : NEW_NODE_HEIGHT
    const x = snapToGrid((placement?.x ?? baseX) - width / 2)
    const y = snapToGrid((placement?.y ?? baseY) - height / 2)
    if (payload.type === 'constant') {
      const redo = {
        operations: [
          { type: 'add_constant_node', node_id: payload.nodeId, title: 'Constant', data_type: payload.dataType ?? 'int', x, y, w: width, h: height } satisfies GraphPatchOperation,
        ],
      }
      await mutateGraph(redo.operations, {
        history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
        onSuccess: () => selectCreatedNodes([payload.nodeId]),
      })
      return
    }
    if (payload.type === 'organizer') {
      const redo = {
        operations: [
          { type: 'add_organizer_node', node_id: payload.nodeId, title: payload.title, x, y, w: width, h: height } satisfies GraphPatchOperation,
        ],
      }
      await mutateGraph(redo.operations, {
        history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
        onSuccess: () => selectCreatedNodes([payload.nodeId]),
      })
      return
    }
    if (payload.type === 'area') {
      const redo = {
        operations: [
          {
            type: 'add_area_node',
            node_id: payload.nodeId,
            title: payload.title,
            ui: payload.area ? {
              title_position: payload.area.titlePosition,
              area_color: payload.area.color,
              area_filled: payload.area.filled,
            } : undefined,
            x,
            y,
            w: width,
            h: height,
          } satisfies GraphPatchOperation,
        ],
      }
      await mutateGraph(redo.operations, {
        history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
        onSuccess: () => selectCreatedNodes([payload.nodeId]),
      })
      return
    }
    if (payload.type === 'dashboard') {
      const redo = {
        operations: [
          {
            type: 'add_dashboard_node',
            node_id: payload.nodeId,
            title: payload.title,
            x,
            y,
            w: DASHBOARD_NODE_WIDTH,
            h: DASHBOARD_NODE_HEIGHT,
          } satisfies GraphPatchOperation,
        ],
      }
      await mutateGraph(redo.operations, {
        history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
        onSuccess: () => selectCreatedNodes([payload.nodeId]),
      })
      return
    }
    if (payload.type === 'template') {
      const redo = {
        operations: [
          {
            type: 'add_notebook_node',
            node_id: payload.nodeId,
            title: payload.title,
            template_ref: payload.templateRef,
            source_text: payload.sourceText,
            x,
            y,
            w: NEW_NODE_WIDTH,
            h: NEW_NODE_HEIGHT,
          } satisfies GraphPatchOperation,
        ],
      }
      await mutateGraph(redo.operations, {
        history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
        onSuccess: () => selectCreatedNodes([payload.nodeId]),
      })
      return
    }
    const redo = {
      operations: [
        {
          type: 'add_notebook_node',
          node_id: payload.nodeId,
          title: payload.title,
          template_ref: 'builtin/empty_notebook',
          x,
          y,
          w: NEW_NODE_WIDTH,
          h: NEW_NODE_HEIGHT,
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, {
      history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null,
      onSuccess: () => selectCreatedNodes([payload.nodeId]),
    })
  }

  async function handleCreatePipelineTemplate(templateRef: string, placement: { x: number; y: number }, nodeIdSuffix?: string | null) {
    if (!liveSnapshot) {
      return
    }
    const createdNodes = pipelineTemplateNodeRecords(liveSnapshot, templateRef, nodeIdSuffix)
    const redo: GraphMutationPlan = {
      operations: [
        {
          type: 'add_pipeline_template',
          template_ref: templateRef,
          x: snapToGrid(placement.x),
          y: snapToGrid(placement.y),
          node_id_suffix: nodeIdSuffix ?? null,
        },
      ],
    }
    const history: GraphHistoryEntry | null = createdNodes.length
      ? {
          undo: {
            operations: createdNodes.map((node) => ({ type: 'delete_node', node_id: node.nodeId })),
          },
          redo,
        }
      : null
    await mutateGraph(redo.operations, {
      history,
      onSuccess: () => selectCreatedNodes(createdNodes.map((node) => node.nodeId)),
    })
  }

  function pipelineTemplateByEntry(entry: PaletteEntry): TemplateRecord | null {
    if (!liveSnapshot || !entry.templateRef) {
      return null
    }
    return liveSnapshot.templates.find((template) => template.kind === 'pipeline' && template.ref === entry.templateRef) ?? null
  }

  function pipelinePlacementSize(template: TemplateRecord): { width: number; height: number } {
    const layout = template.definition?.layout ?? []
    if (!layout.length) {
      return {
        width: template.definition?.nodes?.length ? template.definition.nodes.length * NEW_NODE_WIDTH : NEW_NODE_WIDTH,
        height: NEW_NODE_HEIGHT,
      }
    }
    const minX = Math.min(...layout.map((entry) => entry.x))
    const minY = Math.min(...layout.map((entry) => entry.y))
    const maxRight = Math.max(...layout.map((entry) => entry.x + entry.w))
    const maxBottom = Math.max(...layout.map((entry) => entry.y + entry.h))
    return {
      width: Math.max(maxRight - minX, NEW_NODE_WIDTH),
      height: Math.max(maxBottom - minY, NEW_NODE_HEIGHT),
    }
  }

  function placementSizeForEntry(entry: PaletteEntry): { width: number; height: number } {
    if (entry.kind === 'note') return { width: NOTE_SIZE, height: NOTE_SIZE }
    if (entry.kind === 'constant') {
      return { width: CONSTANT_NODE_WIDTH, height: CONSTANT_NODE_HEIGHT }
    }
    if (entry.kind === 'organizer') {
      return { width: ORGANIZER_NODE_WIDTH, height: ORGANIZER_NODE_HEIGHT }
    }
    if (entry.kind === 'area') {
      return { width: AREA_NODE_WIDTH, height: AREA_NODE_HEIGHT }
    }
    if (entry.kind === 'pipeline') {
      const template = pipelineTemplateByEntry(entry)
      return template ? pipelinePlacementSize(template) : { width: NEW_NODE_WIDTH, height: NEW_NODE_HEIGHT }
    }
    return { width: NEW_NODE_WIDTH, height: NEW_NODE_HEIGHT }
  }

  function placementRectFromCenter(center: { x: number; y: number }, size: { width: number; height: number }): PlacementRect {
    return {
      left: center.x - size.width / 2,
      top: center.y - size.height / 2,
      right: center.x + size.width / 2,
      bottom: center.y + size.height / 2,
    }
  }

  function placementRectForLayout(layout: LayoutRecord): PlacementRect {
    return {
      left: layout.x - PLACEMENT_PADDING,
      top: layout.y - PLACEMENT_PADDING,
      right: layout.x + layout.w + PLACEMENT_PADDING,
      bottom: layout.y + layout.h + PLACEMENT_PADDING,
    }
  }

  function placementRectsIntersect(left: PlacementRect, right: PlacementRect): boolean {
    return left.left < right.right
      && left.right > right.left
      && left.top < right.bottom
      && left.bottom > right.top
  }

  function placementRingOffsets(ring: number): Array<{ dx: number; dy: number }> {
    if (ring === 0) {
      return [{ dx: 0, dy: 0 }]
    }
    const offsets: Array<{ dx: number; dy: number }> = []
    const seen = new Set<string>()
    const push = (dx: number, dy: number) => {
      const key = `${dx}:${dy}`
      if (seen.has(key)) {
        return
      }
      seen.add(key)
      offsets.push({ dx, dy })
    }
    push(ring, 0)
    for (let dy = 1; dy <= ring; dy += 1) {
      push(ring, dy)
    }
    for (let dx = ring - 1; dx >= -ring; dx -= 1) {
      push(dx, ring)
    }
    for (let dy = ring - 1; dy >= -ring; dy -= 1) {
      push(-ring, dy)
    }
    for (let dx = -ring + 1; dx <= ring; dx += 1) {
      push(dx, -ring)
    }
    for (let dy = -ring + 1; dy < 0; dy += 1) {
      push(ring, dy)
    }
    return offsets
  }

  function preferredPlacementAnchor(size: { width: number; height: number }): { x: number; y: number } {
    if (liveSnapshot && selectedNodeIds.length === 1) {
      const selectedNodeId = selectedNodeIds[0]
      const selectedNode = liveSnapshot.graph.nodes.find((node) => node.id === selectedNodeId)
      const selectedLayout = liveSnapshot.graph.layout.find((entry) => entry.node_id === selectedNodeId)
      if (selectedNode && selectedNode.kind !== 'area' && selectedLayout) {
        return {
          x: snapToGrid(selectedLayout.x + selectedLayout.w + PLACEMENT_PADDING + size.width / 2),
          y: snapToGrid(selectedLayout.y + selectedLayout.h / 2),
        }
      }
    }
    if (paletteViewport) {
      return {
        x: snapToGrid(paletteViewport.center.x),
        y: snapToGrid(paletteViewport.center.y),
      }
    }
    return {
      x: 120 + ((liveSnapshot?.graph.nodes.length ?? 0) % 4) * 420,
      y: 120 + Math.floor((liveSnapshot?.graph.nodes.length ?? 0) / 4) * 280,
    }
  }

  function pipelineTemplateNodeIds(template: TemplateRecord): string[] {
    return (template.definition?.nodes ?? [])
      .map((node) => node.id)
  }

  function pipelineSuffixRequirements(template: TemplateRecord) {
    const templateNodeIds = pipelineTemplateNodeIds(template)
    const colliding = templateNodeIds.filter((nodeId) => existingNodeIdSet.has(nodeId))
    let suggestedSuffix = 'copy'
    if (colliding.length) {
      let index = 2
      while (templateNodeIds.some((nodeId) => existingNodeIdSet.has(`${nodeId}_${suggestedSuffix}`))) {
        suggestedSuffix = `copy_${index}`
        index += 1
      }
    }
    return {
      templateNodeIds,
      requireSuffix: colliding.length > 0,
      suggestedSuffix: colliding.length > 0 ? suggestedSuffix : '',
    }
  }

  function suggestPalettePlacement(entry: PaletteEntry): { x: number; y: number } {
    const size = placementSizeForEntry(entry)
    const anchor = preferredPlacementAnchor(size)
    if (!liveSnapshot) {
      return anchor
    }
    const nodeById = new Map(liveSnapshot.graph.nodes.map((node) => [node.id, node]))
    const occupied = (canvasSnapshot ?? liveSnapshot).graph.layout
      .filter((layout) => nodeById.get(layout.node_id)?.kind !== 'area')
      .map(placementRectForLayout)
    for (let ring = 0; ring <= MAX_PLACEMENT_RINGS; ring += 1) {
      for (const offset of placementRingOffsets(ring)) {
        const candidate = {
          x: snapToGrid(anchor.x + offset.dx * PLACEMENT_SEARCH_STEP),
          y: snapToGrid(anchor.y + offset.dy * PLACEMENT_SEARCH_STEP),
        }
        const candidateRect = placementRectFromCenter(candidate, size)
        if (!occupied.some((rect) => placementRectsIntersect(candidateRect, rect))) {
          return candidate
        }
      }
    }
    return anchor
  }

  async function openCreateBlockDialog(entry: PaletteEntry, placement?: { x: number; y: number }) {
    if (!liveSnapshot) {
      return
    }
    const defaultPlacement = suggestPalettePlacement(entry)
    const x = placement?.x ?? defaultPlacement.x
    const y = placement?.y ?? defaultPlacement.y
    if (entry.kind === 'pipeline') {
      const template = pipelineTemplateByEntry(entry)
      if (!template || !entry.templateRef) {
        return
      }
      setPendingBlockCreation(null)
      const pipelinePlacement = pipelineTopLeftForCenter(template, { x, y })
      const { templateNodeIds, requireSuffix, suggestedSuffix } = pipelineSuffixRequirements(template)
      if (!requireSuffix) {
        await handleCreatePipelineTemplate(entry.templateRef, pipelinePlacement, null)
        return
      }
      if (!templateNodeIds.length) {
        return
      }
      setPendingPipelineCreation({ entry, x: pipelinePlacement.x, y: pipelinePlacement.y, template, suggestedSuffix, requireSuffix })
      return
    }
    if (entry.kind === 'organizer') {
      await handleCreateNode(
        {
          type: 'organizer',
          nodeId: nextAvailableNodeId('organizer'),
          title: 'Organizer',
        },
        { x, y },
      )
      return
    }
    if (entry.kind === 'area') {
      setPendingAreaCreation({ x, y })
      return
    }
    if (entry.kind === 'note') {
      setNoteEditor({ x, y })
      return
    }
    if (entry.kind === 'constant') {
      setPendingBlockCreation({ entry, x, y, presetConstantType: 'int', connectToInput: null })
      return
    }
    if (entry.kind === 'template') {
      const suggestedNodeId = normalizeNodeId(entry.title)
      if (suggestedNodeId && !existingNodeIdSet.has(suggestedNodeId)) {
        await handleCreateNode(
          {
            type: 'template',
            nodeId: suggestedNodeId,
            title: entry.title,
            templateRef: entry.templateRef,
          },
          { x, y },
        )
        return
      }
    }
    setPendingBlockCreation({
      entry,
      x,
      y,
    })
  }

  async function handleCreateFromPalette(entry: PaletteEntry) {
    await openCreateBlockDialog(entry)
  }

  async function handleConfirmCreatePipeline(payload: { nodeIdSuffix: string | null }) {
    if (!pendingPipelineCreation || !pendingPipelineCreation.entry.templateRef) {
      return
    }
    const { entry, x, y } = pendingPipelineCreation
    const templateRef = entry.templateRef!
    setPendingPipelineCreation(null)
    await handleCreatePipelineTemplate(templateRef, { x, y }, payload.nodeIdSuffix)
  }

  async function handleConfirmCreateBlock(payload: { nodeId: string; title: string }) {
    if (!pendingBlockCreation) {
      return
    }
    const { entry, x, y } = pendingBlockCreation
    setPendingBlockCreation(null)
    if (entry.kind === 'empty') {
      const draft: NotebookDraft = {
        id: `notebook-draft:${crypto.randomUUID()}`, nodeId: payload.nodeId, title: payload.title,
        x: snapToGrid(x - NEW_NODE_WIDTH / 2), y: snapToGrid(y - NEW_NODE_HEIGHT / 2), inputs: [],
      }
      setNotebookDrafts((current) => [...current, draft])
      selectSingleNode(draft.id, { openInspector: false })
      return
    }
    if (entry.kind === 'template') {
      await handleCreateNode({
        type: 'template',
        nodeId: payload.nodeId,
        title: payload.title,
        templateRef: entry.templateRef,
      }, { x, y })
      return
    }
    if (entry.kind === 'dashboard') {
      await handleCreateNode(
        {
          type: 'dashboard',
          nodeId: payload.nodeId,
          title: payload.title,
        },
        { x, y },
      )
    }
  }

  async function handleConfirmCreateArea(payload: { title: string; titlePosition: AreaTitlePosition; color: AreaColorKey; filled: boolean }) {
    if (!pendingAreaCreation) {
      return
    }
    const { x, y } = pendingAreaCreation
    await handleCreateNode(
      {
        type: 'area',
        nodeId: nextAvailableNodeId('area'),
        title: payload.title,
        area: {
          titlePosition: payload.titlePosition,
          color: payload.color,
          filled: payload.filled,
        },
      },
      { x, y },
    )
  }

  async function readOptionalJsonUpload(file: File | null): Promise<string | null> {
    if (!file) {
      return null
    }
    return file.text()
  }

  function parseConstantJsonValue(dataType: ConstantValueType, jsonText: string): unknown {
    const parsed = parseStrictJson(jsonText)
    if (dataType === 'int') {
      if (typeof parsed !== 'number' || !Number.isInteger(parsed)) {
        throw new Error('Constant value must be a JSON integer.')
      }
      return parsed
    }
    if (dataType === 'float') {
      if (typeof parsed !== 'number') {
        throw new Error('Constant value must be a JSON number.')
      }
      return parsed
    }
    if (dataType === 'bool') {
      if (typeof parsed !== 'boolean') {
        throw new Error('Constant value must be `true` or `false`.')
      }
      return parsed
    }
    if (dataType === 'str') {
      if (typeof parsed !== 'string') {
        throw new Error('Constant value must be a JSON string.')
      }
      return parsed
    }
    if (dataType === 'list') {
      if (!Array.isArray(parsed)) {
        throw new Error('Constant value must be a JSON array.')
      }
      return parsed
    }
    if (dataType === 'dict') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Constant value must be a JSON object.')
      }
      return parsed
    }
    return parsed
  }

  function buildConstantValuePayload(dataType: ConstantValueType, jsonText: string): { value: unknown; value_json: string } {
    return {
      value: parseConstantJsonValue(dataType, jsonText),
      value_json: jsonText,
    }
  }

  function isConstantValuePayload(value: unknown): value is { value?: unknown; value_json?: string } {
    return typeof value === 'object' && value !== null && 'value_json' in value
  }

  async function saveConstantBlockValue(
    nodeId: string,
    payload: { dataType: ConstantValueType; jsonText: string; uploadFile: File | null; jsonUploadFile: File | null; dataframeFormat: DataFrameUploadFormat },
    options: { clearBlankJsonValue?: boolean } = {},
  ) {
    if (payload.dataType === 'file' || payload.dataType === 'pandas.DataFrame') {
      if (payload.uploadFile) {
        const result = await uploadConstantFile(nodeId, payload.uploadFile, payload.dataframeFormat)
        await renameNodeForUploadedConstant(nodeId, payload.uploadFile, payload.dataType)
        if (result.warning) {
          reportClientWarning(`constant-upload:${nodeId}:warning`, 'constant_upload_warning', result.warning, { nodeId })
        }
      }
      return
    }
    const resolvedValue = await resolveConstantEditorValue(payload)
    if (resolvedValue === undefined) {
      if (options.clearBlankJsonValue) {
        await clearConstantValue(nodeId)
      }
      return
    }
    await setConstantValue(
      nodeId,
      isConstantValuePayload(resolvedValue)
        ? resolvedValue
        : { value: resolvedValue },
    )
  }

  async function resolveConstantEditorValue(payload: { dataType: ConstantValueType; jsonText: string; uploadFile: File | null; jsonUploadFile: File | null; dataframeFormat: DataFrameUploadFormat }): Promise<{ value: unknown; value_json: string } | unknown | undefined> {
    if (payload.dataType === 'file' || payload.dataType === 'pandas.DataFrame') {
      return undefined
    }
    const uploadedJsonText = await readOptionalJsonUpload(payload.jsonUploadFile)
    const resolvedJsonText = (uploadedJsonText ?? payload.jsonText).trim()
    if (!resolvedJsonText) {
      return undefined
    }
    return buildConstantValuePayload(payload.dataType, resolvedJsonText)
  }

  async function attachConstantToInput(sourceNodeId: string, targetNodeId: string, targetPort: string) {
    if (!liveSnapshot) {
      return
    }
    const removeOperations = liveSnapshot.graph.edges
      .filter((edge) => edge.target_node === targetNodeId && edge.target_port === targetPort)
      .map((edge) => ({ type: 'remove_edge', edge_id: edge.id } satisfies GraphPatchOperation))
    const addOperation = { type: 'add_edge', source_node: sourceNodeId, source_port: 'value', target_node: targetNodeId, target_port: targetPort } satisfies GraphPatchOperation
    await mutateGraph([...removeOperations, addOperation])
  }

  async function handleCreateConstantBlock(payload: {
    dataType: ConstantValueType
    jsonText: string
    uploadFile: File | null
    jsonUploadFile: File | null
    dataframeFormat: DataFrameUploadFormat
  }) {
    if (!pendingBlockCreation || !projectId) {
      return
    }
    const { x, y, presetConstantType, connectToInput } = pendingBlockCreation
    setPendingBlockCreation(null)
    const nodeId = connectToInput ? nextAvailableConstantNodeId(connectToInput.portName) : nextAvailableNodeId('constant')
    const title = connectToInput
      ? `Constant ${connectToInput.portName}`
      : payload.uploadFile
        ? uploadedConstantTitle(payload.uploadFile, payload.dataType)
        : 'Constant'
    const initialValue = await resolveConstantEditorValue(payload)
    const layoutX = connectToInput ? x : snapToGrid(x - CONSTANT_NODE_WIDTH / 2)
    const layoutY = connectToInput ? y : snapToGrid(y - CONSTANT_NODE_HEIGHT / 2)
    const addOperation: GraphPatchOperation = {
      type: 'add_constant_node',
      node_id: nodeId,
      title,
      data_type: payload.dataType ?? presetConstantType ?? 'int',
      ...(initialValue === undefined
        ? {}
        : isConstantValuePayload(initialValue)
          ? initialValue
          : { value: initialValue }),
      x: layoutX,
      y: layoutY,
      w: CONSTANT_NODE_WIDTH,
      h: CONSTANT_NODE_HEIGHT,
    }
    const connectOperation: GraphPatchOperation | null = connectToInput
      ? { type: 'add_edge', source_node: nodeId, source_port: 'value', target_node: connectToInput.nodeId, target_port: connectToInput.portName }
      : null
    const success = await mutateGraph(connectOperation ? [addOperation, connectOperation] : [addOperation], {
      onSuccess: () => selectCreatedNodes([nodeId]),
    })
    if (!success) {
      return
    }
    if (payload.dataType === 'file' || payload.dataType === 'pandas.DataFrame') {
      try {
        await saveConstantBlockValue(nodeId, payload)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Constant upload failed.'
        reportClientError(`constant-upload:${nodeId}`, 'constant_upload_failed', message, { nodeId })
        throw error
      }
    }
    await refreshSnapshot()
  }

  function uploadedConstantTitle(file: File, dataType: ConstantValueType): string {
    return dataType === 'file' ? file.name : file.name.replace(/\.[^.]+$/, '') || file.name
  }

  async function renameNodeForUploadedConstant(nodeId: string, file: File, dataType: ConstantValueType) {
    const title = uploadedConstantTitle(file, dataType)
    if (liveSnapshot?.graph.nodes.find((entry) => entry.id === nodeId)?.title === title) {
      return
    }
    await mutateGraph([{ type: 'update_node_title', node_id: nodeId, title } satisfies GraphPatchOperation])
  }

  function handlePaletteDragStart(entry: PaletteEntry, position?: { x: number; y: number }) {
    setDraggedPaletteEntry(entry)
  }

  function handlePaletteDragEnd() {
    setDraggedPaletteEntry(null)
  }

  function handleBlockDrop(x: number, y: number) {
    if (!draggedPaletteEntry) {
      return
    }
    void openCreateBlockDialog(draggedPaletteEntry, { x, y })
    setDraggedPaletteEntry(null)
  }

  function handlePaletteViewportChange(nextViewport: { center: { x: number; y: number }; zoom: number }) {
    setPaletteViewport((current) => {
      if (
        current
        && Math.abs(current.center.x - nextViewport.center.x) < 0.5
        && Math.abs(current.center.y - nextViewport.center.y) < 0.5
        && Math.abs(current.zoom - nextViewport.zoom) < 0.001
      ) {
        return current
      }
      return nextViewport
    })
  }

  async function handleRunNode(nodeId: string, mode: 'run_stale' | 'run_all' | 'edit_run', scope: NotebookRunScope = 'node') {
    if (!projectId) {
      return
    }
    await clearNodeRuntimeNotices(nodeId)
    const initialAction = mode === 'edit_run'
      ? null
      : scope === 'ancestors'
        ? 'run_upstream'
        : null
    if (mode !== 'edit_run') {
      const plannedNodeIds = plannedNotebookIdsForRun(nodeId, scope, initialAction)
      const canStartRun = await ensureNoOpenEditorsForRun(plannedNodeIds)
      if (!canStartRun) {
        return
      }
    }
    try {
      const initialResponse = await runNode(nodeId, mode, initialAction, scope)
      let response = initialResponse
      if (initialResponse.requires_confirmation) {
        if (mode === 'edit_run') {
          reportClientError(
            `run:${nodeId}:${mode}`,
            'run_failed',
            `Edit runs do not support upstream refresh confirmation for ${nodeLabel(nodeId)}.`,
            { nodeId },
          )
          return
        }
        setConfirmationState({
          kind: 'run-upstream',
          nodeId,
          mode,
          scope,
          message: 'One or more notebooks in this run have stale or pending inputs. Refresh ancestor blocks first, or run on stale inputs?',
          useStaleDisabled: runResponseHasPendingInputs(initialResponse),
          useStaleDisabledReason: runResponseHasPendingInputs(initialResponse)
            ? 'One or more input artifacts are pending and must be refreshed.'
            : undefined,
        })
        return
      }
      if (typeof response.session_id === 'string') {
        upsertEditorSession({
          session_id: response.session_id,
          node_id: nodeId,
          run_id: '',
          url: typeof response.url === 'string' ? response.url : '',
          ready: false,
        })
        launchEditorTab(response.session_id, nodeId)
      } else if (response.status === 'failed') {
        if (!isManagedRunFailure(response)) {
          reportClientError(`run:${nodeId}:${mode}`, 'run_failed', formatRunFailureMessage(liveSnapshot, response, 'Run failed.'), { nodeId, details: response })
        }
      } else if (response.status === 'blocked') {
        reportClientWarning(
          `run-blocked:${nodeId}:${mode}`,
          'run_blocked',
          formatRunBlockedMessage(liveSnapshot, nodeId, response),
          { nodeId, details: response },
        )
      }
      await refreshSnapshotNow()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Run failed.'
      if (isEditorOpenConflict(message)) {
        const session = sessionsForNodeIds([nodeId])[0]
        reportClientWarning(
          `editor-open:${nodeId}`,
          'editor_already_open',
          `An editor is already open for ${nodeLabel(nodeId)}.`,
          {
            nodeId,
            details: session
              ? { session_id: session.session_id, session_url: session.url, ready: session.ready }
              : {},
          },
        )
        return
      }
      if (isFreezeConflict(message)) {
        reportClientWarning(`run-frozen:${nodeId}:${mode}`, 'frozen_block', message, { nodeId })
      } else {
        reportClientError(`run:${nodeId}:${mode}`, 'run_failed', message, { nodeId })
      }
    }
  }

  async function handleRunSelection(nodeIds: string[]) {
    if (!projectId || !nodeIds.length) {
      return
    }
    const plannedNodeIds = plannedNotebookIdsForSelectionRun(nodeIds)
    if (!plannedNodeIds.length) {
      return
    }
    const canStartRun = await ensureNoOpenEditorsForRun(plannedNodeIds)
    if (!canStartRun) {
      return
    }
    try {
      const initialResponse = await runSelection(nodeIds)
      if (initialResponse.requires_confirmation) {
        setConfirmationState({
          kind: 'run-upstream',
          nodeId: null,
          nodeIds,
          mode: 'run_stale',
          scope: 'node',
          message: 'One or more notebooks in this run have stale or pending inputs. Refresh ancestor blocks first, or run on stale inputs?',
          useStaleDisabled: runResponseHasPendingInputs(initialResponse),
          useStaleDisabledReason: runResponseHasPendingInputs(initialResponse)
            ? 'One or more input artifacts are pending and must be refreshed.'
            : undefined,
        })
        return
      }
      if (initialResponse.status === 'failed') {
        if (!isManagedRunFailure(initialResponse)) {
          reportClientError('run-selection', 'run_failed', formatRunFailureMessage(liveSnapshot, initialResponse, 'Run failed.'), { details: initialResponse })
        }
      } else if (initialResponse.status === 'blocked') {
        reportClientWarning('run-selection-blocked', 'run_blocked', formatRunBlockedMessage(liveSnapshot, null, initialResponse), { details: initialResponse })
      }
      await refreshSnapshotNow()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Run failed.'
      reportClientError('run-selection', 'run_failed', message)
    }
  }

  async function handleRunAll() {
    if (!projectId) {
      return
    }
    setConfirmationState({ kind: 'run-all' })
  }

  async function confirmRunNodeWithAction(
    nodeId: string,
    mode: 'run_stale' | 'run_all',
    scope: NotebookRunScope,
    action: 'run_upstream' | 'use_stale',
  ) {
    if (!projectId) {
      return
    }
    const plannedNodeIds = plannedNotebookIdsForRun(nodeId, scope, action)
    const canStartRun = await ensureNoOpenEditorsForRun(plannedNodeIds)
    if (!canStartRun) {
      return
    }
    try {
      const response = await runNode(nodeId, mode, action, scope)
      if (response.status === 'failed') {
        if (!isManagedRunFailure(response)) {
          reportClientError(`run:${nodeId}:${mode}`, 'run_failed', formatRunFailureMessage(liveSnapshot, response, 'Run failed.'), { nodeId, details: response })
        }
      } else if (response.status === 'blocked') {
        reportClientWarning(
          `run-blocked:${nodeId}:${mode}`,
          'run_blocked',
          formatRunBlockedMessage(liveSnapshot, nodeId, response),
          { nodeId, details: response },
        )
      }
      await refreshSnapshotNow()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Run failed.'
      reportClientError(`run:${nodeId}:${mode}`, 'run_failed', message, { nodeId })
    }
  }

  async function confirmRunSelectionWithAction(nodeIds: string[], action: 'run_upstream' | 'use_stale') {
    if (!projectId || !nodeIds.length) {
      return
    }
    const plannedNodeIds = plannedNotebookIdsForSelectionRun(nodeIds, action)
    const canStartRun = await ensureNoOpenEditorsForRun(plannedNodeIds)
    if (!canStartRun) {
      return
    }
    try {
      const response = await runSelection(nodeIds, action)
      if (response.status === 'failed') {
        if (!isManagedRunFailure(response)) {
          reportClientError('run-selection', 'run_failed', formatRunFailureMessage(liveSnapshot, response, 'Run failed.'), { details: response })
        }
      } else if (response.status === 'blocked') {
        reportClientWarning('run-selection-blocked', 'run_blocked', formatRunBlockedMessage(liveSnapshot, null, response), { details: response })
      }
      await refreshSnapshotNow()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Run failed.'
      reportClientError('run-selection', 'run_failed', message)
    }
  }

  async function confirmRunAll() {
    if (!projectId) {
      return
    }
    const canStartRun = await ensureNoOpenEditorsForRun(plannedNotebookIdsForRunAll())
    if (!canStartRun) {
      return
    }
    try {
      const response = await runAll()
      if (response.status === 'failed') {
        if (!isManagedRunFailure(response)) {
          reportClientError('run-all', 'run_queue_failed', formatRunFailureMessage(liveSnapshot, response, 'Run queue failed.'), { details: response })
        }
      }
      await refreshSnapshotNow()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Run queue failed.'
      reportClientError('run-all', 'run_queue_failed', message)
    }
  }

  async function handleCancelNodeRun(runId: string, nodeId: string) {
    try {
      await cancelNodeRun(runId, nodeId)
      await refreshSnapshotNow()
    } catch (err) {
      reportClientError(`cancel:${nodeId}`, 'cancel_failed', err instanceof Error ? err.message : 'Could not stop notebook.', { nodeId })
    }
  }

  function requestCancelExecution(node: NodeRecord) {
    const state = node.orchestrator_state
    if (state?.status !== 'running' && state?.status !== 'queued') return
    setConfirmationState({ kind: 'cancel-execution', nodeId: node.id, runId: state.run_id })
  }

  async function handleEdgeChanges(changes: EdgeChange[]) {
    const removedIds = changes.filter((change) => change.type === 'remove').map((change) => change.id)
    disconnectNotebookDraftEdges(removedIds)
    const removals = changes.filter((change): change is Extract<EdgeChange, { type: 'remove' }> => change.type === 'remove' && !notebookDrafts.some((draft) => draft.inputs.some((input) => draftEdgeId(draft.id, input.key) === change.id)))
    if (!removals.length) {
      return
    }
    const removedDashboardIds = removals
      .map((change) => dashboardPseudoEdgeNodes(change.id)?.dashboardId ?? null)
      .filter((dashboardId): dashboardId is string => dashboardId !== null)
    const preservedNodeIds = Array.from(new Set(removedDashboardIds))
    if (preservedNodeIds.length) {
      applySelection(preservedNodeIds, [], { openInspector: false })
    }
    const redo = {
      operations: removals.map((change) => ({ type: 'remove_edge', edge_id: change.id } satisfies GraphPatchOperation)),
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
    if (preservedNodeIds.length) {
      applySelection(preservedNodeIds, [], { openInspector: false })
    }
  }

  async function handleUpdateOrganizerPorts(
    node: NodeRecord,
    ports: Array<{ key: string; name: string; data_type: string }>,
  ) {
    const redo = {
      operations: [
        {
          type: 'update_organizer_ports',
          node_id: node.id,
          ports,
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  async function handleSaveOrganizerEdit(ports: Array<{ key: string; name: string; data_type: string }>) {
    if (!organizerNodeEdit || !liveSnapshot) {
      return
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === organizerNodeEdit.nodeId)
    if (!node || node.kind !== 'organizer') {
      return
    }
    await handleUpdateOrganizerPorts(node, ports)
    setOrganizerNodeEdit(null)
  }

  async function handleUpdateAreaStyle(
    node: NodeRecord,
    payload: { title: string; titlePosition: string; color: string; filled: boolean },
  ) {
    const redo = {
      operations: [
        { type: 'update_node_title', node_id: node.id, title: payload.title } satisfies GraphPatchOperation,
        {
          type: 'update_area_style',
          node_id: node.id,
          title_position: payload.titlePosition,
          color: payload.color,
          filled: payload.filled,
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  async function handleSaveAreaEdit(payload: { title: string; titlePosition: string; color: string; filled: boolean }) {
    if (!areaNodeEdit || !liveSnapshot) {
      return
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === areaNodeEdit.nodeId)
    if (!node || node.kind !== 'area') {
      return
    }
    await handleUpdateAreaStyle(node, payload)
    setAreaNodeEdit(null)
  }

  async function handleConnect(connection: Connection) {
    if (!connection.source || !connection.target || !connection.sourceHandle || !connection.targetHandle) {
      return
    }
    const draft = notebookDrafts.find((draft) => draft.id === connection.target)
    if (draft) {
      const edit = liveSnapshot && draftInputFromConnection(liveSnapshot, notebookDrafts, connection)
      if (edit) setNotebookDraftInputEdit(edit)
      else if (!draft.busy && connection.sourceHandle.startsWith('out:') && connection.targetHandle.startsWith('in:')) {
        const inputKey = connection.targetHandle.slice(3)
        const sourceNode = liveSnapshot?.graph.nodes.find((node) => node.id === connection.source)
        const sourcePort = sourceNode && outputsForNode(sourceNode).find((port) => port.name === connection.sourceHandle!.slice(4))
        const input = draft.inputs.find((input) => input.key === inputKey)
        if (sourcePort && input && (input.sourceNode !== connection.source || input.sourcePort !== sourcePort.name) && await approveConnections([{ source: sourcePort.data_type, target: input.dataType }], liveSnapshot?.type_catalog, confirmConditionalConnection)) {
          updateNotebookDraft(draft.id, { inputs: draft.inputs.map((item) => item.key === inputKey ? { ...item, sourceNode: connection.source, sourcePort: sourcePort.name } : item) })
        }
      }
      return
    }
    const dashboardLinkNodes = dashboardLinkConnectionNodes(connection)
    if (dashboardLinkNodes) {
      const dashboard = await ensureDashboardRecord(dashboardLinkNodes.dashboardId)
      const currentSourceNodeIds = dashboard.sources.map((source) => source.node_id)
      if (!currentSourceNodeIds.includes(dashboardLinkNodes.notebookId)) {
        await updateDashboardSources(dashboardLinkNodes.dashboardId, {
          title: dashboard.title,
          sourceNodeIds: [...currentSourceNodeIds, dashboardLinkNodes.notebookId],
        })
      }
      return
    }
    const sourceGhost = isOrganizerGhostHandle(connection.sourceHandle)
    const targetGhost = isOrganizerGhostHandle(connection.targetHandle)
    if (sourceGhost || targetGhost) {
      if (!liveSnapshot || sourceGhost === targetGhost) {
        return
      }
      const organizerNodeId = sourceGhost ? connection.source : connection.target
      const organizerNode = liveSnapshot.graph.nodes.find((node) => node.id === organizerNodeId)
      if (!organizerNode || organizerNode.kind !== 'organizer') {
        return
      }
      const oppositeNodeId = sourceGhost ? connection.target : connection.source
      const oppositeHandleId = sourceGhost ? connection.targetHandle : connection.sourceHandle
      const oppositeNode = liveSnapshot.graph.nodes.find((node) => node.id === oppositeNodeId)
      if (!oppositeNode) {
        return
      }
      const oppositePortName = oppositeHandleId.replace(/^out:|^in:/, '')
      const oppositePort = sourceGhost
        ? inputsForNode(oppositeNode).find((port) => port.name === oppositePortName)
        : outputsForNode(oppositeNode).find((port) => port.name === oppositePortName)
      if (!oppositePort) {
        return
      }
      const organizerPortKey = nextOrganizerPortKey(
        new Set((organizerNode.ui?.organizer_ports ?? []).map((port) => port.key)),
        oppositePort.name,
      )
      setPendingOrganizerConnection({
        organizerNodeId,
        insertIndex: organizerInsertIndexFromHandle(sourceGhost ? connection.sourceHandle : connection.targetHandle),
        dataType: oppositePort.data_type,
        portKey: organizerPortKey,
        suggestedName: oppositePort.label?.trim() || oppositePort.name,
        sourceNode: sourceGhost ? organizerNodeId : connection.source,
        sourcePort: sourceGhost ? '' : oppositePortName,
        targetNode: targetGhost ? organizerNodeId : connection.target,
        targetPort: targetGhost ? '' : oppositePortName,
      })
      return
    }
    const sourcePort = connection.sourceHandle.replace('out:', '')
    const targetPort = connection.targetHandle.replace('in:', '')
    const redo = {
      operations: [
        {
          type: 'add_edge',
          source_node: connection.source,
          source_port: sourcePort,
          target_node: connection.target,
          target_port: targetPort,
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  function updateNotebookDraft(draftId: string, patch: Partial<NotebookDraft>) {
    setNotebookDrafts((current) => current.map((draft) => draft.id === draftId && !draft.busy ? { ...draft, ...patch, nodeId: patch.nodeId === undefined ? draft.nodeId : normalizeNodeId(patch.nodeId), error: null } : draft))
  }

  function deleteNotebookDraft(draftId: string) {
    if (creatingNotebookDraftIds.current.has(draftId)) return
    setNotebookDrafts((current) => current.filter((draft) => draft.id !== draftId))
    setNotebookDraftInputEdit((current) => current?.draftId === draftId ? null : current)
    applySelection(selectedNodeIds.filter((nodeId) => nodeId !== draftId), selectedEdgeIds.filter((edgeId) => !edgeId.startsWith(`${draftId}:`)), { openInspector: false })
  }

  function disconnectNotebookDraftEdges(edgeIds: string[]) {
    if (!edgeIds.length) return
    setNotebookDrafts((current) => current.map((draft) => draft.busy ? draft : {
      ...draft,
      inputs: draft.inputs.map((input) => edgeIds.includes(draftEdgeId(draft.id, input.key)) ? { ...input, sourceNode: null, sourcePort: null } : input),
    }))
  }

  async function saveNotebookDraftInput(input: NotebookDraftInput) {
    if (!notebookDraftInputEdit) return
    const { draftId, insertIndex } = notebookDraftInputEdit
    const previous = notebookDrafts.find((draft) => draft.id === draftId)?.inputs.find((item) => item.key === input.key)
    if (input.sourceNode && input.sourcePort && (previous?.sourceNode !== input.sourceNode || previous?.sourcePort !== input.sourcePort || previous?.dataType !== input.dataType)) {
      const source = liveSnapshot?.graph.nodes.find((node) => node.id === input.sourceNode)
      const port = source && outputsForNode(source).find((port) => port.name === input.sourcePort)
      if (!port || !await approveConnections([{ source: port.data_type, target: input.dataType }], liveSnapshot?.type_catalog, confirmConditionalConnection)) return
    }
    setNotebookDrafts((current) => current.map((draft) => {
      if (draft.id !== draftId || draft.busy) return draft
      if (draft.inputs.some((item) => item.key !== input.key && item.name === input.name)) return draft
      const editing = draft.inputs.some((item) => item.key === input.key)
      const inputs = editing ? draft.inputs.map((item) => item.key === input.key ? input : item) : [...draft.inputs]
      if (!editing) inputs.splice(insertIndex, 0, input)
      return { ...draft, inputs, error: null }
    }))
    setNotebookDraftInputEdit(null)
  }

  async function createNotebookDraft(draftId: string) {
    const draft = notebookDrafts.find((draft) => draft.id === draftId)
    if (!draft || !liveSnapshot || creatingNotebookDraftIds.current.has(draftId)) return
    creatingNotebookDraftIds.current.add(draftId)
    setNotebookDrafts((current) => current.map((draft) => draft.id === draftId ? { ...draft, busy: true, error: null } : draft))
    try {
      const operations = notebookDraftOperations(draft, liveSnapshot)
      const success = await mutateGraph(operations, {
        connectionsConfirmed: true,
        history: simpleHistoryEntryForPlan(liveSnapshot, { operations }),
        onSuccess: () => {
          setNotebookDrafts((current) => current.filter((draft) => draft.id !== draftId))
          selectCreatedNodes([draft.nodeId])
        },
      })
      if (!success) throw new Error('Could not create the notebook. Your draft is still available; try again.')
    } catch (error) {
      setNotebookDrafts((current) => current.map((draft) => draft.id === draftId ? { ...draft, error: error instanceof Error ? error.message : 'Notebook creation failed.' } : draft))
    } finally {
      creatingNotebookDraftIds.current.delete(draftId)
      setNotebookDrafts((current) => current.map((draft) => draft.id === draftId ? { ...draft, busy: false } : draft))
    }
  }

  async function handleConfirmCreateOrganizerLane(payload: { name: string }) {
    if (!pendingOrganizerConnection || !liveSnapshot) {
      return
    }
    const pending = pendingOrganizerConnection
    setPendingOrganizerConnection(null)
    const organizerNode = liveSnapshot.graph.nodes.find((node) => node.id === pending.organizerNodeId)
    if (!organizerNode) {
      return
    }
    const currentPorts = (organizerNode.ui?.organizer_ports ?? []).map((port) => ({ ...port }))
    const nextPort = {
      key: pending.portKey,
      name: payload.name,
      data_type: pending.dataType,
    }
    const nextPorts = currentPorts.map((port) => ({ ...port }))
    nextPorts.splice(pending.insertIndex, 0, nextPort)
    const redo = {
      operations: [
        {
          type: 'update_organizer_ports',
          node_id: pending.organizerNodeId,
          ports: nextPorts,
        } satisfies GraphPatchOperation,
        {
          type: 'add_edge',
          source_node: pending.sourceNode,
          source_port: pending.sourcePort || nextPort.key,
          target_node: pending.targetNode,
          target_port: pending.targetPort || nextPort.key,
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  async function handleCreateCheckpoint() {
    if (!projectId) {
      return
    }
    await createCheckpoint()
    await refreshSnapshot()
  }

  async function handleRestoreCheckpoint(checkpointId: string) {
    if (!projectId) {
      return
    }
    if (!window.confirm(`Restore checkpoint ${checkpointId}?`)) {
      return
    }
    await restoreCheckpoint(checkpointId)
    graphMutationQueueRef.current = []
    graphMutationInFlightRef.current = []
    graphMutationFlushScheduledRef.current = false
    graphMutationProcessorRef.current = null
    setOptimisticGraphState(null)
    applySelection([], [], { openInspector: false })
    setArtifactNodeId(null)
    setShowProjectInfo(false)
    setGraphHistoryPast([])
    setGraphHistoryFuture([])
    await refreshSnapshot()
  }

  async function handleNodesMove(nodes: Array<{ nodeId: string; x: number; y: number }>) {
    if (!liveSnapshot) {
      return
    }
    for (const { nodeId, x, y } of nodes) {
      if (notebookDrafts.some((draft) => draft.id === nodeId)) updateNotebookDraft(nodeId, { x: snapToGrid(x), y: snapToGrid(y) })
    }
    const operations = nodes.filter(({ nodeId }) => !notebookDrafts.some((draft) => draft.id === nodeId)).flatMap(({ nodeId, x, y }) => {
      const nextX = Math.round(x / 20) * 20
      const nextY = Math.round(y / 20) * 20
      const currentLayout = liveSnapshot.graph.layout.find((entry) => entry.node_id === nodeId)
      if (currentLayout && currentLayout.x === nextX && currentLayout.y === nextY) {
        return []
      }
      return [{
        type: 'update_node_layout',
        node_id: nodeId,
        x: nextX,
        y: nextY,
      } satisfies GraphPatchOperation]
    })
    if (!operations.length) {
      return
    }
    const redo = { operations }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  async function handleNodeResize(nodeId: string, x: number, y: number, w: number, h: number) {
    const redo = {
      operations: [
        {
          type: 'update_node_layout',
          node_id: nodeId,
          x: Math.round(x / 20) * 20,
          y: Math.round(y / 20) * 20,
          w: Math.max(80, Math.round(w / 20) * 20),
          h: Math.max(80, Math.round(h / 20) * 20),
        } satisfies GraphPatchOperation,
      ],
    }
    await mutateGraph(redo.operations, { history: liveSnapshot ? simpleHistoryEntryForPlan(liveSnapshot, redo) : null })
  }

  async function handleRenameNode(currentNodeId: string, payload: { nodeId: string; title: string }) {
    if (!liveSnapshot) {
      return
    }
    const node = liveSnapshot.graph.nodes.find((entry) => entry.id === currentNodeId)
    if (!node) {
      return
    }
    const nextNodeId = normalizeNodeId(payload.nodeId)
    const nextTitle = payload.title.trim()
    if (!nextNodeId || !nextTitle) {
      return
    }
    const renameChangesId = nextNodeId !== currentNodeId
    const titleChanged = nextTitle !== node.title
    if (!renameChangesId && !titleChanged) {
      return
    }
    const keepInspectorOpen = rightPanelMode === 'inspector' && inspectedNode?.id === currentNodeId
      && (inspectorOpen || explicitInspectorNodeId === currentNodeId)
    const redo = renameChangesId
      ? {
          operations: [
            {
              type: 'rename_node',
              node_id: currentNodeId,
              new_node_id: nextNodeId,
              title: nextTitle,
            } satisfies GraphPatchOperation,
          ],
        }
      : {
          operations: [
            {
              type: 'update_node_title',
              node_id: currentNodeId,
              title: nextTitle,
            } satisfies GraphPatchOperation,
          ],
        }
    const success = await mutateGraph(redo.operations, {
      history: simpleHistoryEntryForPlan(liveSnapshot, redo),
      onSuccess: () => {
        selectSingleNode(nextNodeId)
        if (keepInspectorOpen) {
          if (node.kind !== 'notebook') setExplicitInspectorNodeId(nextNodeId)
          setInspectorOpen(true)
          setRightPanelMode('inspector')
        }
        setArtifactNodeId((current) => current === currentNodeId ? nextNodeId : current)
        const session = sessionsForNodeIds([currentNodeId])[0]
        if (session) {
          removeEditorSession(session.session_id)
        }
        setNodeActionMenu(null)
        setPortActionMenu(null)
      },
    })
    if (success && node.kind === 'notebook') {
      return
    }
  }

  function handleNodesDelete(nodes: Node[]) {
    requestDeleteSelection(nodes.map((node) => node.id), [])
  }

  function openConstantNodeEdit(nodeId: string) {
    const node = liveSnapshot?.graph.nodes.find((entry) => entry.id === nodeId)
    const dataType = supportedConstantDataType(node?.ui?.data_type)
    if (!node || node.kind !== 'constant' || dataType === null) {
      return
    }
    if (node.ui?.frozen) {
      reportClientWarning(
        `edit-frozen:${nodeId}`,
        'frozen_block',
        freezeBlockMessage([node]),
        { nodeId },
      )
      return
    }
    const inspector = constantInspectorText(nodeId, node.ui?.artifact_name ?? 'value')
    selectSingleNode(nodeId)
    setConstantNodeEdit({
      nodeId,
      dataType,
      initialJsonValue: inspector.editorText ?? '',
      initialJsonTooLarge: !inspector.editorText && inspector.text.length > 0,
      frozen: Boolean(node.ui?.frozen),
    })
  }

  function openOrganizerNodeEdit(nodeId: string) {
    const node = liveSnapshot?.graph.nodes.find((entry) => entry.id === nodeId)
    if (!node || node.kind !== 'organizer') {
      return
    }
    selectSingleNode(nodeId)
    setOrganizerNodeEdit({
      nodeId,
      title: node.title,
      ports: (node.ui?.organizer_ports ?? []).map((port) => ({ ...port })),
      frozen: Boolean(node.ui?.frozen),
    })
  }

  async function saveNote(content: NoteContent) {
    if (!noteEditor || !liveSnapshot) return
    const operation: GraphPatchOperation = 'node' in noteEditor
      ? { type: 'update_note_node', node_id: noteEditor.node.id, ...content }
      : {
        type: 'add_note_node', node_id: nextAvailableNodeId('note'), title: 'Note', ...content,
        x: snapToGrid(noteEditor.x - NOTE_SIZE / 2), y: snapToGrid(noteEditor.y - NOTE_SIZE / 2),
        w: NOTE_SIZE, h: NOTE_SIZE,
      }
    await mutateGraph([operation], {
      history: simpleHistoryEntryForPlan(liveSnapshot, { operations: [operation] }),
      onSuccess: () => {
        setNoteEditor(null)
        if (operation.type === 'add_note_node') selectCreatedNodes([operation.node_id])
      },
    })
  }

  function openAnnotationEdit(nodeId: string) {
    const node = liveSnapshot?.graph.nodes.find((entry) => entry.id === nodeId)
    if (node?.kind === 'note') {
      selectSingleNode(nodeId)
      setNoteEditor({ node })
      return
    }
    if (!node || node.kind !== 'area') {
      return
    }
    const settings = areaSettings(node)
    selectSingleNode(nodeId)
    setAreaNodeEdit({
      nodeId,
      title: node.title,
      titlePosition: settings.titlePosition,
      color: settings.color,
      filled: settings.filled,
    })
  }

  function handleDeleteNodeAction(nodeId: string) {
    requestDeleteSelection([nodeId], [], { createCheckpoint: true })
  }

  async function handleDismissNotice(notice: AppNotice) {
    setHoveredNoticeNodeId((current) => current === notice.node_id ? null : current)
    if (notice.origin === 'client' || !projectId) {
      dismissClientNotice(notice.issue_id)
      return
    }
    setDismissedNoticeIds((current) => new Set(current).add(notice.issue_id))
    try {
      await dismissNotice(notice.issue_id)
      await refreshSnapshot()
      setDismissedNoticeIds((current) => {
        const next = new Set(current)
        next.delete(notice.issue_id)
        return next
      })
    } catch (error) {
      setDismissedNoticeIds((current) => {
        const next = new Set(current)
        next.delete(notice.issue_id)
        return next
      })
      reportClientError('notice-dismiss', 'notice_dismiss_failed', error instanceof Error ? error.message : 'Notice dismissal failed.')
    }
  }

  function centerOnNode(nodeId: string) {
    selectSingleNode(nodeId)
    setNoticeFocusRequest({ nodeId, token: Date.now() })
  }

  async function clearNodeRuntimeNotices(nodeId: string) {
    setHoveredNoticeNodeId((current) => current === nodeId ? null : current)
    setClientNotices((current) => current.filter((notice) => {
      return !(notice.node_id === nodeId && (notice.code === 'run_failed' || notice.code === 'run_warning'))
    }))
    if (!liveSnapshot || !projectId) {
      return
    }
    const persistedNotices = liveSnapshot.notices.filter((notice) => {
      return notice.node_id === nodeId && (notice.code === 'run_failed' || notice.code === 'run_warning')
    })
    if (!persistedNotices.length) {
      return
    }
    try {
      await Promise.all(persistedNotices.map((notice) => dismissNotice(notice.issue_id)))
      await refreshSnapshot()
    } catch {
      // A stale runtime notice should not block the next run or editor open.
    }
  }

  async function handleOpenEditorNotice(notice: AppNotice) {
    const details = editorSessionDetails(notice.details)
    if (!details) {
      return
    }
    window.open(details.session_url, '_blank', 'noopener,noreferrer')
  }

  async function handleKillEditorNotice(notice: AppNotice) {
    if (!projectId) {
      return
    }
    const details = editorSessionDetails(notice.details)
    if (!details) {
      return
    }
    await stopSession(details.session_id)
    removeEditorSession(details.session_id)
    dismissClientNotice(notice.issue_id)
    await refreshSnapshot()
  }

  async function handleOpenEditor(nodeId: string) {
    if (isNodeQueuedForExecution(nodeId)) {
      reportEditorBlockedByExecution(nodeId)
      return
    }
    await handleRunNode(nodeId, 'edit_run')
  }

  async function handleKillEditor(nodeId: string) {
    if (!projectId) {
      return
    }
    const session = sessionsForNodeIds([nodeId])[0]
    if (!session) {
      return
    }
    await stopSession(session.session_id)
    removeEditorSession(session.session_id)
    await refreshSnapshot()
  }

  async function handleCopySelection() {
    const clipboard = await clipboardGraphForSelection(selectedNodeIds)
    if (!clipboard) {
      return
    }
    setClipboardGraph(clipboard)
    setPasteSequence(0)
  }

  async function handlePasteClipboard() {
    if (!clipboardGraph || !liveSnapshot) {
      return
    }
    const existingIds = new Set(liveSnapshot.graph.nodes.map((node) => node.id))
    const nodeIdMap = new Map<string, string>()
    const nextNodeIds: string[] = []
    const offset = 40 * (pasteSequence + 1)
    const nodeOperations: GraphPatchOperation[] = []
    const edgeOperations: GraphPatchOperation[] = []

    for (const item of clipboardGraph.nodes) {
      const nextNodeId = uniqueCopiedNodeId(item.node.id, existingIds)
      existingIds.add(nextNodeId)
      nodeIdMap.set(item.node.id, nextNodeId)
      nextNodeIds.push(nextNodeId)
      const nextLayout: LayoutRecord = {
        ...item.layout,
        node_id: nextNodeId,
        x: snapToGrid(item.layout.x + offset),
        y: snapToGrid(item.layout.y + offset),
      }
      const nextTitle = copiedTitle(item.node.title)
      if (item.node.kind === 'notebook') {
        nodeOperations.push(notebookAddOperationForNode(item.node, nextLayout, item.sourceText, nextNodeId, nextTitle))
      } else if (item.node.kind === 'constant') {
        nodeOperations.push(constantAddOperationForNode(item.node, nextLayout, nextNodeId, nextTitle, item.constantValue))
      } else if (item.node.kind === 'organizer') {
        nodeOperations.push(organizerAddOperationForNode(item.node, nextLayout, nextNodeId, nextTitle))
      } else if (item.node.kind === 'area') {
        nodeOperations.push(areaAddOperationForNode(item.node, nextLayout, nextNodeId, nextTitle))
      } else if (item.node.kind === 'note') {
        nodeOperations.push(noteAddOperationForNode(item.node, nextLayout, nextNodeId, nextTitle))
      } else if (item.node.kind === 'dashboard') {
        nodeOperations.push(dashboardAddOperationForNode(item.node, nextLayout, nextNodeId, nextTitle))
      } else {
        throw new Error(`Unsupported node kind: ${item.node.kind}`)
      }
    }

    for (const edge of clipboardGraph.edges) {
      const sourceNode = nodeIdMap.get(edge.source_node)
      const targetNode = nodeIdMap.get(edge.target_node)
      if (!sourceNode || !targetNode) {
        continue
      }
      edgeOperations.push({
        type: 'add_edge',
        source_node: sourceNode,
        source_port: edge.source_port,
        target_node: targetNode,
        target_port: edge.target_port,
      })
    }

    const redo = { operations: nodeOperations, followUpOperations: edgeOperations }
    const history = simpleHistoryEntryForPlan(liveSnapshot, redo)
    const commitPasteSuccess = () => {
      applySelection(nextNodeIds, [], { openInspector: nextNodeIds.length === 1 })
      setPasteSequence((current) => current + 1)
      if (history) {
        setGraphHistoryPast((current) => [...current, history].slice(-GRAPH_HISTORY_LIMIT))
        setGraphHistoryFuture([])
      }
    }

    const nodesAdded = await mutateGraph(nodeOperations)
    if (!nodesAdded) {
      return
    }
    const success = edgeOperations.length
      ? await mutateGraph(edgeOperations, { onSuccess: commitPasteSuccess })
      : true
    if (!success) {
      if (nextNodeIds.length) {
        await mutateGraph(nextNodeIds.map((nextNodeId) => ({ type: 'delete_node', node_id: nextNodeId })))
      }
      return
    }
    if (!edgeOperations.length) {
      commitPasteSuccess()
    }
    // The graph patch response omits artifact heads; refresh so pasted constant values render immediately.
    await refreshSnapshot()
  }

  async function handleUndo() {
    const entry = graphHistoryPast[graphHistoryPast.length - 1]
    if (!entry) {
      return
    }
    let success = false
    if (entry.deletion?.length) {
      try {
        for (const deletion of entry.deletion) {
          const response = await restoreGraphTombstone(deletion.tombstone_id)
          const committed = currentCommittedSnapshot()
          if (committed) {
            setSnapshotData(queryClient, committed, (current) => applyGraphPatchResponse(current, response))
          }
        }
        scheduleSnapshotRefresh()
        success = true
      } catch (err) {
        reportClientError('graph-history', 'history_restore_failed', err instanceof Error ? err.message : 'Undo failed.')
        await refreshSnapshot()
      }
    } else {
      success = await mutateGraph(expandMutationPlan(entry.undo), { connectionsConfirmed: true })
    }
    if (!success) {
      return
    }
    setGraphHistoryPast((current) => current.slice(0, -1))
    setGraphHistoryFuture((current) => [entry, ...current])
    applySelection([], [], { openInspector: false })
  }

  async function handleRedo() {
    const entry = graphHistoryFuture[0]
    if (!entry) {
      return
    }
    let success = false
    let nextEntry = entry
    if (entry.deletion?.length) {
      try {
        const nextDeletion = []
        for (const deletion of entry.deletion) {
          const response = await redoGraphTombstone(deletion.tombstone_id, deletion.incarnation_id)
          const mutation = response.tombstone_mutations?.[0]
          if (mutation) {
            nextDeletion.push(mutation)
          }
          const committed = currentCommittedSnapshot()
          if (committed) {
            const nodeId = mutation?.node_id ?? deletion.node_id
            setSnapshotData(queryClient, committed, (current) => applyGraphPatchResponse(current, response, [{ type: 'delete_node', node_id: nodeId }]))
          }
        }
        scheduleSnapshotRefresh()
        nextEntry = { ...entry, deletion: nextDeletion }
        success = true
      } catch (err) {
        reportClientError('graph-history', 'history_redo_failed', err instanceof Error ? err.message : 'Redo failed.')
        await refreshSnapshot()
      }
    } else {
      success = await mutateGraph(expandMutationPlan(entry.redo), { connectionsConfirmed: true })
    }
    if (!success) {
      return
    }
    setGraphHistoryFuture((current) => current.slice(1))
    setGraphHistoryPast((current) => [...current, nextEntry].slice(-GRAPH_HISTORY_LIMIT))
    applySelection([], [], { openInspector: false })
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isEditableTarget(event.target)) {
        return
      }
      const key = event.key.toLowerCase()
      const selection = window.getSelection()
      const hasHighlightedText = Boolean(selection && !selection.isCollapsed && selection.toString())
      if ((key === 'backspace' || key === 'delete') && (selectedNodeIds.length > 0 || selectedEdgeIds.length > 0)) {
        event.preventDefault()
        requestDeleteSelection(selectedNodeIds, selectedEdgeIds)
        return
      }
      const primaryModifier = event.metaKey || event.ctrlKey
      if (!primaryModifier) {
        return
      }
      if (key === 'c' && selectedNodeIds.length > 0 && !hasHighlightedText) {
        event.preventDefault()
        void handleCopySelection()
        return
      }
      if (key === 'v' && clipboardGraph) {
        event.preventDefault()
        void handlePasteClipboard()
        return
      }
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        void handleUndo()
        return
      }
      if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault()
        void handleRedo()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [clipboardGraph, graphHistoryFuture, graphHistoryPast, liveSnapshot, notebookDrafts, projectId, selectedEdgeIds, selectedNodeIds])

  const counts = liveSnapshot ? globalArtifactCounts(liveSnapshot) : { ready: 0, stale: 0, pending: 0 }
  const assetCounts = liveSnapshot
    ? liveSnapshot.graph.nodes.reduce(
      (totals, node) => {
        const nodeCounts = node.ui?.asset_counts
        if (!nodeCounts) return totals
        totals.pending += nodeCounts.pending
        totals.stale += nodeCounts.stale
        totals.ready += nodeCounts.ready
        return totals
      },
      { ready: 0, stale: 0, pending: 0 },
    )
    : { ready: 0, stale: 0, pending: 0 }
  const artifactsAreReady = counts.pending === 0 && counts.stale === 0
  const assetsAreReady = assetCounts.pending === 0 && assetCounts.stale === 0
  const executingNodes = liveSnapshot?.graph.nodes.filter(node => node.orchestrator_state?.status === 'running') ?? []
  const queuedNodes = liveSnapshot?.graph.nodes.filter(node => node.orchestrator_state?.status === 'queued') ?? []
  const hasScheduledWork = executingNodes.length + queuedNodes.length > 0
  const cancelTarget = confirmationState?.kind === 'cancel-execution'
    ? [...executingNodes, ...queuedNodes].find(node => node.id === confirmationState.nodeId && node.orchestrator_state?.run_id === confirmationState.runId)
    : null
  const removingFromQueue = cancelTarget?.orchestrator_state?.status === 'queued'
  const serverNowMs = serverClock.serverNowMs
  const clientNowAnchorMs = serverClock.clientAnchorMs

  if (loadingSession) {
    return (
      <SessionLoadingScreen
        sessionId={loadingSession.sessionId}
        nodeId={loadingSession.nodeId}
        onCancel={() => {
          const url = new URL(window.location.href)
          url.search = ''
          window.history.replaceState({}, '', url.toString())
        }}
      />
    )
  }

  if (savedDashboardId) {
    return (
      <Suspense fallback={<PageLoadFallback title="Loading dashboard" message="Preparing dashboard assets and panels." />}>
        <DashboardPage
          dashboardId={savedDashboardId}
          projectTitle={snapshot?.project.title ?? null}
        />
      </Suspense>
    )
  }

  if (notebookAssetsNodeId) {
    const notebookNode = snapshot?.graph.nodes.find((node) => node.id === notebookAssetsNodeId) ?? null
    return (
      <Suspense fallback={<PageLoadFallback title="Loading notebook assets" message="Preparing notebook asset viewers." />}>
        <NotebookAssetsPage
          nodeId={notebookAssetsNodeId}
          nodeTitle={notebookNode?.title ?? null}
          projectTitle={snapshot?.project.title ?? null}
          existingNodeIds={snapshot?.graph.nodes.map((node) => node.id) ?? []}
          onOpenDashboard={(dashboardId) => {
            navigateToPath(dashboardUrl(dashboardId))
          }}
        />
      </Suspense>
    )
  }

  return (
    <div className="app-shell">
      <div className="canvas-underlay" />
      <div className="floating-actions floating-panel">
        <div className="topbar-actions">
          <div className="topbar-status-summaries">
            <button
              type="button"
              className={`node-status-summary ${artifactsAreReady ? 'is-ready' : 'needs-attention'}`}
              onClick={() => {
                setArtifactNodeId(null)
                setArtifactExplorerOpen(true)
              }}
              disabled={!projectId}
            >
              <span className="node-status-summary-label">Artifacts</span>
              <ArtifactCounts counts={counts} segmented />
            </button>
            <button
              type="button"
              className={`node-status-summary ${assetsAreReady ? 'is-ready' : 'needs-attention'}`}
              onClick={() => {
                window.open(dashboardUrl(FAVORITES_DASHBOARD_ID), '_blank', 'noopener,noreferrer')
              }}
              disabled={!projectId}
            >
              <span className="node-status-summary-label">Assets</span>
              <ArtifactCounts counts={assetCounts} segmented />
            </button>
          </div>
          <div className="topbar-icon-actions">
            <button className="topbar-control" onClick={() => void handleUndo()} disabled={!graphHistoryPast.length} aria-label="Undo" title="Undo"><Undo /></button>
            <button className="topbar-control" onClick={() => void handleRedo()} disabled={!graphHistoryFuture.length} aria-label="Redo" title="Redo"><Redo /></button>
            <button className="topbar-control" onClick={() => setShowProjectInfo(true)} disabled={!projectId} aria-label="Project info" title="Project info"><Info /></button>
            <div className="pipeline-controls">
              <button className={`topbar-control ${hasScheduledWork ? 'active-pipeline' : 'play-action'}`} onClick={handleRunAll} disabled={!projectId} aria-label="Run pipeline" title="Run pipeline"><Play /></button>
              <ExecutionQueue running={executingNodes} queued={queuedNodes} clockOffsetMs={serverNowMs - clientNowAnchorMs}
                onHover={setHoveredNoticeNodeId} onCenter={centerOnNode} onCancel={requestCancelExecution} />
            </div>
          </div>
        </div>
      </div>

      <section className="workspace-grid">
        <aside className={`sidebar left floating-panel ${templatesCollapsed ? 'collapsed' : ''}`}>
          <div className="panel template-sidebar">
            {templatesCollapsed ? <button
              className="block-rail-toggle"
              ref={paletteToggleRef}
              onClick={(event) => {
                setTemplatesCollapsed(false)
                if (event.detail === 0) requestAnimationFrame(() => paletteSearchRef.current?.focus())
              }}
              aria-label="Open Blocks panel"
              title="Open Blocks panel"
              aria-expanded={false}
            >
              <Plus width={32} height={32} />
            </button> : <div className="template-sidebar-inner" onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              setTemplatesCollapsed(true)
              requestAnimationFrame(() => paletteToggleRef.current?.focus())
            }}>
              <div className="panel-header-row">
                <h2>New block/pipeline</h2>
              </div>
              <input
                ref={paletteSearchRef}
                value={paletteSearch}
                onChange={(event) => setPaletteSearch(event.target.value)}
                placeholder="Search"
                aria-label="Search"
              />
              <BlockPalette
                entries={paletteEntries}
                groupTemplatesByProvider={groupTemplatesByProvider}
                searchActive={paletteSearch.trim().length > 0}
                onCreate={handleCreateFromPalette}
                onInspectEntry={(entry) => setPaletteInfoEntry(entry)}
                onDragStart={handlePaletteDragStart}
                onDragEnd={handlePaletteDragEnd}
                previewScale={paletteViewport?.zoom ?? 1}
              />
              <label className="toggle-row toggle-switch-row">
                <input
                  type="checkbox"
                  checked={showHiddenTemplates}
                  onChange={(event) => setShowHiddenTemplates(event.target.checked)}
                />
                <span className="toggle-switch" aria-hidden="true"><span /></span>
                <span>Show hidden templates</span>
              </label>
            </div>}
          </div>
        </aside>

        <main className="canvas-panel">
          {liveSnapshot ? (
            <GraphCanvas
              snapshot={canvasSnapshot!}
              notebookDrafts={notebookDrafts}
              onUpdateNotebookDraft={updateNotebookDraft}
              onCreateNotebookDraft={(draftId) => void createNotebookDraft(draftId)}
              onDeleteNotebookDraft={deleteNotebookDraft}
              serverNowMs={serverNowMs}
              serverNowClientAnchorMs={clientNowAnchorMs}
              selectedNodeIds={selectedNodeIds}
              selectedEdgeIds={selectedEdgeIds}
              onConnect={handleConnect}
              onEdgesChange={handleEdgeChanges}
                onSelectionChange={(nodeIds, edgeIds, options) => {
                  const pending = pendingClickSelectionRef.current
                  if (pending) {
                    if (selectionMatches(nodeIds, pending.nodeIds) && selectionMatches(edgeIds, pending.edgeIds)) {
                      pendingClickSelectionRef.current = null
                      applySelection(nodeIds, edgeIds, { openInspector: options?.additive ? false : undefined })
                      return
                    }
                    return
                  }
                  applySelection(nodeIds, edgeIds, { openInspector: options?.additive ? false : undefined })
                }}
                onNodeSelect={handleNodeSelection}
                onEdgeSelect={handleEdgeSelection}
                onNodeContextMenu={(nodeId, position) => {
                  if (notebookDrafts.some((draft) => draft.id === nodeId)) return
                  const menuNode = liveSnapshot.graph.nodes.find((node) => node.id === nodeId)
                  if (menuNode?.kind === 'notebook') {
                    void preloadNotebookAssetCount(nodeId)
                  }
                  const menuNodeIds = selectedNodeIds.includes(nodeId) && selectedNodeIds.length + selectedEdgeIds.length > 1
                    ? selectedNodeIds
                    : [nodeId]
                  openSelectedNodeActionMenu(position, menuNodeIds)
                }}
                onSelectionContextMenu={(position) => {
                  openSelectedNodeActionMenu(position)
                }}
              onPortContextMenu={(nodeId, portName, side, position) => {
                  const clamped = clampContextMenuPosition(position)
                  setNodeActionMenu(null)
                  setPortActionMenu({ nodeId, portName, side, x: clamped.x, y: clamped.y })
                }}
              onEditConstantNode={openConstantNodeEdit}
              onEditOrganizerNode={openOrganizerNodeEdit}
              onEditAnnotation={openAnnotationEdit}
              activeEditorNodeIds={activeEditorNodeIds}
              onOpenEditor={(nodeId) => void handleOpenEditor(nodeId)}
              onOpenDashboard={(nodeId, options) => {
                if (options?.newTab) {
                  window.open(dashboardUrl(nodeId), '_blank', 'noopener,noreferrer')
                  return
                }
                navigateToPath(dashboardUrl(nodeId))
              }}
              onKillEditor={(nodeId) => void handleKillEditor(nodeId)}
              onRunNode={handleRunNode}
              onCancelExecution={requestCancelExecution}
               onOpenArtifacts={(nodeId) => {
                 setArtifactNodeId(nodeId)
                 setArtifactExplorerOpen(true)
               }}
                onOpenAssets={(nodeId) => {
                  setExplicitInspectorNodeId(null)
                  selectSingleNode(nodeId, { openInspector: false })
                  setRightPanelMode('assets')
                }}
              onCanvasInteract={() => setTemplatesCollapsed(true)}
                onCanvasClear={() => {
                  setExplicitInspectorNodeId(null)
                  applySelection([], [], { openInspector: false })
                  setNodeActionMenu(null)
                  setPortActionMenu(null)
                }}
                onNodesMove={handleNodesMove}
              onNodeResize={handleNodeResize}
              onNodesDelete={handleNodesDelete}
              draggedBlock={draggedPaletteEntry ? { title: draggedPaletteEntry.title, kind: draggedPaletteEntry.kind } : null}
               onBlockDrop={handleBlockDrop}
                onViewportChange={handlePaletteViewportChange}
                dashboardPseudoLinks={dashboardPseudoLinks}
                selectedDashboardId={selectedDashboardId}
                selectedDashboardSourceNodeIds={selectedDashboard?.sources.map((source) => source.node_id) ?? []}
                onToggleDashboardSource={(nodeId) => void handleToggleDashboardSource(nodeId)}
                nodeNoticeSeverityById={nodeNoticeSeverityById}
                hoveredNoticeNodeId={hoveredNoticeNodeId}
                focusedNotice={noticeFocusRequest}
                focusedOutputPort={sourcePortFocus}
              />
          ) : (
            <div className="empty-state">
              <h2>No project open</h2>
              <p>Open an existing BulletJournal project or initialize a new one to start editing the graph.</p>
            </div>
          )}
        </main>

        <aside id="right-side-panel" className={`sidebar right floating-panel ${rightPanelMode === 'assets' ? 'assets-viewer' : ''} ${rightPanelMode === 'assets' || inspectedNode && (inspectorOpen || explicitInspectorNodeId !== null) ? 'open' : 'closed'}`}>
          <div className={`panel inspector-panel ${rightPanelMode === 'assets' ? 'assets-viewer-panel' : ''} ${rightPanelMode === 'assets' || inspectedNode && (inspectorOpen || explicitInspectorNodeId !== null) ? 'open' : 'closed'}`}>
            {rightPanelMode === 'assets' ? (
              <>
                <header className="assets-side-panel-header">
                  <h2>Asset explorer</h2>
                  <button
                    type="button"
                    className="ghost-button modal-close-button"
                    aria-label="Close Asset explorer"
                    onClick={() => {
                      setExplicitInspectorNodeId(null)
                      setRightPanelMode(null)
                      setInspectorOpen(false)
                    }}
                  >
                    <X width={18} height={18} />
                  </button>
                </header>
                <div className="assets-side-panel-content">
                  {selectedNode?.kind === 'notebook' ? <NotebookAssetPanels nodeId={selectedNode.id} /> : <div className="assets-empty-state"><p>Click on a notebook to view its assets</p></div>}
                </div>
              </>
            ) : inspectedNode && (inspectorOpen || explicitInspectorNodeId !== null) ? (
              <NodeInspector
                snapshot={liveSnapshot as ProjectSnapshot}
                node={inspectedNode}
                serverNowMs={serverNowMs}
                serverNowClientAnchorMs={clientNowAnchorMs}
                nodeActions={nodeActionsForNode(inspectedNode)}
                assetCounts={notebookAssetCountsByNodeId[inspectedNode.id] ?? { pending: 0, stale: 0, ready: 0 }}
                existingNodeIds={existingNodeIds.filter((nodeId) => nodeId !== inspectedNode.id)}
                onRenameNode={handleRenameNode}
                nodeIdEditDisabledReason={inspectedNode.kind === 'notebook'
                  ? activeEditorNodeIds.includes(inspectedNode.id)
                    ? 'Close the open editor before changing this notebook ID.'
                    : inspectedNode.orchestrator_state?.status === 'running'
                      ? 'Wait for this running notebook to finish before changing its ID.'
                    : inspectedNode.orchestrator_state?.status === 'queued'
                      ? 'Wait for this queued notebook to start or finish before changing its ID.'
                      : null
                  : null}
              />
            ) : null}
          </div>
        </aside>
      </section>

      {nodeActionMenu && nodeActionMenuNode.length > 0 ? (
        <div
          ref={nodeActionMenuRef}
          className="node-action-menu"
          style={{ left: nodeActionMenu.x, top: nodeActionMenu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          {nodeActionMenu.grouped ? (
            <div className="context-menu-label">
              {nodeActionMenuNode.length} selected block{nodeActionMenuNode.length === 1 ? '' : 's'}
            </div>
          ) : nodeActionMenuNode.length > 1 ? (
            <div className="context-menu-label">
              {nodeActionMenuNode.length} selected blocks
            </div>
          ) : primaryNodeActionMenuNode ? (
            <div className="context-menu-label">
              block: {primaryNodeActionMenuNode.id}
            </div>
          ) : null}
          <ActionButtons
            actions={nodeActionsForMenu(nodeActionMenuNode.map((node) => node.id), { dismissMenu: () => setNodeActionMenu(null) })}
            itemClassName="secondary menu-item"
          />
        </div>
      ) : null}

      {portActionMenu && portActionMenuNode ? (
        <div ref={portActionMenuRef} className="node-action-menu" style={{ left: portActionMenu.x, top: portActionMenu.y }} onClick={(event) => event.stopPropagation()}>
          <div className="context-menu-label">
            {portActionMenu.side} port: {portActionMenuNode.id}/{portActionMenu.portName}
            <br />
            {portActionArtifact
              ? `artifact: ${portActionArtifact.nodeId}/${portActionArtifact.artifactName}`
              : 'artifact: not connected'}
          </div>
          {portActionMenu.side === 'input' ? (
            <button
              className="secondary menu-item"
              disabled={portActionEdgeIds.length > 0 || supportedConstantDataType(inputsForNode(portActionMenuNode).find((port) => port.name === portActionMenu.portName)?.data_type) === null}
              onClick={() => {
                if (portActionEdgeIds.length > 0) {
                  return
                }
                const dataType = supportedConstantDataType(inputsForNode(portActionMenuNode).find((port) => port.name === portActionMenu.portName)?.data_type)
                const placement = constantPlacementForInput(portActionMenuNode.id, portActionMenu.portName)
                if (!dataType || !placement) {
                  return
                }
                setPortActionMenu(null)
                setPendingBlockCreation({
                  entry: { key: 'constant', title: 'Constant', kind: 'constant' },
                  x: placement.x,
                  y: placement.y,
                  presetConstantType: dataType,
                  connectToInput: { nodeId: portActionMenuNode.id, portName: portActionMenu.portName },
                })
              }}
            >
              Set constant
            </button>
          ) : null}
          {portActionMenu.side === 'input' ? (
            <button
              className="secondary menu-item"
              disabled={!portActionSourcePath}
              onClick={() => {
                if (!portActionSourcePath) return
                setPortActionMenu(null)
                setExplicitInspectorNodeId(null)
                applySelection([], portActionSourcePath.edgeIds, { openInspector: false })
                setSourcePortFocus((current) => ({ nodeId: portActionSourcePath.nodeId, portName: portActionSourcePath.portName, token: (current?.token ?? 0) + 1 }))
              }}
            >
              Go to source
            </button>
          ) : null}
          {portActionMenu.side === 'output' && portActionMenuNode.kind !== 'constant' ? (
            <>
              <button
                className="secondary menu-item"
                disabled={!portActionArtifact || !portActionHead || portActionHead.current_version_id === null || portActionHead.state === 'stale' || Boolean(portActionMutationBlockedReason)}
                title={portActionMutationBlockedReason}
                onClick={() => {
                  if (!portActionArtifact) {
                    return
                  }
                  setPortActionMenu(null)
                  void handleSetArtifactStateAction(portActionArtifact.nodeId, portActionArtifact.artifactName, 'stale')
                }}
              >
                Mark stale
              </button>
              <button
                className="secondary menu-item"
                disabled={
                  !portActionArtifact
                  || !portActionHead
                  || portActionHead.current_version_id === null
                  || portActionHead.state === 'ready'
                  || !nodeInputsAreReady(portActionMenuNode)
                  || Boolean(portActionMutationBlockedReason)
                }
                title={portActionMutationBlockedReason}
                onClick={() => {
                  if (!portActionArtifact) {
                    return
                  }
                  setPortActionMenu(null)
                  setConfirmationState({
                    kind: 'artifact-state',
                    nodeId: portActionArtifact.nodeId,
                    artifactName: portActionArtifact.artifactName,
                    state: 'ready',
                    title: 'Mark output ready?',
                    message: `This bypasses consistency checks for ${portActionArtifact.nodeId}/${portActionArtifact.artifactName}.`,
                  })
                }}
              >
                Mark ready
              </button>
            </>
          ) : null}
          <button
            className="secondary menu-item"
            disabled={!portActionEdgeIds.length || Boolean(portDisconnectBlockedReason)}
            title={portDisconnectBlockedReason}
            onClick={() => void handleDisconnectPort(portActionMenu)}
          >
            Disconnect all
          </button>
        </div>
      ) : null}

      {artifactExplorerOpen ? (
        <Modal title={artifactNode ? `${artifactNode.title} artifacts` : 'Artifact explorer'} onClose={() => setArtifactExplorerOpen(false)} contentClassName="artifact-explorer-modal">
          <div className="artifact-explorer-shell">
            <div className="artifact-explorer-toolbar">
              <label className="artifact-explorer-search">
                <input value={artifactFilter} onChange={(event) => setArtifactFilter(event.target.value)} placeholder="Search by node or artifact name" />
              </label>
              <div className="artifact-explorer-actions">
                <span className="artifact-explorer-columns-label">Columns</span>
                <div className="artifact-explorer-display-toggle" aria-label="Artifact display mode">
                  {[1, 2, 3].map((columns) => (
                    <button
                      key={columns}
                      className={artifactExplorerColumns === columns ? 'active' : ''}
                      onClick={() => setArtifactExplorerColumns(columns as 1 | 2 | 3)}
                      aria-label={`${columns} column${columns === 1 ? '' : 's'}`}
                      title={`${columns} column${columns === 1 ? '' : 's'}`}
                    >
                      {columns}
                    </button>
                  ))}
                </div>
                {artifactNodeId ? <button className="secondary" onClick={() => setArtifactNodeId(null)}>All artifacts</button> : null}
              </div>
              </div>
              {artifactList.length ? (
                <div className={`artifact-grid artifact-explorer-grid columns-${artifactExplorerColumns}`}>
                  {Array.from({ length: artifactExplorerColumns }, (_, columnIndex) => (
                    <div key={columnIndex} className="artifact-explorer-column">
                      {artifactList.filter((_, artifactIndex) => artifactIndex % artifactExplorerColumns === columnIndex).map((artifact) => (
                        <ArtifactCard key={`${artifact.node_id}/${artifact.artifact_name}`} artifact={artifact} typeCatalog={liveSnapshot?.type_catalog} />
                      ))}
                    </div>
                  ))}
                </div>
            ) : (
              <div className="artifact-empty-state">
                <h4>No artifacts found</h4>
                <p className="muted-copy">Try another search or switch back to all artifacts.</p>
              </div>
            )}
          </div>
        </Modal>
      ) : null}

      {paletteInfoEntry ? (
        <Modal title={paletteInfoTemplate?.title ?? paletteInfoEntry.title} onClose={() => setPaletteInfoEntry(null)} contentClassName="template-info-dialog-card">
          <div className="template-info-stack">
            {paletteInfoEntry.kind === 'pipeline' ? (
              <>
                {paletteInfoTemplate?.documentation ? (
                  <SimpleMarkdown text={paletteInfoTemplate.documentation} />
                ) : (
                  <p className="template-info-empty"><em>No documentation available.</em></p>
                )}
                <section className="template-reference-section">
                  <h4>Referenced templates</h4>
                  {paletteInfoPipelineReferences.length ? (
                    <ul className="template-reference-bullets">
                      {paletteInfoPipelineReferences.map((reference) => (
                        <li key={reference.ref}>
                          {reference.title} (<code>{reference.ref}</code>)
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="template-info-empty"><em>No referenced templates.</em></p>
                  )}
                </section>
              </>
            ) : paletteInfoEntry.kind === 'template' ? (
              paletteInfoTemplate?.documentation ? (
                <SimpleMarkdown text={paletteInfoTemplate.documentation} />
              ) : (
                <p className="template-info-empty"><em>No documentation available.</em></p>
              )
            ) : (
              <p className="template-info-copy">{paletteInfoEntry.description}</p>
            )}
          </div>
        </Modal>
      ) : null}

      {pendingPipelineCreation && liveSnapshot ? (
        <CreatePipelineDialog
          pipelineLabel={pendingPipelineCreation.entry.title}
          existingIds={existingNodeIds}
          templateNodeIds={pipelineTemplateNodeIds(pendingPipelineCreation.template)}
          suggestedSuffix={pendingPipelineCreation.suggestedSuffix}
          requireSuffix={pendingPipelineCreation.requireSuffix}
          onClose={() => setPendingPipelineCreation(null)}
          onCreate={handleConfirmCreatePipeline}
        />
      ) : null}

      {pendingOrganizerConnection ? (
        <CreateOrganizerPortDialog
          suggestedName={pendingOrganizerConnection.suggestedName}
          existingNames={liveSnapshot?.graph.nodes.find((node) => node.id === pendingOrganizerConnection.organizerNodeId)?.ui?.organizer_ports?.map((port) => port.name) ?? []}
          onClose={() => setPendingOrganizerConnection(null)}
          onCreate={handleConfirmCreateOrganizerLane}
        />
      ) : null}

      {notebookDraftInputEdit && notebookDrafts.some((draft) => draft.id === notebookDraftInputEdit.draftId && !draft.busy) ? (
        <NotebookInputDialog
          key={notebookDraftInputEdit.input.key}
          input={notebookDraftInputEdit.input}
          typeCatalog={liveSnapshot?.type_catalog}
          existingIds={notebookDrafts.find((draft) => draft.id === notebookDraftInputEdit.draftId)!.inputs.filter((input) => input.key !== notebookDraftInputEdit.input.key).map((input) => input.name)}
          onClose={() => setNotebookDraftInputEdit(null)}
          onSave={saveNotebookDraftInput}
        />
      ) : null}

      {noteEditor && <EditNoteDialog
        creating={!('node' in noteEditor)}
        initial={noteContent('node' in noteEditor ? noteEditor.node : undefined)}
        onClose={() => setNoteEditor(null)}
        onSave={saveNote}
      />}

      {pendingAreaCreation ? (
        <EditAreaDialog
          title="Create Area"
          initialTitle=""
          initialTitlePosition="top-left"
          initialColor="blue"
          initialFilled={true}
          submitLabel="Create area"
          allowUnchangedSubmit
          onClose={() => setPendingAreaCreation(null)}
          onSave={handleConfirmCreateArea}
        />
      ) : null}

      {pendingBlockCreation && liveSnapshot && blockCreateMode(pendingBlockCreation.entry) === 'constant' ? (
        <EditConstantDialog
          initialDataType={pendingBlockCreation.presetConstantType ?? 'int'}
          allowTypeChange={!pendingBlockCreation.connectToInput}
          onClose={() => setPendingBlockCreation(null)}
          onSave={handleCreateConstantBlock}
        />
      ) : null}

      {constantNodeEdit ? (
        <EditConstantDialog
          mode="edit"
          initialDataType={constantNodeEdit.dataType}
          allowTypeChange={false}
          initialJsonValue={constantNodeEdit.initialJsonValue}
          initialJsonTooLarge={constantNodeEdit.initialJsonTooLarge}
          uploadDisabledMessage={constantNodeEdit.frozen ? 'This block is frozen. Unfreeze it before editing the value.' : null}
          onClose={() => setConstantNodeEdit(null)}
          onSave={async (payload) => {
            const editing = constantNodeEdit
            if (!editing || !projectId) {
              return
            }
            try {
              await saveConstantBlockValue(editing.nodeId, payload, { clearBlankJsonValue: true })
            } catch (error) {
              const message = error instanceof Error ? error.message : 'Constant upload failed.'
              reportClientError(`constant-upload:${editing.nodeId}`, 'constant_upload_failed', message, { nodeId: editing.nodeId })
              throw error
            }
            await refreshSnapshot()
            setConstantNodeEdit(null)
          }}
        />
      ) : null}

      {organizerNodeEdit ? (
        <EditOrganizerDialog
          title={`Edit ${organizerNodeEdit.title}`}
          initialPorts={organizerNodeEdit.ports}
          saveDisabledMessage={organizerNodeEdit.frozen ? 'This block is frozen. Unfreeze it before editing lanes.' : null}
          onClose={() => setOrganizerNodeEdit(null)}
          onSave={handleSaveOrganizerEdit}
        />
      ) : null}

      {areaNodeEdit ? (
        <EditAreaDialog
          title={`Edit ${areaNodeEdit.title || 'Area'}`}
          initialTitle={areaNodeEdit.title}
          initialTitlePosition={areaNodeEdit.titlePosition}
          initialColor={areaNodeEdit.color}
          initialFilled={areaNodeEdit.filled}
          onClose={() => setAreaNodeEdit(null)}
          onSave={handleSaveAreaEdit}
        />
      ) : null}

      {pendingBlockCreation && liveSnapshot && blockCreateMode(pendingBlockCreation.entry) === 'notebook' ? (
        <CreateNotebookDialog
          blockLabel={pendingBlockCreation.entry.title}
          dialogTitle={pendingBlockCreation.entry.kind === 'empty' ? 'New notebook' : undefined}
          suggestedTitle={pendingBlockCreation.entry.kind === 'empty' ? 'New notebook' : pendingBlockCreation.entry.title}
          suggestedNodeId={pendingBlockCreation.entry.kind === 'empty' ? nextAvailableNodeId('new_notebook') : undefined}
          submitLabel={pendingBlockCreation.entry.kind === 'empty' ? 'Continue' : undefined}
          existingIds={existingNodeIds}
          onClose={() => setPendingBlockCreation(null)}
          onCreate={handleConfirmCreateBlock}
        />
      ) : null}

      {showProjectInfo && liveSnapshot ? (
        <Modal title="Project info" onClose={() => setShowProjectInfo(false)} contentClassName="project-info-dialog-card">
          <div className="project-info-content">
            <section className="project-info-section">
              <h4>Overview</h4>
              <dl className="project-info-details">
                <div className="project-info-location"><dt>Project ID</dt><dd>{liveSnapshot.project.project_id}</dd></div>
                <div className="project-info-location"><dt>Project root</dt><dd>{liveSnapshot.project.project_root}</dd></div>
                <div><dt>Graph version</dt><dd>{liveSnapshot.graph.meta.graph_version}</dd></div>
                <div><dt>Last updated</dt><dd>{formatTimestamp(liveSnapshot.graph.meta.updated_at)}</dd></div>
                <div><dt>Latest run</dt><dd>{liveSnapshot.runs[0]?.status ?? 'None'}</dd></div>
              </dl>
            </section>
            <section className="project-info-section">
              <h4>Editor settings</h4>
              <label className="panel-header-row">
                <span>Theme</span>
                <select value={themeMode} onChange={(event) => setThemeMode(event.target.value as ThemeMode)}>
                  <option value="system">Same as system</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
            </section>
            <section className="project-info-section">
              <div className="panel-header-row">
                <h4>Checkpoints <span className="project-info-count">{liveSnapshot.checkpoints.length}</span></h4>
                <button className="secondary" onClick={handleCreateCheckpoint}>Create checkpoint</button>
              </div>
              {liveSnapshot.checkpoints.length ? (
                <div className="checkpoint-list">
                  {liveSnapshot.checkpoints.map((checkpoint) => (
                    <div key={checkpoint.checkpoint_id} className="checkpoint-row">
                      <div>
                        <strong>{checkpoint.checkpoint_id}</strong>
                        <span>{formatTimestamp(checkpoint.created_at)}</span>
                      </div>
                      <button className="secondary" onClick={() => handleRestoreCheckpoint(checkpoint.checkpoint_id)}>Restore</button>
                    </div>
                  ))}
                </div>
              ) : <p className="muted-copy">No checkpoints yet.</p>}
            </section>
          </div>
        </Modal>
      ) : null}

      {confirmationState?.kind === 'conditional-connection' ? (
        <ConfirmDialog
          title="Confirm conditional connection"
          message={confirmationState.message}
          confirmLabel="Create connection"
          onClose={() => {
            confirmationState.resolve(false)
            setConfirmationState(null)
          }}
          onConfirm={() => {
            confirmationState.resolve(true)
            setConfirmationState(null)
          }}
        />
      ) : null}

      {cancelTarget && confirmationState?.kind === 'cancel-execution' && (
        <ConfirmDialog
          title={removingFromQueue ? `Remove ${cancelTarget.title} from the queue?` : `Stop ${cancelTarget.title}?`}
          message="This cancels the notebook for every run sharing this execution."
          confirmLabel={removingFromQueue ? 'Remove' : 'Stop'}
          cancelLabel="Keep execution"
          confirmTone="danger"
          onClose={() => setConfirmationState(null)}
          onConfirm={() => {
            setConfirmationState(null)
            void handleCancelNodeRun(confirmationState.runId, confirmationState.nodeId)
          }}
        />
      )}

      {confirmationState?.kind === 'run-all' ? (
        <ConfirmDialog
          title="Run all notebooks"
          message="Run all pending and stale notebooks in dependency order?"
          confirmLabel="Run all"
          onClose={() => setConfirmationState(null)}
          onConfirm={() => {
            setConfirmationState(null)
            void confirmRunAll()
          }}
        />
      ) : null}

      {confirmationState?.kind === 'run-upstream' ? (
        <ConfirmDialog
          title="Refresh ancestor blocks?"
          message={confirmationState.message}
          confirmLabel="Refresh ancestors"
          confirmTone="success"
          alternateLabel="Run on stale inputs"
          alternateTone={confirmationState.useStaleDisabled ? 'default' : 'warning'}
          alternateDisabled={confirmationState.useStaleDisabled}
          alternateHelpText={confirmationState.useStaleDisabledReason}
          cancelLabel="Cancel"
          cancelTone="default"
          onClose={() => setConfirmationState(null)}
          onAlternate={() => {
            const pending = confirmationState
            setConfirmationState(null)
            if (pending.nodeIds?.length) {
              void confirmRunSelectionWithAction(pending.nodeIds, 'use_stale')
              return
            }
            if (pending.nodeId) {
              void confirmRunNodeWithAction(pending.nodeId, pending.mode, pending.scope, 'use_stale')
            }
          }}
          onConfirm={() => {
            const pending = confirmationState
            setConfirmationState(null)
            if (pending.nodeIds?.length) {
              void confirmRunSelectionWithAction(pending.nodeIds, 'run_upstream')
              return
            }
            if (pending.nodeId) {
              void confirmRunNodeWithAction(pending.nodeId, pending.mode, pending.scope, 'run_upstream')
            }
          }}
        />
      ) : null}

      {confirmationState?.kind === 'delete-nodes' ? (
        <ConfirmDialog
          title={confirmationState.title}
          message={confirmationState.message}
          confirmLabel="Delete"
          tone="danger"
          onClose={() => setConfirmationState(null)}
          onConfirm={() => {
            const pending = confirmationState
            setConfirmationState(null)
            void (async () => {
              if (pending.createCheckpoint) {
                await createCheckpoint()
              }
              await handleDeleteSelection(pending.nodeIds, pending.edgeIds)
            })()
          }}
        />
      ) : null}

      {confirmationState?.kind === 'node-outputs-state' ? (
        <ConfirmDialog
          title={confirmationState.title}
          message={confirmationState.message}
          confirmLabel={confirmationState.state === 'ready' ? 'Mark ready' : 'Confirm'}
          tone={confirmationState.state === 'ready' ? 'danger' : 'default'}
          onClose={() => setConfirmationState(null)}
          onConfirm={() => {
            const pending = confirmationState
            setConfirmationState(null)
            void handleSetNodeOutputsStateForNodes(
              pending.nodeIds,
              pending.state,
              pending.onlyCurrentState,
            )
          }}
        />
      ) : null}

      {confirmationState?.kind === 'artifact-state' ? (
        <ConfirmDialog
          title={confirmationState.title}
          message={confirmationState.message}
          confirmLabel={confirmationState.state === 'ready' ? 'Mark ready' : 'Confirm'}
          tone={confirmationState.state === 'ready' ? 'danger' : 'default'}
          onClose={() => setConfirmationState(null)}
          onConfirm={() => {
            const pending = confirmationState
            setConfirmationState(null)
            void handleSetArtifactStateAction(
              pending.nodeId,
              pending.artifactName,
              pending.state,
            )
          }}
        />
      ) : null}

      {confirmationState?.kind === 'node-frozen' ? (
        <ConfirmDialog
          title={confirmationState.title}
          message={confirmationState.message}
          confirmLabel={confirmationState.frozen ? 'Freeze' : 'Unfreeze'}
          alternateLabel={!confirmationState.frozen && confirmationState.ancestorNodeIds.length ? 'Unfreeze ancestors too' : undefined}
          onClose={() => setConfirmationState(null)}
          onAlternate={() => {
            const pending = confirmationState
            setConfirmationState(null)
            void handleSetNodesFrozen([...pending.nodeIds, ...pending.ancestorNodeIds], pending.frozen)
          }}
          onConfirm={() => {
            const pending = confirmationState
            setConfirmationState(null)
            void handleSetNodesFrozen(pending.nodeIds, pending.frozen)
          }}
        />
      ) : null}

      <NoticeOverlay
        notices={overlayNotices}
        onDismiss={(notice) => void handleDismissNotice(notice)}
        onFocusNotice={notice => { if (notice.node_id) centerOnNode(notice.node_id) }}
        onHoverNoticeNode={setHoveredNoticeNodeId}
        onOpenEditor={(notice) => void handleOpenEditorNotice(notice)}
        onKillEditor={(notice) => void handleKillEditorNotice(notice)}
      />
    </div>
  )
}

function resolveNotebookAssetsNodeId(pathname: string): string | null {
  const basePath = appBasePath()
  const relativePath = basePath && pathname.startsWith(`${basePath}/`)
    ? pathname.slice(basePath.length)
    : pathname === basePath
      ? '/'
      : pathname
  const match = relativePath.match(/^\/notebooks\/([^/]+)\/assets\/?$/)
  if (!match) {
    return null
  }
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function resolveDashboardPageId(pathname: string): string | null {
  const basePath = appBasePath()
  const relativePath = basePath && pathname.startsWith(`${basePath}/`)
    ? pathname.slice(basePath.length)
    : pathname === basePath
      ? '/'
      : pathname
  const match = relativePath.match(/^\/dashboards\/([^/]+)\/?$/)
  if (!match) {
    return null
  }
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function launchEditorTab(sessionId: string, nodeId: string) {
  const params = new URLSearchParams({
    session_id: sessionId,
    node_id: nodeId,
  })
  window.open(appUrl(`/?${params.toString()}`), '_blank', 'noopener,noreferrer')
}

export default App
