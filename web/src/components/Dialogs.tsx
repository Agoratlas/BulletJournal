import type { ChangeEvent, DragEvent, FormEvent, ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { ConstantEditorPayload, ConstantUploadProgress, ConstantValueType, DataFrameUploadFormat } from '../appTypes'
import { AREA_COLOR_KEYS, AREA_TITLE_POSITIONS, type AreaColorKey, type AreaTitlePosition } from '../lib/area'
import { formatBytes, formatDurationSeconds, formatType } from '../lib/helpers'
import { parseStrictJson } from '../lib/strictJson'
import { X } from './Icons'

type ModalProps = {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  contentClassName?: string
  showCloseButton?: boolean
}

export function Modal({ title, onClose, children, contentClassName, showCloseButton = true }: ModalProps) {
  const shouldCloseOnClickRef = useRef(false)

  return (
    <div
      className="modal-backdrop"
      onPointerDown={(event) => {
        shouldCloseOnClickRef.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        const shouldClose = shouldCloseOnClickRef.current && event.target === event.currentTarget
        shouldCloseOnClickRef.current = false
        if (shouldClose) {
          onClose()
        }
      }}
    >
      <div
        className={`modal-card${contentClassName ? ` ${contentClassName}` : ''}`}
        onPointerDown={() => {
          shouldCloseOnClickRef.current = false
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h3>{title}</h3>
          {showCloseButton ? <button className="ghost-button modal-close-button" onClick={onClose} aria-label="Close dialog"><X width={18} height={18} /></button> : null}
        </div>
        {children}
      </div>
    </div>
  )
}

type ConfirmDialogProps = {
  title: string
  message: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  alternateLabel?: string
  tone?: 'default' | 'danger'
  confirmTone?: 'default' | 'danger' | 'success' | 'warning'
  alternateTone?: 'default' | 'danger' | 'success' | 'warning'
  alternateDisabled?: boolean
  alternateHelpText?: string
  cancelTone?: 'default' | 'danger' | 'success' | 'warning'
  onConfirm: () => void
  onAlternate?: () => void
  onClose: () => void
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  alternateLabel,
  tone = 'default',
  confirmTone,
  alternateTone = 'default',
  alternateDisabled = false,
  alternateHelpText,
  cancelTone = 'default',
  onConfirm,
  onAlternate,
  onClose,
}: ConfirmDialogProps) {
  const resolvedConfirmTone = confirmTone ?? tone
  const actionButtonClassName = (buttonTone: 'default' | 'danger' | 'success' | 'warning') => {
    if (buttonTone === 'danger') {
      return 'danger'
    }
    if (buttonTone === 'success') {
      return 'success'
    }
    if (buttonTone === 'warning') {
      return 'warning'
    }
    return undefined
  }

  const neutralButtonClassName = (buttonTone: 'default' | 'danger' | 'success' | 'warning') => {
    if (buttonTone === 'danger') {
      return 'danger'
    }
    if (buttonTone === 'success') {
      return 'success'
    }
    if (buttonTone === 'warning') {
      return 'warning'
    }
    return 'secondary'
  }

  return (
    <Modal title={title} onClose={onClose} contentClassName="confirm-dialog-card" showCloseButton={false}>
      <div className="confirm-dialog-body">
        <div className="confirm-dialog-copy">{message}</div>
        <div className="dialog-actions">
          <button type="button" className={neutralButtonClassName(cancelTone)} onClick={onClose}>{cancelLabel}</button>
          {alternateLabel && onAlternate ? (
            <span className="confirm-dialog-action-shell">
              <button
                type="button"
                className={`${neutralButtonClassName(alternateTone)}${alternateDisabled ? ' disabled' : ''}`}
                onClick={onAlternate}
                disabled={alternateDisabled}
              >
                {alternateLabel}
              </button>
              {alternateDisabled && alternateHelpText ? (
                <span className="artifact-tooltip confirm-dialog-tooltip" role="tooltip">{alternateHelpText}</span>
              ) : null}
            </span>
          ) : null}
          <button type="button" className={actionButtonClassName(resolvedConfirmTone)} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </Modal>
  )
}

type CreateNotebookDialogProps = {
  blockLabel: string
  suggestedTitle: string
  suggestedNodeId?: string
  existingIds: string[]
  submitLabel?: string
  dialogTitle?: string
  onClose: () => void
  onCreate: (payload: { nodeId: string; title: string }) => Promise<void>
}

type SaveDashboardDialogProps = {
  initialTitle: string
  initialDashboardId?: string
  existingIds: string[]
  submitLabel?: string
  onClose: () => void
  onSave: (payload: { title: string; dashboardId: string }) => Promise<void>
}

export function SaveDashboardDialog({
  initialTitle,
  initialDashboardId,
  existingIds,
  submitLabel = 'Save dashboard',
  onClose,
  onSave,
}: SaveDashboardDialogProps) {
  const [title, setTitle] = useState(initialTitle)
  const [dashboardId, setDashboardId] = useState(initialDashboardId ?? normalizeNodeId(initialTitle))
  const [nodeIdTouched, setNodeIdTouched] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setTitle(initialTitle)
    setDashboardId(initialDashboardId ?? normalizeNodeId(initialTitle))
    setNodeIdTouched(false)
    setBusy(false)
  }, [initialDashboardId, initialTitle])

  const invalidTitle = !title.trim()
  const resolvedDashboardId = useMemo(() => normalizeNodeId(dashboardId), [dashboardId])
  const duplicateId = existingIds.includes(resolvedDashboardId)
  const invalidDashboardId = !resolvedDashboardId

  async function submit() {
    const resolvedTitle = title.trim()
    if (!resolvedTitle || !resolvedDashboardId || duplicateId) {
      return
    }
    setBusy(true)
    try {
      await onSave({ title: resolvedTitle, dashboardId: resolvedDashboardId })
      onClose()
    } catch {
      return
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title="Save as dashboard" onClose={onClose}>
      <form className="form-grid" onSubmit={handleSubmit}>
        <label>
          <span>Dashboard title</span>
          <input
            value={title}
            onChange={(event) => {
              const nextTitle = event.target.value
              setTitle(nextTitle)
              if (!nodeIdTouched) {
                setDashboardId(normalizeNodeId(nextTitle))
              }
            }}
            placeholder="Evaluation dashboard"
          />
          {invalidTitle ? <span className="field-note error">Dashboard title is required.</span> : null}
        </label>
        <label>
          <span>Dashboard ID</span>
          <input
            className={duplicateId || invalidDashboardId ? 'invalid' : ''}
            value={dashboardId}
            onChange={(event) => {
              setNodeIdTouched(true)
              setDashboardId(normalizeNodeId(event.target.value))
            }}
            placeholder="evaluation_dashboard"
            spellCheck={false}
          />
          {duplicateId ? (
            <span className="field-note error">This dashboard ID is already used by another block.</span>
          ) : invalidDashboardId ? (
            <span className="field-note error">Dashboard ID is required.</span>
          ) : null}
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || invalidTitle || invalidDashboardId || duplicateId}>{busy ? 'Saving...' : submitLabel}</button>
        </div>
      </form>
    </Modal>
  )
}

export function CreateNotebookDialog({ blockLabel, suggestedTitle, suggestedNodeId, existingIds, submitLabel = 'Create block', dialogTitle, onClose, onCreate }: CreateNotebookDialogProps) {
  const [title, setTitle] = useState(suggestedTitle)
  const [nodeId, setNodeId] = useState(suggestedNodeId ?? normalizeNodeId(suggestedTitle))
  const [nodeIdTouched, setNodeIdTouched] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setTitle(suggestedTitle)
    setNodeId(suggestedNodeId ?? normalizeNodeId(suggestedTitle))
    setNodeIdTouched(false)
    setBusy(false)
  }, [suggestedTitle, suggestedNodeId])

  const resolvedId = useMemo(() => normalizeNodeId(nodeId), [nodeId])
  const duplicateId = existingIds.includes(resolvedId)
  const invalidId = !resolvedId
  const invalidTitle = !title.trim()

  async function submit() {
    const resolvedTitle = title.trim()
    if (!resolvedTitle || !resolvedId || duplicateId) {
      return
    }
    setBusy(true)
    try {
      await onCreate({ nodeId: resolvedId, title: resolvedTitle })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title={dialogTitle ?? `Create ${blockLabel}`} onClose={onClose}>
      <form className="form-grid" onSubmit={handleSubmit}>
        <label>
          <span>Name</span>
          <input
            autoFocus
            value={title}
            onChange={(event) => {
              const nextTitle = event.target.value
              setTitle(nextTitle)
              if (!nodeIdTouched) {
                setNodeId(normalizeNodeId(nextTitle))
              }
            }}
            placeholder="Parse user CSV"
          />
          {invalidTitle ? <span className="field-note error">Name is required.</span> : null}
        </label>
        <label>
          <span>Node ID</span>
          <input
            className={duplicateId || invalidId ? 'invalid' : ''}
            value={nodeId}
            onChange={(event) => {
              setNodeIdTouched(true)
              setNodeId(normalizeNodeId(event.target.value))
            }}
            placeholder="parse_user_csv"
            spellCheck={false}
          />
          {duplicateId ? (
            <span className="field-note error">This ID is already used by another node.</span>
          ) : invalidId ? (
            <span className="field-note error">Node ID is required.</span>
          ) : null}
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || invalidTitle || invalidId || duplicateId}>{busy ? 'Creating...' : submitLabel}</button>
        </div>
      </form>
    </Modal>
  )
}

type CreatePipelineDialogProps = {
  pipelineLabel: string
  existingIds: string[]
  templateNodeIds: string[]
  suggestedSuffix: string
  requireSuffix: boolean
  onClose: () => void
  onCreate: (payload: { nodeIdSuffix: string | null }) => Promise<void>
}

export function CreatePipelineDialog({
  pipelineLabel,
  existingIds,
  templateNodeIds,
  suggestedSuffix,
  requireSuffix,
  onClose,
  onCreate,
}: CreatePipelineDialogProps) {
  const [suffix, setSuffix] = useState(suggestedSuffix)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setSuffix(suggestedSuffix)
    setBusy(false)
  }, [suggestedSuffix])

  const resolvedSuffix = useMemo(() => normalizeNodeId(suffix), [suffix])
  const suffixedNodeIds = useMemo(() => {
    return templateNodeIds.map((nodeId) => (resolvedSuffix ? `${nodeId}_${resolvedSuffix}` : nodeId))
  }, [resolvedSuffix, templateNodeIds])
  const duplicateIds = suffixedNodeIds.filter((nodeId) => existingIds.includes(nodeId))
  const missingRequiredSuffix = requireSuffix && !resolvedSuffix
  const invalid = missingRequiredSuffix || duplicateIds.length > 0

  async function submit() {
    if (invalid) {
      return
    }
    setBusy(true)
    try {
      await onCreate({ nodeIdSuffix: resolvedSuffix || null })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title={`Create ${pipelineLabel}`} onClose={onClose}>
      <form className="form-grid" onSubmit={handleSubmit}>
        <label>
          <span>Node ID suffix</span>
          <input
            className={invalid ? 'invalid' : ''}
            value={suffix}
            onChange={(event) => setSuffix(event.target.value)}
            placeholder="copy"
            spellCheck={false}
          />
          {missingRequiredSuffix ? (
            <span className="field-note error">A suffix is required because this pipeline would reuse existing node IDs.</span>
          ) : duplicateIds.length ? (
            <span className="field-note error">These node IDs are still taken: {duplicateIds.join(', ')}</span>
          ) : requireSuffix ? (
            <span className="field-note">The suffix is added to every node ID in this pipeline.</span>
          ) : (
            <span className="field-note">Optional. Leave blank to keep the template node IDs as-is.</span>
          )}
        </label>
        <label>
          <span>Resulting node IDs</span>
          <input value={suffixedNodeIds.join(', ')} readOnly spellCheck={false} />
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || invalid}>{busy ? 'Creating...' : 'Create pipeline'}</button>
        </div>
      </form>
    </Modal>
  )
}

type CreateOrganizerPortDialogProps = {
  suggestedName: string
  existingNames: string[]
  onClose: () => void
  onCreate: (payload: { name: string }) => Promise<void>
}

export function CreateOrganizerPortDialog({ suggestedName, existingNames, onClose, onCreate }: CreateOrganizerPortDialogProps) {
  const [name, setName] = useState(suggestedName)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setName(suggestedName)
    setBusy(false)
  }, [suggestedName])

  const resolvedName = normalizeFreeformSnakeCase(name)
  const invalidName = !resolvedName
  const duplicateName = Boolean(resolvedName && existingNames.some((existing) => normalizeFreeformSnakeCase(existing) === resolvedName))

  async function submit() {
    if (invalidName || duplicateName || busy) {
      return
    }
    setBusy(true)
    try {
      await onCreate({ name: resolvedName })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  function handleJsonKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter') {
      return
    }
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      return
    }
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title="Create Organizer Lane" onClose={onClose} contentClassName="organizer-lane-dialog-card">
      <form className="form-grid" onSubmit={handleSubmit}>
        <label>
          <span>Port name</span>
          <input
            className={invalidName || duplicateName ? 'invalid' : ''}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="value"
            spellCheck={false}
          />
          {invalidName
            ? <span className="field-note error">Port name is required.</span>
            : duplicateName
              ? <span className="field-note error">This organizer already has a lane with that name.</span>
            : null}
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || invalidName || duplicateName}>{busy ? 'Creating...' : 'Create lane'}</button>
        </div>
      </form>
    </Modal>
  )
}

type EditOrganizerDialogProps = {
  title: string
  initialPorts: Array<{ key: string; name: string; data_type: string }>
  saveDisabledMessage?: string | null
  onClose: () => void
  onSave: (ports: Array<{ key: string; name: string; data_type: string }>) => Promise<void>
}

export function EditOrganizerDialog({
  title,
  initialPorts,
  saveDisabledMessage = null,
  onClose,
  onSave,
}: EditOrganizerDialogProps) {
  const [ports, setPorts] = useState(initialPorts.map((port) => ({ ...port })))
  const [busy, setBusy] = useState(false)
  const [draggedKey, setDraggedKey] = useState<string | null>(null)

  useEffect(() => {
    setPorts(initialPorts.map((port) => ({ ...port })))
    setBusy(false)
    setDraggedKey(null)
  }, [initialPorts])

  const normalizedPorts = useMemo(
    () => ports.map((port) => ({ ...port, name: normalizeFreeformSnakeCase(port.name) })),
    [ports],
  )
  const duplicatePortNames = duplicateNames(normalizedPorts.map((port) => port.name))
  const hasInvalidPort = normalizedPorts.some((port) => !port.name)
  const changed = JSON.stringify(normalizedPorts) !== JSON.stringify(initialPorts)

  function movePort(dragKey: string, targetKey: string) {
    if (dragKey === targetKey) {
      return
    }
    setPorts((current) => {
      const next = current.map((port) => ({ ...port }))
      const fromIndex = next.findIndex((port) => port.key === dragKey)
      const toIndex = next.findIndex((port) => port.key === targetKey)
      if (fromIndex === -1 || toIndex === -1) {
        return current
      }
      const [moved] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, moved)
      return next
    })
  }

  async function submit() {
    if (busy || hasInvalidPort || duplicatePortNames.size > 0 || saveDisabledMessage) {
      return
    }
    setBusy(true)
    try {
      await onSave(normalizedPorts)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  function handleRowDragOver(event: DragEvent<HTMLDivElement>, targetKey: string) {
    event.preventDefault()
    if (!draggedKey || draggedKey === targetKey) {
      return
    }
    movePort(draggedKey, targetKey)
  }

  return (
    <Modal title={title} onClose={onClose} contentClassName="organizer-editor-dialog-card">
      <form className="form-grid organizer-editor-form" onSubmit={handleSubmit}>
        <div className="organizer-editor-list">
          {ports.map((port) => {
            const normalizedName = normalizeFreeformSnakeCase(port.name)
            const duplicatePort = normalizedName && duplicatePortNames.has(normalizedName)
            return (
              <div
                key={port.key}
                className={`organizer-editor-row ${draggedKey === port.key ? 'dragging' : ''}`}
                onDragOver={(event) => handleRowDragOver(event, port.key)}
                onDrop={(event) => {
                  event.preventDefault()
                  setDraggedKey(null)
                }}
              >
                <button
                  type="button"
                  className="organizer-editor-grip"
                  draggable={!saveDisabledMessage}
                  disabled={Boolean(saveDisabledMessage)}
                  onDragStart={(event) => {
                    setDraggedKey(port.key)
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', port.key)
                  }}
                  onDragEnd={() => setDraggedKey(null)}
                  aria-label={`Reorder lane ${port.name || port.key}`}
                >
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                </button>
                <input
                  className={duplicatePort || !normalizedName ? 'invalid' : ''}
                  value={port.name}
                  disabled={Boolean(saveDisabledMessage)}
                  onChange={(event) => setPorts((current) => current.map((item) => (
                    item.key === port.key ? { ...item, name: event.target.value } : item
                  )))}
                  placeholder="lane_name"
                  spellCheck={false}
                />
                <div className="organizer-editor-type">{formatType(port.data_type)}</div>
                <button
                  type="button"
                  className="danger icon-pill small-icon-pill"
                  disabled={Boolean(saveDisabledMessage)}
                  onClick={() => setPorts((current) => current.filter((item) => item.key !== port.key))}
                  aria-label={`Delete lane ${port.name || port.key}`}
                >
                  <X width={16} height={16} />
                </button>
              </div>
            )
          })}
          {!ports.length ? <p className="muted-copy">Connect a port to the organizer to create the first lane.</p> : null}
        </div>
        {saveDisabledMessage ? <p className="field-note">{saveDisabledMessage}</p> : null}
        {!saveDisabledMessage && duplicatePortNames.size > 0 ? <p className="field-note error">Lane names must be unique.</p> : null}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || !changed || hasInvalidPort || duplicatePortNames.size > 0 || Boolean(saveDisabledMessage)}>
            {busy ? 'Saving...' : 'Save changes'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

type EditAreaDialogProps = {
  title: string
  initialTitle: string
  initialTitlePosition: AreaTitlePosition
  initialColor: AreaColorKey
  initialFilled: boolean
  submitLabel?: string
  allowUnchangedSubmit?: boolean
  saveDisabledMessage?: string | null
  onClose: () => void
  onSave: (payload: { title: string; titlePosition: AreaTitlePosition; color: AreaColorKey; filled: boolean }) => Promise<void>
}

const AREA_TITLE_POSITION_LABELS: Record<AreaTitlePosition, string> = {
  'top-left': 'Top left',
  'top-center': 'Top center',
  'top-right': 'Top right',
  'right-center': 'Center right',
  'bottom-right': 'Bottom right',
  'bottom-center': 'Bottom center',
  'bottom-left': 'Bottom left',
  'left-center': 'Center left',
}

export function EditAreaDialog({
  title,
  initialTitle,
  initialTitlePosition,
  initialColor,
  initialFilled,
  submitLabel = 'Save changes',
  allowUnchangedSubmit = false,
  saveDisabledMessage = null,
  onClose,
  onSave,
}: EditAreaDialogProps) {
  const [draftTitle, setDraftTitle] = useState(initialTitle)
  const [titlePosition, setTitlePosition] = useState<AreaTitlePosition>(initialTitlePosition)
  const [color, setColor] = useState<AreaColorKey>(initialColor)
  const [filled, setFilled] = useState(initialFilled)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setDraftTitle(initialTitle)
    setTitlePosition(initialTitlePosition)
    setColor(initialColor)
    setFilled(initialFilled)
    setBusy(false)
  }, [initialColor, initialFilled, initialTitle, initialTitlePosition])

  const changed = draftTitle !== initialTitle
    || titlePosition !== initialTitlePosition
    || color !== initialColor
    || filled !== initialFilled
  const swatchRows = useMemo(
    () => [
      { filled: true, label: 'Filled' },
      { filled: false, label: 'Transparent' },
    ] as const,
    [],
  )

  async function submit() {
    if (busy || saveDisabledMessage) {
      return
    }
    setBusy(true)
    try {
      await onSave({ title: draftTitle.trim(), titlePosition, color, filled })
      onClose()
    } finally {
      setBusy(false)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title={title} onClose={onClose} contentClassName="area-editor-dialog-card">
      <form className="form-grid area-editor-form" onSubmit={handleSubmit}>
        <label>
          <span>Title</span>
          <input
            value={draftTitle}
            onChange={(event) => setDraftTitle(event.target.value)}
            placeholder="Optional"
            disabled={Boolean(saveDisabledMessage)}
          />
        </label>
        <label>
          <span>Title position</span>
          <select value={titlePosition} onChange={(event) => setTitlePosition(event.target.value as AreaTitlePosition)} disabled={Boolean(saveDisabledMessage)}>
            {AREA_TITLE_POSITIONS.map((position) => (
              <option key={position} value={position}>{AREA_TITLE_POSITION_LABELS[position]}</option>
            ))}
          </select>
        </label>
        <div className="area-color-section">
          <span>Color</span>
          <div className="area-color-grid">
            {swatchRows.flatMap((row) => AREA_COLOR_KEYS.map((colorKey) => {
              const selected = color === colorKey && filled === row.filled
              return (
                <button
                  key={`${row.label}-${colorKey}`}
                  type="button"
                  className={`area-color-swatch area-color-${colorKey} ${row.filled ? 'filled' : 'transparent'} ${selected ? 'selected' : ''}`}
                  data-area-color={colorKey}
                  data-area-filled={row.filled ? 'true' : 'false'}
                  disabled={Boolean(saveDisabledMessage)}
                  onClick={() => {
                    setColor(colorKey)
                    setFilled(row.filled)
                  }}
                  aria-label={`Use ${row.filled ? 'filled' : 'transparent'} ${colorKey} area color`}
                >
                  {selected ? (
                    <svg className="area-color-check" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path d="M3 8.5L6.5 12L13 4.5" />
                    </svg>
                  ) : null}
                </button>
              )
            }))}
          </div>
        </div>
        {saveDisabledMessage ? <p className="field-note">{saveDisabledMessage}</p> : null}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || (!changed && !allowUnchangedSubmit) || Boolean(saveDisabledMessage)}>{busy ? 'Saving...' : submitLabel}</button>
        </div>
      </form>
    </Modal>
  )
}

type EditConstantDialogProps = {
  mode?: 'create' | 'edit'
  initialDataType: ConstantValueType
  datasetTypes: string[]
  retryingUpload?: boolean
  allowTypeChange?: boolean
  initialJsonValue?: string
  initialJsonTooLarge?: boolean
  uploadDisabledMessage?: string | null
  onClose: () => void
  onSave: (payload: ConstantEditorPayload) => Promise<void>
}

export function EditConstantDialog({ mode = 'create', initialDataType, datasetTypes, retryingUpload = false, allowTypeChange = true, initialJsonValue = '', initialJsonTooLarge = false, uploadDisabledMessage = null, onClose, onSave }: EditConstantDialogProps) {
  const [dataType, setDataType] = useState<ConstantValueType>(initialDataType)
  const [jsonText, setJsonText] = useState(initialJsonValue)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [jsonUploadFile, setJsonUploadFile] = useState<File | null>(null)
  const [dataframeFormat, setDataframeFormat] = useState<DataFrameUploadFormat>('parquet')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [uploadProgress, setUploadProgress] = useState<ConstantUploadProgress | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    setDataType(initialDataType)
    setJsonText(initialJsonValue)
    setUploadFile(null)
    setJsonUploadFile(null)
    setDataframeFormat('parquet')
    setBusy(false)
    setValidationError(null)
  }, [initialDataType, initialJsonValue])

  const dataframeAccept = dataframeFormat === 'parquet'
    ? '.parquet,application/vnd.apache.parquet,application/octet-stream'
    : dataframeFormat === 'xlsx'
      ? '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : '.csv,text/csv'

  const datasetOption = !allowTypeChange && datasetTypes.includes(initialDataType) ? initialDataType : 'Dataset'
  const isDataset = datasetTypes.includes(dataType)
  const usesUpload = dataType === 'file' || dataType === 'pandas.DataFrame' || isDataset
  const percent = uploadProgress?.complete ? 100 : uploadProgress?.total
    ? Math.min(99, Math.floor(uploadProgress.loaded / uploadProgress.total * 100)) : 0
  const supportsJsonUpload = dataType === 'list' || dataType === 'dict'
  const usesSingleLineEditor = dataType === 'str' || dataType === 'int' || dataType === 'float' || dataType === 'bool'
  const jsonRows = dataType === 'list' || dataType === 'dict' ? 10 : 4

  async function submit() {
    if (submitting.current) {
      return
    }
    submitting.current = true
    setBusy(true)
    try {
      setValidationError(null)
      if (!usesUpload) {
        const validationMessage = await validateConstantInput({ dataType, jsonText, jsonUploadFile })
        if (validationMessage) {
          setValidationError(validationMessage)
          return
        }
      }
      await onSave({ dataType, jsonText, uploadFile, jsonUploadFile, dataframeFormat: isDataset ? 'parquet' : dataframeFormat, onUploadProgress: setUploadProgress })
      onClose()
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Invalid constant value.')
    } finally {
      submitting.current = false
      setBusy(false)
      setUploadProgress(null)
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submit()
  }

  function handleJsonKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter') {
      return
    }
    if (dataType === 'list' || dataType === 'dict') {
      return
    }
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      return
    }
    event.preventDefault()
    void submit()
  }

  return (
    <Modal title={mode === 'edit' ? 'Edit Constant' : 'Create Constant'} onClose={() => { if (!submitting.current) onClose() }} showCloseButton={!busy}>
      <form className="form-grid" onSubmit={handleSubmit}>
        <label>
          <span>Type</span>
          <select value={dataType} onChange={(event) => {
            const nextDataType = event.target.value
            setDataType(nextDataType)
            setUploadFile(null)
            if (nextDataType !== 'list' && nextDataType !== 'dict') {
              setJsonUploadFile(null)
            }
            setValidationError(null)
          }} disabled={busy || !allowTypeChange || retryingUpload}>
            <option value="pandas.DataFrame">DataFrame</option>
            <option value={datasetOption}>{mode === 'edit' ? datasetOption : 'Dataset'}</option>
            <option value="file">file</option>
            <option value="int">int</option>
            <option value="float">float</option>
            <option value="dict">dict</option>
            <option value="list">list</option>
            <option value="str">str</option>
            <option value="bool">bool</option>
          </select>
        </label>

        {usesUpload ? (
          <label>
            <span>Upload file</span>
            <input
              key={dataType}
              type="file"
              accept={isDataset ? '.parquet,application/vnd.apache.parquet' : dataType === 'pandas.DataFrame' ? dataframeAccept : undefined}
              disabled={busy || Boolean(uploadDisabledMessage)}
              onChange={(event) => {
                setUploadFile(event.target.files?.[0] ?? null)
                setValidationError(null)
              }}
            />
            {uploadDisabledMessage ? (
              <span className="field-note">{uploadDisabledMessage}</span>
            ) : !uploadFile ? (
              <span className="field-note">{mode === 'edit' ? 'Optional. Leave blank to keep the current value.' : 'Optional. Leave blank to create a pending constant.'}</span>
            ) : (
              <span className="field-note">{uploadFile.name}</span>
            )}
            {dataType === 'pandas.DataFrame' ? (
              <>
                <span>File type</span>
                <select value={dataframeFormat} disabled={busy} onChange={(event) => setDataframeFormat(event.target.value as DataFrameUploadFormat)}>
                  <option value="parquet">Parquet</option>
                  <option value="csv_comma">CSV (comma)</option>
                  <option value="csv_semicolon">CSV (semicolon)</option>
                  <option value="csv_tab">CSV (tab)</option>
                  <option value="xlsx">XLSX</option>
                </select>
              </>
            ) : null}
            {isDataset ? <span className="field-note">Choose a typed Dataset Parquet file.</span> : null}
          </label>
        ) : (
          <label>
            <span>JSON-formatted value</span>
            {usesSingleLineEditor ? (
              <input
                className="constant-json-input"
                disabled={busy}
                value={jsonText}
                onChange={(event) => {
                  setJsonText(event.target.value)
                  if (validationError) {
                    setValidationError(null)
                  }
                }}
                placeholder={placeholderForType(dataType)}
                spellCheck={false}
              />
            ) : (
              <textarea
                className="constant-json-editor"
                disabled={busy}
                rows={jsonRows}
                value={jsonText}
                onChange={(event) => {
                  setJsonText(event.target.value)
                  if (validationError) {
                    setValidationError(null)
                  }
                }}
                onKeyDown={handleJsonKeyDown}
                placeholder={placeholderForType(dataType)}
                spellCheck={false}
              />
            )}
            {initialJsonTooLarge && mode === 'edit' ? <span className="field-note">Existing value is larger than 10 kB, so the editor starts blank.</span> : null}
            {!supportsJsonUpload ? <span className="field-note">Leave blank to keep this constant pending.</span> : null}
            {supportsJsonUpload && mode === 'edit' ? <span className="field-note">Leave the value blank to clear it and return this constant to a pending state.</span> : null}
          </label>
        )}

        {!usesUpload && supportsJsonUpload ? (
          <label>
            <div className="inline-file-upload-row">
              <span>or directly upload a JSON file:</span>
              <input type="file" accept="application/json,.json" disabled={busy} onChange={(event) => {
                setJsonUploadFile(event.target.files?.[0] ?? null)
                if (validationError) {
                  setValidationError(null)
                }
              }} />
            </div>
            {jsonUploadFile ? <span className="field-note">{jsonUploadFile.name}</span> : null}
          </label>
        ) : null}

        {validationError ? <p className="field-note error">{validationError}</p> : null}
        {retryingUpload && !busy ? <p className="field-note">The Constant was created. Retry the upload or close to keep the block.</p> : null}
        {uploadProgress ? (
          <div role="status" className="field-note">
            <progress aria-label="Upload progress" max={100} value={percent} />
            {' '}{percent}%{uploadProgress.complete ? ' · Processing…' : uploadProgress.bytesPerSecond > 0
              ? ` · ${formatBytes(Math.round(uploadProgress.bytesPerSecond))}/s · ~${formatDurationSeconds((uploadProgress.total - uploadProgress.loaded) / uploadProgress.bytesPerSecond)} left`
              : ''}
          </div>
        ) : null}

        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{retryingUpload ? 'Close' : 'Cancel'}</button>
          <button type="submit" disabled={busy || (retryingUpload && !uploadFile)}>{busy ? (mode === 'edit' ? 'Saving...' : 'Creating...') : (mode === 'edit' ? 'Save changes' : retryingUpload ? 'Retry upload' : 'Create constant')}</button>
        </div>
      </form>
    </Modal>
  )
}

async function validateConstantInput(payload: { dataType: ConstantValueType; jsonText: string; jsonUploadFile: File | null }): Promise<string | null> {
  if (payload.jsonUploadFile && payload.jsonText.trim()) {
    return 'Provide either a JSON file or a typed value, not both.'
  }
  const sourceText = payload.jsonUploadFile ? await payload.jsonUploadFile.text() : payload.jsonText
  const trimmed = sourceText.trim()
  if (!trimmed) {
    return null
  }
  let parsed: unknown
  try {
    parsed = parseStrictJson(trimmed)
  } catch (error) {
    if (error instanceof SyntaxError) {
      const position = error.message.match(/position (\d+)/)?.[1]
      return position ? `Invalid JSON at character ${position}: ${error.message}` : `Invalid JSON: ${error.message}`
    }
    return error instanceof Error ? error.message : 'Value must be valid JSON for the selected type.'
  }
  switch (payload.dataType) {
    case 'bool':
      return typeof parsed === 'boolean' ? null : 'Value must be a JSON boolean.'
    case 'int':
      return typeof parsed === 'number' && Number.isInteger(parsed) ? null : 'Value must be a JSON integer.'
    case 'float':
      return typeof parsed === 'number' && Number.isFinite(parsed) ? null : 'Value must be a JSON number.'
    case 'str':
      return typeof parsed === 'string' ? null : 'Value must be a JSON string.'
    case 'list':
      return Array.isArray(parsed) ? null : 'Value must be a JSON array.'
    case 'dict':
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? null
        : 'Value must be a JSON object.'
    default:
      return null
  }
}

function normalizeNodeId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
}


function normalizeFreeformSnakeCase(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}


function placeholderForType(dataType: ConstantValueType): string {
  switch (dataType) {
    case 'int':
      return '42'
    case 'float':
      return '3.14'
    case 'bool':
      return 'true'
    case 'str':
      return '"hello"'
    case 'list':
      return '[1, 2, 3]'
    case 'dict':
      return '{"key": "value"}'
    default:
      return ''
  }
}


function duplicateNames(values: string[]): Set<string> {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const value of values) {
    if (!value) {
      continue
    }
    if (seen.has(value)) {
      duplicates.add(value)
      continue
    }
    seen.add(value)
  }
  return duplicates
}
