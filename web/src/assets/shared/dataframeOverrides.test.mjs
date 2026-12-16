import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createServer } from 'vite'

let DataFrameAssetPanel
let ApiError
let DataFrameCellText
let ArtifactCard
let PortLabel
let layout
let modifiers
let transfer
let viewportPopoverPlacement

before(async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } })
  try {
    ;({ DataFrameAssetPanel } = await server.ssrLoadModule('/src/assets/panels/DataFrameAssetPanel.tsx'))
    ;({ ApiError } = await server.ssrLoadModule('/src/lib/api.ts'))
    ;({ DataFrameCellText } = await server.ssrLoadModule('/src/assets/shared/table.tsx'))
    ;({ viewportPopoverPlacement } = await server.ssrLoadModule('/src/components/ViewportPopover.tsx'))
    ;({ ArtifactCard } = await server.ssrLoadModule('/src/components/ArtifactCard.tsx'))
    ;({ PortLabel } = await server.ssrLoadModule('/src/components/PortLabel.tsx'))
    layout = await server.ssrLoadModule('/src/assets/shared/layout.tsx')
    modifiers = await server.ssrLoadModule('/src/assets/shared/modifiers.ts')
    transfer = await server.ssrLoadModule('/src/assets/shared/overrideTransfer.ts')
  } finally {
    await server.close()
  }
})

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements)
  if (!React.isValidElement(tree)) return []
  return [tree, ...elements(tree.props.children)]
}

function capture(Component, props, client = new QueryClient()) {
  let tree
  function Wrapper() {
    tree = Component(props)
    return null
  }
  renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(Wrapper)))
  return tree
}

test('a dashboard offers to remove a saved filter when its first prepare fails', async (t) => {
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } })
  t.after(() => client.clear())
  const props = {
    nodeId: 'notebook',
    asset: { asset_name: 'table', default_modifiers: {}, modifier_schema: [], current_asset_version_id: 1 },
    panelInfo: { panelId: 'notebook/table' },
    persistedState: { modifier_overrides: { filters: [{ kind: 'regex', column: 'country', pattern: '(?!France)' }] }, override_schema_hash: null },
    prepare: async () => { throw new ApiError('Invalid regex for column `country`', 400) },
  }
  capture(DataFrameAssetPanel, props, client)
  const query = client.getQueryCache().find({ queryKey: ['asset-prepare'], exact: false })
  await client.prefetchQuery(query.options)
  const tree = capture(DataFrameAssetPanel, props, client)
  const alert = elements(tree).find((element) => element.props.role === 'alert')
  assert.match(renderToStaticMarkup(alert), /Invalid regex for column `country`/)
  assert.ok(elements(alert).some((element) => element.type === 'button' && element.props.children.join('') === 'Remove filter on country'))
})

test('DataFrame override menu restores saved lines and supports reset, import, and export', () => {
  for (const publishedDefault of [1, 4]) {
    for (const savedLines of [undefined, 2, 10]) {
      const tree = capture(DataFrameAssetPanel, {
        nodeId: 'notebook',
        asset: {
          asset_name: 'table', definition: { max_text_lines: publishedDefault },
          default_modifiers: {}, modifier_schema: [], current_asset_version_id: null,
        },
        panelInfo: { panelId: 'notebook/table' },
        persistedState: savedLines === undefined ? null : {
          modifier_overrides: { max_text_lines: savedLines }, override_schema_hash: null,
        },
      })
      const expected = savedLines ?? publishedDefault
      assert.equal(tree.props.settingsTitle, 'Modifier overrides')
      assert.equal(tree.props.settingsActive, expected !== publishedDefault)
      const settings = elements(tree.props.settingsBody)
      const slider = settings.find((element) => element.type === 'input' && element.props.type === 'range')
      assert.equal(slider.props.value, expected)
      assert.equal(slider.props.min, 1)
      assert.equal(slider.props.max, 10)
      assert.equal(slider.props.step, 1)
      assert.equal(settings.find((element) => element.type === 'strong').props.children, expected)
      const actions = settings.find((element) => element.type === layout.SettingsOverrideActions)
      assert.ok(actions)
      assert.deepEqual(actions.props.values, { max_text_lines: expected })
      const imported = transfer.parseSettingsOverrides('{"max_text_lines":10}', actions.props.schema, ['max_text_lines'])
      assert.deepEqual(imported.modifier_overrides, { max_text_lines: 10 })
      for (const value of [0, 11, 1.5, true]) {
        assert.throws(() => transfer.parseSettingsOverrides(JSON.stringify({ max_text_lines: value }), actions.props.schema, ['max_text_lines']))
      }
    }
  }
})

test('published highlights default to cell scope without becoming dashboard overrides', () => {
  const rule = { kind: 'range', column: 'avg_vote', upper: 5, highlight_color: '#ef4444' }
  const defaults = { highlights: [rule] }
  const table = modifiers.initialTableStateFromModifiers(defaults, {})
  assert.deepEqual(table.highlights, [{ ...rule, lower: null, value_type: undefined, highlight_scope: 'cell' }])
  assert.deepEqual(modifiers.buildModifierOverridesRecord({ highlights: table.highlights }, defaults), {})
  assert.deepEqual(modifiers.buildModifierOverridesRecord({ highlights: [] }, defaults), { highlights: [] })
})

test('DataFrame artifact previews expose the menu without a persistence callback', (t) => {
  const originalWindow = globalThis.window
  globalThis.window = {}
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  })
  const artifactTree = ArtifactCard({ artifact: {
    node_id: 'notebook', artifact_name: 'frame', data_type: 'pandas.DataFrame',
    current_version_id: 1, state: 'fresh', preview: { kind: 'dataframe', rows: 2, column_names: ['text'] },
  } })
  const preview = elements(artifactTree).find((element) => element.type === DataFrameAssetPanel)
  assert.ok(preview)
  assert.equal(preview.props.persistedState, null)
  assert.equal(preview.props.onPersistedStateChange, undefined)
  assert.equal(typeof preview.props.prepare, 'function')
  const tree = capture(DataFrameAssetPanel, { ...preview.props, asset: { ...preview.props.asset, current_asset_version_id: null } })
  assert.ok(tree.props.settingsBody)
  assert.equal(tree.props.settingsActive, false)
})

test('DataFrame links preserve original Unicode text and require absolute HTTP(S) URLs', () => {
  const accentedUrl = 'https://example.org/café'
  for (const text of [accentedUrl, accentedUrl.normalize('NFD'), 'https://example.org', 'HTTP://example.org:80/path']) {
    const cell = DataFrameCellText({ text })
    assert.equal(cell.type, 'a')
    assert.equal(cell.props.href, text)
    assert.equal(cell.props.children, text)
    assert.equal(cell.props.target, '_blank')
  }
  for (const text of ['//example.org/café', '/café', 'https:example.org', 'https:///example.org', 'https://', 'https://example.org:invalid', 'See https://example.org', 'https://example.org/a b', 'ftp://example.org', 'javascript:alert(1)']) {
    assert.equal(DataFrameCellText({ text }), text)
  }
})

test('asset popovers fit narrow viewports and give tall settings the larger vertical space', () => {
  const viewport = { width: 300, height: 220 }
  const panel = { width: 270, height: 45 }
  assert.deepEqual(viewportPopoverPlacement({ top: 40, right: 60, bottom: 54 }, panel, viewport), {
    left: 8, top: 62, bottom: null, maxHeight: 150,
  })
  assert.deepEqual(viewportPopoverPlacement({ top: 156, right: 310, bottom: 170 }, panel, viewport), {
    left: 22, top: null, bottom: 72, maxHeight: 140,
  })
  assert.deepEqual(viewportPopoverPlacement({ top: 120, right: 280, bottom: 134 }, { ...panel, height: 360 }, viewport), {
    left: 10, top: null, bottom: 108, maxHeight: 104,
  })
})

test('typed dataset artifacts use the table viewer, concrete labels, scoped annotations, and tabular downloads', (t) => {
  const originalWindow = globalThis.window
  globalThis.window = {}
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
  })
  const description = {
    type: 'InstalledTable', primary_key: 'key',
    columns: { key: { annotations: { domain: 'column-only' } }, other: { required: false } },
    annotations: { arbitrary: [{ flag: false, count: 0, absent: null }], selected_text: 'other' },
  }
  const artifact = {
    node_id: 'notebook', artifact_name: 'dataset', data_type: 'InstalledTable',
    current_version_id: 1, state: 'ready', size_bytes: 12,
    preview: { kind: 'dataframe', rows: 2, columns: 1, column_names: ['key'], sample: [] },
    dataset_description: description,
  }
  for (const metadata of [{ tabular: true }, { capabilities: ['tabular'] }, {}, { dataset_description: undefined, preview: { ...artifact.preview, tabular: true, description } }]) {
    const tree = ArtifactCard({ artifact: { ...artifact, ...metadata }, typeCatalog: [{ id: 'InstalledTable', ancestors: ['Dataset'], tabular: true, compatibility: {} }] })
    const all = elements(tree)
    const preview = all.find((element) => element.type === DataFrameAssetPanel)
    assert.ok(preview)
    assert.equal(preview.props.asset.definition.row_count, 2)
    assert.deepEqual(preview.props.asset.definition.table_columns, ['key'])
    assert.ok(all.some((element) => element.props.className === 'artifact-type' && element.props.children === 'InstalledTable'))
    assert.equal(all.find((element) => element.props.className === 'artifact-type').props.style.color, '#4ade80')
    const downloads = all.filter((element) => element.type === 'a')
    assert.ok(downloads.some((element) => element.props.children === 'Download Parquet'))
    assert.ok(downloads.some((element) => element.props.href.endsWith('?format=csv')))
    assert.ok(downloads.some((element) => element.props.href.endsWith('?format=xlsx')))
    const sample = renderToStaticMarkup(React.createElement(ArtifactCard, { artifact: {
      ...artifact, ...metadata, current_version_id: null,
      preview: { ...artifact.preview, ...metadata.preview, column_names: ['key', 'other'] },
    } }))
    assert.match(sample, /aria-label="key, primary key, annotations"/)
    assert.doesNotMatch(sample, /aria-label="other, annotations"/)
    assert.match(sample, /<summary>Dataset annotations<\/summary>/)
    const expectedJson = JSON.stringify(description.annotations, null, 2)
    assert.ok(sample.includes(renderToStaticMarkup(React.createElement('pre', { className: 'code-block' }, expectedJson))))
    assert.doesNotMatch(sample, /column-only/)
  }
  for (const dataset_description of [undefined, { annotations: {} }]) {
    const sample = renderToStaticMarkup(React.createElement(ArtifactCard, { artifact: { ...artifact, dataset_description, current_version_id: null } }))
    assert.doesNotMatch(sample, /Dataset annotations|dataset-column-trigger/)
  }
  const large = elements(ArtifactCard({ artifact: { ...artifact, tabular: true, size_bytes: 100_000_001 } }))
  assert.equal(large.filter((element) => element.type === 'a').length, 1)
})

test('conditional candidates keep their normal port name, type label and tooltip', () => {
  const props = { name: 'posts', dataType: 'InstalledTable', className: 'rf-port-copy', showTypeDot: true }
  const notice = 'You are connecting a generic `Dataset` artifact to an input that expects its subclass `InstalledTable`.'
  const conditional = renderToStaticMarkup(React.createElement(PortLabel, { ...props, compatibilityNotice: notice }))
  const resting = renderToStaticMarkup(React.createElement(PortLabel, props))
  assert.equal(conditional, resting)
  assert.ok(conditional.includes('port-type-text'))
  assert.ok(conditional.includes('InstalledTable'))
  assert.equal(resting.includes('port-compatibility-notice'), false)
  assert.equal(resting.includes('Requires a runtime'), false)
})

test('shared chart override UI exposes angle and font size on both axes', () => {
  const defaults = modifiers.defaultBarChartChartOverrides({}, [])
  for (const [axis, expectedAngle] of [[defaults.xAxis, 45], [defaults.yAxis, 0]]) {
    let updated
    const tree = capture(layout.AxisOverridesSection, {
      title: 'Axis', overrides: axis, defaultOverrides: axis, defaultLabel: 'Axis',
      onChange: (value) => { updated = value },
    })
    const labels = elements(tree).filter((element) => element.type === 'label')
    const angleField = labels.find((label) => elements(label).some((element) => element.type === 'span' && element.props.children === 'Tick angle'))
    const select = elements(angleField).find((element) => element.type === 'select')
    assert.equal(select.props.value, expectedAngle)
    select.props.onChange({ target: { value: '90' } })
    assert.equal(updated.tickAngle, 90)
    const fontField = labels.find((label) => elements(label).some((element) => element.type === 'span' && element.props.children === 'Tick font size'))
    assert.ok(fontField)
  }
})
