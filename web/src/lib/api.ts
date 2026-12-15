import type { ConstantUploadProgress, DataFrameUploadFormat } from '../appTypes'
import type {
  AssetPrepareResponse,
  AssetRecord,
  DashboardRecord,
  ExecutionLogSummary,
  GraphPatchResponse,
  GraphPatchOperation,
  ProjectSnapshot,
  SessionRecord,
} from './types'

declare global {
  interface Window {
    __BULLETJOURNAL_BASE_PATH__?: string
  }
}

export class ApiError<T = unknown> extends Error {
  status: number
  payload: T | null

  constructor(message: string, status: number, payload: T | null = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.payload = payload
  }
}

export function appBasePath(): string {
  const value = window.__BULLETJOURNAL_BASE_PATH__ || ''
  if (!value || value === '/') {
    return ''
  }
  return value.endsWith('/') ? value.slice(0, -1) : value
}

export function appUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${appBasePath()}${normalizedPath}`
}

export function executionLogDownloadUrl(nodeId: string, stream: 'stdout' | 'stderr'): string {
  return appUrl(`/api/v1/nodes/${encodeURIComponent(nodeId)}/execution-logs/${stream}/download`)
}

export async function getExecutionLog(nodeId: string, stream: 'stdout' | 'stderr'): Promise<ExecutionLogSummary> {
  const response = await request<ExecutionLogSummary & { node_id: string; stream: string }>(
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/execution-logs/${stream}`,
  )
  return {
    text: response.text,
    truncated: response.truncated,
    size_bytes: response.size_bytes,
  }
}

export async function getExecutionLogs(nodeId: string): Promise<{ stdout: ExecutionLogSummary | null; stderr: ExecutionLogSummary | null }> {
  const response = await request<{ node_id: string; stdout: ExecutionLogSummary | null; stderr: ExecutionLogSummary | null }>(
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/execution-logs`,
  )
  return {
    stdout: response.stdout,
    stderr: response.stderr,
  }
}

export function notebookDownloadUrl(nodeId: string): string {
  return appUrl(`/api/v1/nodes/${encodeURIComponent(nodeId)}/notebook/download`)
}

export function notebookAssetsUrl(nodeId: string): string {
  return appUrl(`/notebooks/${encodeURIComponent(nodeId)}/assets`)
}

export function dashboardUrl(dashboardId: string): string {
  return appUrl(`/dashboards/${encodeURIComponent(dashboardId)}`)
}

export const FAVORITES_DASHBOARD_ID = '@favorites'

export async function downloadNotebookSource(nodeId: string): Promise<string> {
  const response = await fetch(notebookDownloadUrl(nodeId))
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `HTTP ${response.status}`)
  }
  return response.text()
}

export async function getConstantValue(nodeId: string): Promise<unknown> {
  const response = await request<{ value: unknown }>(`/api/v1/constants/${encodeURIComponent(nodeId)}/value`)
  return response.value
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(appUrl(url), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  if (!response.ok) {
    const text = await response.text()
    let detail = text
    let payload: unknown = null
    try {
      const parsed = JSON.parse(text)
      payload = parsed
      detail = formatErrorDetail(parsed.detail ?? parsed)
    } catch {
      // keep text
    }
    throw new ApiError(detail || `HTTP ${response.status}`, response.status, payload)
  }
  return response.json() as Promise<T>
}

function formatErrorDetail(detail: unknown): string {
  if (typeof detail === 'string') {
    return formatRunQueueBlockedDetail(detail) ?? detail
  }
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        if (typeof item === 'string') {
          return item
        }
        if (item && typeof item === 'object') {
          const message = 'msg' in item && typeof item.msg === 'string' ? item.msg : JSON.stringify(item)
          const location = Array.isArray((item as { loc?: unknown }).loc)
            ? (item as { loc: unknown[] }).loc.join('.')
            : null
          return location ? `${location}: ${message}` : message
        }
        return String(item)
      })
      .join('\n')
  }
  if (detail && typeof detail === 'object') {
    return JSON.stringify(detail)
  }
  return String(detail)
}

function formatRunQueueBlockedDetail(detail: string): string | null {
  const prefix = 'Run queue is blocked by missing required inputs:'
  if (!detail.startsWith(prefix)) {
    return null
  }
  const payloadText = detail.slice(prefix.length).trim()
  if (!payloadText) {
    return 'Run queue is blocked by missing required inputs.'
  }
  try {
    const payload = JSON.parse(payloadText) as { blocked_nodes?: unknown }
    const blockedNodes = Array.isArray(payload.blocked_nodes) ? payload.blocked_nodes : []
    if (!blockedNodes.length) {
      return 'Run queue is blocked by missing required inputs.'
    }
    const lines = ['Run queue is blocked by missing required inputs:']
    for (const blockedNode of blockedNodes) {
      if (!blockedNode || typeof blockedNode !== 'object') {
        continue
      }
      const record = blockedNode as { node_id?: unknown; blocked_inputs?: unknown }
      const nodeId = typeof record.node_id === 'string' && record.node_id.trim() ? record.node_id : 'unknown node'
      const blockedInputs = Array.isArray(record.blocked_inputs) ? record.blocked_inputs : []
      if (!blockedInputs.length) {
        lines.push(`- \`${nodeId}\` is blocked.`)
        continue
      }
      const inputSummaries = blockedInputs
        .map((blockedInput) => {
          if (!blockedInput || typeof blockedInput !== 'object') {
            return null
          }
          const inputRecord = blockedInput as { name?: unknown; source?: unknown; state?: unknown }
          const name = typeof inputRecord.name === 'string' && inputRecord.name.trim() ? inputRecord.name : 'unknown input'
          const source = typeof inputRecord.source === 'string' && inputRecord.source.trim()
            ? ` from \`${inputRecord.source}\``
            : ''
          const state = typeof inputRecord.state === 'string' && inputRecord.state.trim()
            ? inputRecord.state
            : 'missing'
          return `\`${name}\`${source} is ${state}`
        })
        .filter((summary): summary is string => summary !== null)
      if (!inputSummaries.length) {
        lines.push(`- \`${nodeId}\` is blocked.`)
        continue
      }
      lines.push(`- \`${nodeId}\`: ${inputSummaries.join(', ')}`)
    }
    return lines.join('\n')
  } catch {
    return null
  }
}

export async function currentProject(): Promise<ProjectSnapshot> {
  return request('/api/v1/project/snapshot')
}

export async function getSnapshot(): Promise<ProjectSnapshot> {
  return request('/api/v1/project/snapshot')
}

export async function patchGraph(graphVersion: number, operations: GraphPatchOperation[], requestId = crypto.randomUUID()): Promise<GraphPatchResponse> {
  return request('/api/v1/graph', {
    method: 'PATCH',
    body: JSON.stringify({ graph_version: graphVersion, operations, request_id: requestId }),
  })
}

export async function restoreGraphTombstone(tombstoneId: string): Promise<GraphPatchResponse> {
  return request(`/api/v1/graph/tombstones/${tombstoneId}/restore`, {
    method: 'POST', body: JSON.stringify({ request_id: crypto.randomUUID() }),
  })
}

export async function redoGraphTombstone(tombstoneId: string, incarnationId: string): Promise<GraphPatchResponse> {
  return request(`/api/v1/graph/tombstones/${tombstoneId}/redo`, {
    method: 'POST', body: JSON.stringify({ request_id: crypto.randomUUID(), incarnation_id: incarnationId }),
  })
}

export async function dismissNotice(issueId: string) {
  return request<Record<string, unknown>>(`/api/v1/notices/${issueId}/dismiss`, {
    method: 'POST',
  })
}

export async function runNode(nodeId: string, mode: string, action: string | null = null, scope: string = 'node') {
  return request<Record<string, unknown>>(`/api/v1/nodes/${nodeId}/run`, {
    method: 'POST',
    body: JSON.stringify({ mode, action, scope }),
  })
}

export async function runAll() {
  return request<Record<string, unknown>>('/api/v1/runs/run-all', {
    method: 'POST',
    body: JSON.stringify({ mode: 'run_stale' }),
  })
}

export async function runSelection(nodeIds: string[], action: string | null = null) {
  return request<Record<string, unknown>>('/api/v1/runs/run-selection', {
    method: 'POST',
    body: JSON.stringify({ mode: 'run_stale', node_ids: nodeIds, action }),
  })
}

export async function cancelNodeRun(runId: string, nodeId: string) {
  return request<Record<string, unknown>>(`/api/v1/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/cancel`, {
    method: 'POST',
  })
}

export async function createCheckpoint() {
  return request<Record<string, unknown>>('/api/v1/checkpoints', {
    method: 'POST',
  })
}

export async function restoreCheckpoint(checkpointId: string) {
  return request<Record<string, unknown>>(`/api/v1/checkpoints/${checkpointId}/restore`, {
    method: 'POST',
  })
}

export async function uploadFile(nodeId: string, file: File) {
  const response = await fetch(appUrl(`/api/v1/file-inputs/${nodeId}/upload`), {
    method: 'POST',
    headers: {
      'X-Filename': file.name,
      'Content-Type': file.type || 'application/octet-stream',
    },
    body: await file.arrayBuffer(),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text)
  }
  return response.json() as Promise<Record<string, unknown>>
}

export function uploadConstantFile(
  nodeId: string,
  file: File,
  dataframeFormat: DataFrameUploadFormat,
  onProgress: (progress: ConstantUploadProgress) => void,
): Promise<{ warning?: string }> {
  const query = new URLSearchParams({ filename: file.name, dataframe_format: dataframeFormat })
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const started = performance.now()
    function reportProgress(loaded: number, complete = false) {
      const elapsed = (performance.now() - started) / 1000
      onProgress({ loaded, total: file.size, bytesPerSecond: elapsed > 0 ? loaded / elapsed : 0, complete })
    }
    xhr.upload.onprogress = (event) => reportProgress(event.loaded)
    xhr.upload.onload = () => reportProgress(file.size, true)
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(errorMessageFromResponse(xhr.responseText, xhr.status)))
        return
      }
      try {
        resolve(JSON.parse(xhr.responseText))
      } catch {
        reject(new Error('Invalid response from the Constant upload.'))
      }
    }
    xhr.onerror = () => reject(new Error('Network error during Constant upload.'))
    xhr.onabort = () => reject(new Error('Constant upload was interrupted.'))
    xhr.open('POST', appUrl(`/api/v1/constants/${encodeURIComponent(nodeId)}/upload?${query}`))
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    reportProgress(0)
    xhr.send(file)
  })
}

function errorMessageFromResponse(text: string, status: number): string {
  try {
    const payload = JSON.parse(text)
    return formatErrorDetail(payload.detail ?? payload) || `HTTP ${status}`
  } catch {
    return text || `HTTP ${status}`
  }
}

export async function setConstantValue(nodeId: string, payload: { value?: unknown; value_json?: string }) {
  return request<Record<string, unknown>>(`/api/v1/constants/${encodeURIComponent(nodeId)}/value`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function clearConstantValue(nodeId: string) {
  return request<Record<string, unknown>>(`/api/v1/constants/${encodeURIComponent(nodeId)}/value`, {
    method: 'POST',
    body: JSON.stringify({ clear: true }),
  })
}

export async function setArtifactState(nodeId: string, artifactName: string, state: 'ready' | 'stale') {
  return request<Record<string, unknown>>(`/api/v1/artifacts/${encodeURIComponent(nodeId)}/${encodeURIComponent(artifactName)}/state`, {
    method: 'POST',
    body: JSON.stringify({ state }),
  })
}

export async function setNodeOutputsState(nodeId: string, state: 'ready' | 'stale', onlyCurrentState: 'ready' | 'stale' | 'pending' | null = null) {
  return request<Record<string, unknown>>(`/api/v1/nodes/${encodeURIComponent(nodeId)}/outputs/state`, {
    method: 'POST',
    body: JSON.stringify({ state, only_current_state: onlyCurrentState }),
  })
}

export async function listNodeAssets(nodeId: string, signal?: AbortSignal): Promise<AssetRecord[]> {
  return request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/assets`, { signal })
}

export async function patchAssetAnnotation(
  nodeId: string,
  assetName: string,
  annotation: { is_favorite?: boolean; note?: string },
): Promise<AssetRecord> {
  return request(`/api/v1/assets/${encodeURIComponent(nodeId)}/${encodeURIComponent(assetName)}/annotation`, {
    method: 'PATCH',
    body: JSON.stringify(annotation),
  })
}

export async function prepareAsset(
  nodeId: string,
  assetName: string,
  payload: {
    asset_version_id?: number | null
    modifier_overrides?: Record<string, unknown>
    transient_modifiers?: Record<string, unknown>
    panel_context?: Record<string, unknown> | null
    persisted_override_schema_hash?: string | null
  },
  signal?: AbortSignal,
): Promise<AssetPrepareResponse> {
  return request(`/api/v1/assets/${encodeURIComponent(nodeId)}/${encodeURIComponent(assetName)}/prepare`, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  })
}

export async function downloadDataFramePreview(
  nodeId: string,
  assetName: string,
  payload: {
    asset_version_id: number | null
    modifier_overrides: Record<string, unknown>
    panel_context: Record<string, unknown> | null
  },
  artifact = false,
): Promise<Blob> {
  const path = `${artifact ? 'artifacts' : 'assets'}/${encodeURIComponent(nodeId)}/${encodeURIComponent(assetName)}/${artifact ? 'preview/download' : 'download'}`
  const response = await fetch(appUrl(`/api/v1/${path}`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    const text = await response.text()
    let message = text
    try {
      message = formatErrorDetail(JSON.parse(text).detail)
    } catch { /* Keep the server response. */ }
    throw new Error(message || `HTTP ${response.status}`)
  }
  return response.blob()
}

export async function prepareArtifactDataFrame(
  nodeId: string,
  artifactName: string,
  payload: {
    asset_version_id?: number | null
    modifier_overrides?: Record<string, unknown>
    transient_modifiers?: Record<string, unknown>
  },
  signal?: AbortSignal,
): Promise<AssetPrepareResponse> {
  return request(`/api/v1/artifacts/${encodeURIComponent(nodeId)}/${encodeURIComponent(artifactName)}/prepare`, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  })
}

export async function getDashboard(dashboardId: string): Promise<DashboardRecord> {
  return request(`/api/v1/dashboards/${encodeURIComponent(dashboardId)}`)
}

export async function createDashboard(payload: {
  dashboard_id?: string | null
  title: string
  sources: Array<{ node_id: string }>
  panels: Array<{
    panel_id?: string | null
    node_id: string
    asset_name: string
    visible?: boolean
    position?: number | null
    panel_height?: number | null
    modifier_overrides?: Record<string, unknown>
    override_schema_hash?: string | null
  }>
  x?: number
  y?: number
}): Promise<DashboardRecord> {
  return request('/api/v1/dashboards', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function patchDashboard(
  dashboardId: string,
  payload: {
    dashboard_version: number
    title?: string | null
    sources?: Array<{ node_id: string }> | null
    panels?: Array<{
      panel_id?: string | null
      node_id: string
      asset_name: string
      visible?: boolean
      position?: number | null
      panel_height?: number | null
      modifier_overrides?: Record<string, unknown>
      override_schema_hash?: string | null
    }> | null
  },
): Promise<DashboardRecord> {
  return request(`/api/v1/dashboards/${encodeURIComponent(dashboardId)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function deleteDashboard(dashboardId: string) {
  return request<Record<string, unknown>>(`/api/v1/dashboards/${encodeURIComponent(dashboardId)}`, {
    method: 'DELETE',
  })
}

export async function saveNotebookDashboard(
  nodeId: string,
  payload: {
    dashboard_id?: string | null
    title?: string | null
    panels?: Array<{
      panel_id?: string | null
      node_id: string
      asset_name: string
      visible?: boolean
      position?: number | null
      panel_height?: number | null
      modifier_overrides?: Record<string, unknown>
      override_schema_hash?: string | null
    }> | null
  },
): Promise<DashboardRecord & { dashboard_url: string }> {
  return request(`/api/v1/nodes/${encodeURIComponent(nodeId)}/dashboards`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function listSessions(): Promise<SessionRecord[]> {
  return request('/api/v1/sessions')
}

export async function stopSession(sessionId: string) {
  return request<Record<string, unknown>>(`/api/v1/sessions/${sessionId}/stop`, {
    method: 'POST',
  })
}
