import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createServer } from 'vite'

let dialogs
let NotebookAssetPanels
let PaletteDragPreview
let palettePreview
let creationTopLeft

before(async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } })
  try {
    dialogs = await server.ssrLoadModule('/src/components/Dialogs.tsx')
    ;({ NotebookAssetPanels } = await server.ssrLoadModule('/src/assets/NotebookAssetPanels.tsx'))
    ;({ PaletteDragPreview } = await server.ssrLoadModule('/src/components/BlockPalette.tsx'))
    ;({ palettePreview, creationTopLeft } = await server.ssrLoadModule('/src/lib/appHelpers.ts'))
  } finally {
    await server.close()
  }
})

test('dashboard form omits storage implementation notes but retains validation errors', () => {
  const props = { initialTitle: 'Overview', existingIds: [], onClose() {}, async onSave() {} }
  const markup = renderToStaticMarkup(React.createElement(dialogs.SaveDashboardDialog, props))
  assert.ok(markup.includes('Dashboard title'))
  assert.ok(markup.includes('Dashboard ID'))
  assert.equal(markup.includes('JSON'), false)
  assert.equal(markup.includes('field-note'), false)

  const invalid = renderToStaticMarkup(React.createElement(dialogs.SaveDashboardDialog, { ...props, initialTitle: '' }))
  assert.ok(invalid.includes('Dashboard title is required.'))
  assert.ok(invalid.includes('Dashboard ID is required.'))
  const duplicate = renderToStaticMarkup(React.createElement(dialogs.SaveDashboardDialog, { ...props, existingIds: ['overview'] }))
  assert.ok(duplicate.includes('This dashboard ID is already used by another block.'))
})

test('organizer form omits redundant display notes but retains duplicate-name errors', () => {
  const props = { suggestedName: 'records', existingNames: [], onClose() {}, async onCreate() {} }
  const markup = renderToStaticMarkup(React.createElement(dialogs.CreateOrganizerPortDialog, props))
  assert.ok(markup.includes('Port name'))
  assert.equal(markup.includes('Shown on both sides'), false)
  const duplicate = renderToStaticMarkup(React.createElement(dialogs.CreateOrganizerPortDialog, { ...props, existingNames: ['records'] }))
  assert.ok(duplicate.includes('This organizer already has a lane with that name.'))
})

test('constant creation offers one Dataset option and preserves a locked input type', () => {
  const props = { datasetTypes: ['Dataset', 'Documents', 'Posts'], onClose() {}, async onSave() {} }
  const markup = renderToStaticMarkup(React.createElement(dialogs.EditConstantDialog, { ...props, initialDataType: 'Dataset' }))
  assert.match(markup, /<option value="Dataset" selected="">Dataset<\/option>/)
  assert.doesNotMatch(markup, /value="(?:Documents|Posts)"/)
  assert.match(markup, /accept="\.parquet,/)

  const connected = renderToStaticMarkup(React.createElement(dialogs.EditConstantDialog, {
    ...props, initialDataType: 'Posts', allowTypeChange: false,
  }))
  assert.match(connected, /<option value="Posts" selected="">Dataset<\/option>/)
  assert.doesNotMatch(connected, /value="(?:Dataset|Documents)"/)
})

test('pipeline preview omits its redundant note and retains suffix guidance', () => {
  const props = { pipelineLabel: 'Example', existingIds: [], templateNodeIds: ['source'], suggestedSuffix: '', requireSuffix: false, onClose() {}, async onCreate() {} }
  const markup = renderToStaticMarkup(React.createElement(dialogs.CreatePipelineDialog, props))
  assert.ok(markup.includes('Resulting node IDs'))
  assert.ok(markup.includes('Optional. Leave blank'))
  assert.equal(markup.includes('Preview of the nodes created'), false)
})

test('palette previews size block content and snap the pipeline layout and origin', () => {
  const notebook = { ref: 'provider/report', kind: 'notebook', title: 'Report', input_count: 1, output_count: 3 }
  const pipeline = {
    ref: 'provider/workflow',
    kind: 'pipeline',
    definition: {
      nodes: [
        { id: 'report', kind: 'notebook', template_ref: notebook.ref },
        { id: 'organizer', kind: 'organizer', title: 'Organizer', ui: { organizer_ports: [{}, {}] } },
        { id: 'area', kind: 'area', title: 'Area' },
      ],
      layout: [
        { node_id: 'report', x: -3, y: 14 },
        { node_id: 'organizer', x: 402, y: 11 },
        { node_id: 'area', x: -32, y: -5, w: 660, h: 340 },
      ],
    },
  }
  const standalone = palettePreview({ kind: 'template', templateRef: notebook.ref }, [notebook])
  const { previewBlocks, previewSize } = palettePreview({ kind: 'pipeline', templateRef: pipeline.ref }, [pipeline, notebook])
  assert.deepEqual(standalone.previewSize, { width: 360, height: 261 })
  assert.deepEqual(previewBlocks.map(({ x, y, width, height }) => [x, y, width, height]), [
    [20, 20, 360, 261],
    [440, 20, 160, 80],
    [0, 0, 660, 340],
  ])
  assert.deepEqual(creationTopLeft({ x: 105, y: 237 }, previewSize), { x: -220, y: 60 })
})

test('pipeline drag previews use a compact Constant label and keep notebook titles', () => {
  const entry = {
    kind: 'pipeline',
    previewBlocks: [
      { key: 'config', title: 'Detailed pipeline configuration', kind: 'constant' },
      { key: 'report', title: 'Build report', kind: 'notebook' },
    ],
  }
  const markup = renderToStaticMarkup(React.createElement(PaletteDragPreview, { entry, transform: '' }))
  assert.ok(markup.includes('>Constant<'))
  assert.ok(markup.includes('>Build report<'))
  assert.ok(!markup.includes('Detailed pipeline configuration'))
})

test('asset loading and empty states use their headings without repeated explanations', () => {
  for (const ready of [false, true]) {
    const client = new QueryClient()
    try {
      if (ready) client.setQueryData(['node-assets', 'notebook'], [])
      const markup = renderToStaticMarkup(React.createElement(QueryClientProvider, { client },
        React.createElement(NotebookAssetPanels, { nodeId: 'notebook' }),
      ))
      assert.ok(markup.includes(ready ? 'No assets declared' : 'Loading assets'))
      assert.equal(markup.includes('<p>'), false)
    } finally {
      client.clear()
    }
  }
})
