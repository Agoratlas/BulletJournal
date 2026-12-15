import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { ApiError, downloadDataFramePreview, prepareAsset } from '../../lib/api'
import { assetExportFilename, downloadBlob } from '../shared/exports'
import type { AssetFilter, AssetHighlight, AssetSort, PreparedTablePayload } from '../../lib/types'
import {
  AssetPanelFrame,
  LoadingPlaceholder,
  OverrideIncompatibleNotice,
  PrepareErrorsNotice,
  PreparedAssetTableSection,
  PanelSettingsSection,
  SettingsOverrideActions,
} from '../shared/layout'
import {
  buildModifierOverridesRecord,
  filterKindsForDataType,
  initialTableStateFromModifiers,
  modifierColumnsFromSchema,
  modifierFieldLabelClassName,
  nextSortForColumn,
  removeFilter,
  replaceHighlightsForColumn,
  stableValueKey,
  tableStateKey,
  upsertFilter,
} from '../shared/modifiers'
import type { InteractiveAssetPanelProps } from '../shared/types'

export function DataFrameAssetPanel({
  nodeId,
  asset,
  prepareTarget,
  viewerMode = 'notebook',
  panelInfo,
  persistedState,
  onPersistedStateChange,
  onReadyStateChange,
  sectionId,
  frameVariant,
  prepare,
}: InteractiveAssetPanelProps) {
  const defaultMaxTextLines = Number(asset.default_modifiers.max_text_lines ?? asset.definition?.max_text_lines ?? 1)
  const initialMaxTextLines = Number(persistedState?.modifier_overrides.max_text_lines ?? defaultMaxTextLines)
  const [maxTextLines, setMaxTextLines] = useState(initialMaxTextLines)
  const settingsValues = { max_text_lines: maxTextLines }
  const settingsOverrides = buildModifierOverridesRecord(settingsValues, { max_text_lines: defaultMaxTextLines })
  const hasSettingsOverrides = Object.keys(settingsOverrides).length > 0
  const settingsSchema = asset.modifier_schema.some((entry) => entry.id === 'max_text_lines')
    ? asset.modifier_schema
    : [...asset.modifier_schema, {
      id: 'max_text_lines', title: 'Max text lines', kind: 'int', category: 'saved_view',
      server_targets: [], default_value: defaultMaxTextLines, min_value: 1, max_value: 10, step: 1,
    }]
  const prepareNodeId = prepareTarget?.nodeId ?? nodeId
  const prepareAssetName = prepareTarget?.assetName ?? asset.asset_name
  const preparePanelContext = prepareTarget?.panelContext ?? null
  const modifierColumns = useMemo(() => modifierColumnsFromSchema(asset.modifier_schema), [asset.modifier_schema])
  const persistedOverrideKey = useMemo(
    () => stableValueKey(persistedState?.modifier_overrides ?? {}),
    [persistedState?.modifier_overrides],
  )
  const initialTableState = useMemo(
    () => initialTableStateFromModifiers(asset.default_modifiers, persistedState?.modifier_overrides ?? {}),
    [asset.default_modifiers, persistedOverrideKey, persistedState?.modifier_overrides],
  )
  const [pageIndex, setPageIndex] = useState(initialTableState.page.index)
  const [pageSize, setPageSize] = useState(initialTableState.page.size)
  const [sort, setSort] = useState<AssetSort | null>(initialTableState.sort)
  const [filters, setFilters] = useState<AssetFilter[]>(initialTableState.filters)
  const [highlights, setHighlights] = useState<AssetHighlight[]>(initialTableState.highlights ?? [])
  const [pageInput, setPageInput] = useState(String(initialTableState.page.index + 1))
  const isApplyingPersistedStateRef = useRef(false)
  const externalStateKey = useMemo(
    () => tableStateKey(initialTableState),
    [initialTableState.filters, initialTableState.highlights, initialTableState.page.index, initialTableState.page.size, initialTableState.sort?.column, initialTableState.sort?.direction],
  )
  const localStateKey = tableStateKey({
    page: { index: pageIndex, size: pageSize },
    sort,
    filters,
    highlights,
  })
  const modifierOverrides = useMemo(
    () => buildModifierOverridesRecord({
      page: { index: pageIndex, size: pageSize },
      sort: sort ? [sort] : [],
      filters,
      highlights,
      max_text_lines: maxTextLines,
    }, { ...asset.default_modifiers, max_text_lines: defaultMaxTextLines }),
    [asset.default_modifiers, defaultMaxTextLines, filters, highlights, maxTextLines, pageIndex, pageSize, sort],
  )

  useEffect(() => {
    if (localStateKey === externalStateKey) {
      return
    }
    isApplyingPersistedStateRef.current = true
    setPageIndex(initialTableState.page.index)
    setPageSize(initialTableState.page.size)
    setSort(initialTableState.sort)
    setFilters(initialTableState.filters)
    setHighlights(initialTableState.highlights ?? [])
    setPageInput(String(initialTableState.page.index + 1))
  }, [asset.current_asset_version_id, externalStateKey])

  useEffect(() => {
    if (maxTextLines !== initialMaxTextLines) {
      isApplyingPersistedStateRef.current = true
      setMaxTextLines(initialMaxTextLines)
    }
  }, [asset.current_asset_version_id, initialMaxTextLines])

  useEffect(() => {
    if (localStateKey === externalStateKey && maxTextLines === initialMaxTextLines) {
      isApplyingPersistedStateRef.current = false
    }
  }, [externalStateKey, localStateKey, maxTextLines, initialMaxTextLines])

  const previewTargetKey = stableValueKey([prepareNodeId, prepareAssetName, preparePanelContext, asset.current_asset_version_id, Boolean(prepare)])
  const lastPreview = useRef<{ target: string; table: PreparedTablePayload } | null>(null)
  const prepareQuery = useQuery({
    queryKey: [
      'asset-prepare',
      prepareNodeId,
      prepareAssetName,
      previewTargetKey,
      modifierOverrides,
      persistedState?.override_schema_hash ?? null,
    ],
    queryFn: ({ signal }) => (prepare ?? prepareAsset)(prepareNodeId, prepareAssetName, {
      asset_version_id: asset.current_asset_version_id,
      modifier_overrides: modifierOverrides,
      transient_modifiers: {},
      panel_context: preparePanelContext,
      persisted_override_schema_hash: persistedState?.override_schema_hash ?? null,
    }, signal),
    enabled: asset.current_asset_version_id !== null,
    placeholderData: (previousData, previousQuery) => previousQuery?.queryKey[3] === previewTargetKey ? previousData : undefined,
    retry: false,
  })

  const response = prepareQuery.data ?? null
  const preparedTable = response?.payloads.table
  const canSavePreview = prepareQuery.isSuccess && !prepareQuery.isPlaceholderData && !prepareQuery.isFetching && Boolean(preparedTable)
  useEffect(() => {
    if (canSavePreview && preparedTable) {
      lastPreview.current = { target: previewTargetKey, table: preparedTable }
    }
  }, [canSavePreview, previewTargetKey, preparedTable])
  const invalidRequest = prepareQuery.error instanceof ApiError && prepareQuery.error.status === 400
  const previousTable = invalidRequest && lastPreview.current?.target === previewTargetKey ? lastPreview.current.table : null
  const table = preparedTable ?? previousTable
  const overrideIncompatible = Boolean(response?.errors.some((error) => error.code === 'override_incompatible'))
  const prepareErrors = response?.errors.filter((error) => error.code !== 'override_incompatible') ?? []
  const isPanelReady = overrideIncompatible || prepareQuery.isError || prepareQuery.isSuccess
  const resolvedPage = table?.page ?? { index: pageIndex, size: pageSize }
  const resolvedSort = table?.sort?.[0] ?? null
  const resolvedFilters = Array.isArray(response?.resolved_modifiers.filters) ? response.resolved_modifiers.filters : filters
  const resolvedHighlights = Array.isArray(response?.resolved_modifiers.highlights)
    ? response.resolved_modifiers.highlights as AssetHighlight[]
    : highlights
  const availableColumns = modifierColumns.length
    ? modifierColumns
    : (table?.columns ?? []).map((column) => ({
      id: column.id,
      title: column.title,
      dataType: column.data_type,
      filterKinds: column.filter_kinds ?? filterKindsForDataType(column.data_type),
    }))
  const baseRows = typeof asset.definition?.row_count === 'number' ? asset.definition.row_count : (table?.rows_total ?? 0)
  const displayedRows = table?.rows_total ?? baseRows
  const columnCount = table?.columns.length ?? (Array.isArray(asset.definition?.table_columns) ? asset.definition.table_columns.length : 0)
  const pageCount = Math.max(1, Math.ceil(displayedRows / Math.max(resolvedPage.size, 1)))
  const canGoPrevious = resolvedPage.index > 0
  const canGoNext = resolvedPage.index + 1 < pageCount

  useEffect(() => {
    setPageInput(String(resolvedPage.index + 1))
  }, [resolvedPage.index])

  useEffect(() => {
    onReadyStateChange?.(isPanelReady)
  }, [isPanelReady, onReadyStateChange])

  useEffect(() => {
    if (!canSavePreview || overrideIncompatible || isApplyingPersistedStateRef.current) {
      return
    }
    const nextState = {
      modifier_overrides: modifierOverrides,
      override_schema_hash: asset.override_schema_hash,
    }
    if (
      persistedState
      && persistedState.override_schema_hash === nextState.override_schema_hash
      && stableValueKey(persistedState.modifier_overrides) === stableValueKey(nextState.modifier_overrides)
    ) {
      return
    }
    onPersistedStateChange?.(nextState)
  }, [asset.override_schema_hash, canSavePreview, modifierOverrides, onPersistedStateChange, overrideIncompatible, persistedState])

  function commitPageInput() {
    const parsed = Number(pageInput.trim())
    if (!Number.isInteger(parsed)) {
      setPageInput(String(resolvedPage.index + 1))
      return
    }
    const clampedIndex = Math.min(Math.max(parsed - 1, 0), pageCount - 1)
    setPageIndex(clampedIndex)
    setPageInput(String(clampedIndex + 1))
  }

  function handleResetOverrides() {
    const resetState = initialTableStateFromModifiers(asset.default_modifiers, {})
    setPageIndex(resetState.page.index)
    setPageSize(resetState.page.size)
    setSort(resetState.sort)
    setFilters(resetState.filters)
    setHighlights(resetState.highlights ?? [])
    setMaxTextLines(defaultMaxTextLines)
    setPageInput(String(resetState.page.index + 1))
    onPersistedStateChange?.({
      modifier_overrides: {},
      override_schema_hash: asset.override_schema_hash,
    })
  }

  function handleClearTableFilters() {
    setPageIndex(0)
    setSort(null)
    setFilters([])
    setPageInput('1')
  }

  function handleRemoveFilter(column: string) {
    setPageIndex(0)
    setFilters((current) => removeFilter(current, column))
  }

  const settingsBody = <>
    <SettingsOverrideActions
      schema={settingsSchema}
      values={settingsValues}
      overrides={settingsOverrides}
      panelHeight={0}
      isPanelResized={false}
      hasOverrides={hasSettingsOverrides}
      onReset={() => setMaxTextLines(defaultMaxTextLines)}
      onImport={(overrides) => setMaxTextLines(Number(overrides.max_text_lines ?? defaultMaxTextLines))}
    />
    <PanelSettingsSection title="DataFrame">
      <label className="asset-dataviz-field">
        <span className={modifierFieldLabelClassName(hasSettingsOverrides)}>Max text lines</span>
        <div className="asset-dataviz-slider-field">
          <input type="range" min={1} max={10} step={1} value={maxTextLines} onChange={(event) => setMaxTextLines(Number(event.target.value))} />
          <strong>{maxTextLines}</strong>
        </div>
      </label>
    </PanelSettingsSection>
  </>

  return (
    <AssetPanelFrame asset={asset} panelInfo={panelInfo} settingsTitle="Modifier overrides" settingsBody={settingsBody} settingsActive={hasSettingsOverrides} sectionId={sectionId} frameVariant={frameVariant} showExportActions dataFramePreview={preparedTable} onDownloadParquet={async () => {
      const blob = await downloadDataFramePreview(prepareNodeId, prepareAssetName, {
        asset_version_id: response?.asset_version_id ?? asset.current_asset_version_id,
        modifier_overrides: response?.resolved_modifiers ?? modifierOverrides,
        panel_context: preparePanelContext,
      }, Boolean(prepare))
      downloadBlob(blob, assetExportFilename(asset.asset_name, 'parquet'))
    }}>
      <div className="asset-dataframe-panel">
        {overrideIncompatible ? <OverrideIncompatibleNotice onReset={onPersistedStateChange ? handleResetOverrides : undefined} /> : null}
        <PrepareErrorsNotice errors={prepareErrors} />
        {prepareQuery.isLoading && !table ? <LoadingPlaceholder message="Preparing table view..." /> : null}
        {prepareQuery.isError ? (
          <div className="asset-panel-inline-notice error" role="alert">
            <p>{prepareQuery.error instanceof Error ? prepareQuery.error.message : 'Could not prepare the table view.'}</p>
            {previousTable ? <p>Showing the last successful preview. You can edit or clear rules in the column headers.</p> : null}
            {invalidRequest && !table ? <>
              {filters.map((filter) => (
                <button key={filter.column} type="button" className="secondary asset-inline-action" onClick={() => handleRemoveFilter(filter.column)}>
                  Remove filter on {filter.column}
                </button>
              ))}
              {highlights.map((rule, index) => (
                <button key={index} type="button" className="secondary asset-inline-action" onClick={() => setHighlights((current) => current.filter((_, i) => i !== index))}>
                  Remove highlight on {rule.column}
                </button>
              ))}
            </> : null}
          </div>
        ) : null}
        {table ? (
          <PreparedAssetTableSection
            table={table}
            maxTextLines={maxTextLines}
            columns={availableColumns}
            activeSort={resolvedSort}
            activeFilters={resolvedFilters}
            activeHighlights={resolvedHighlights}
            viewerMode={viewerMode}
            disabled={overrideIncompatible || prepareQuery.isFetching || prepareQuery.isPlaceholderData}
            totalRows={baseRows}
            displayedRows={displayedRows}
            columnCount={columnCount}
            pageInput={pageInput}
            pageCount={pageCount}
            isRefreshing={prepareQuery.isFetching}
            canGoPrevious={canGoPrevious}
            canGoNext={canGoNext}
            hasTemporarySelection={false}
            onPageInputChange={setPageInput}
            onCommitPageInput={commitPageInput}
            onResetPageInput={() => setPageInput(String(resolvedPage.index + 1))}
            onPageSizeChange={(size) => {
              setPageSize(size)
              setPageIndex(0)
            }}
            onFirstPage={() => setPageIndex(0)}
            onPreviousPage={() => setPageIndex((current) => Math.max(0, current - 1))}
            onNextPage={() => setPageIndex((current) => Math.min(pageCount - 1, current + 1))}
            onLastPage={() => setPageIndex(pageCount - 1)}
            onToggleSort={(column) => {
              setPageIndex(0)
              setSort((current) => nextSortForColumn(current, column))
            }}
            onApplyFilter={(filter) => {
              setPageIndex(0)
              setFilters((current) => upsertFilter(current, filter))
            }}
            onRemoveFilter={handleRemoveFilter}
            onApplyHighlights={(columnId, nextHighlights) => {
              setPageIndex(0)
              setHighlights((current) => replaceHighlightsForColumn(current, columnId, nextHighlights))
            }}
            onClearFilters={handleClearTableFilters}
          />
        ) : null}
      </div>
    </AssetPanelFrame>
  )
}
