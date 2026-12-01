import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createServer } from 'vite'

let dialogs
let NotebookAssetPanels

before(async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } })
  try {
    dialogs = await server.ssrLoadModule('/src/components/Dialogs.tsx')
    ;({ NotebookAssetPanels } = await server.ssrLoadModule('/src/assets/NotebookAssetPanels.tsx'))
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

test('pipeline preview omits its redundant note and retains suffix guidance', () => {
  const props = { pipelineLabel: 'Example', existingIds: [], templateNodeIds: ['source'], suggestedSuffix: '', requireSuffix: false, onClose() {}, async onCreate() {} }
  const markup = renderToStaticMarkup(React.createElement(dialogs.CreatePipelineDialog, props))
  assert.ok(markup.includes('Resulting node IDs'))
  assert.ok(markup.includes('Optional. Leave blank'))
  assert.equal(markup.includes('Preview of the nodes created'), false)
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
