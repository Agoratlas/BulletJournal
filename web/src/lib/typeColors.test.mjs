import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { TYPE_COLORS, typeColor } from './typeColors.ts'

const catalog = [
  { id: 'Dataset', ancestors: [], tabular: true, compatibility: {} },
  { id: 'InstalledTable', ancestors: ['Dataset'], tabular: true, compatibility: {} },
  { id: 'SpecializedTable', ancestors: ['InstalledTable', 'Dataset'], tabular: true, compatibility: {} },
  { id: 'OtherTable', ancestors: [], tabular: true, compatibility: {} },
]

test('Dataset and registered semantic descendants share green', () => {
  assert.equal(typeColor('Dataset'), '#4ade80')
  for (const id of ['Dataset', 'InstalledTable', 'SpecializedTable']) {
    assert.equal(typeColor(id, catalog), '#4ade80')
  }
})

test('type colors do not infer dataset ancestry from names or table capabilities', () => {
  for (const id of ['Unknown', 'OtherTable', 'UnregisteredPosts', 'DatasetLookalike']) {
    assert.equal(typeColor(id, catalog), TYPE_COLORS.object)
  }
  assert.equal(typeColor('InstalledTable'), TYPE_COLORS.object)
  assert.equal(typeColor('pandas.DataFrame', catalog), '#009dff')
  for (const [id, color] of Object.entries(TYPE_COLORS)) {
    assert.equal(typeColor(id, catalog), color)
  }
})

let PortLabel
let PortPill
let NotebookInputDialog
let NodeInspector

before(async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } })
  try {
    ;({ PortLabel } = await server.ssrLoadModule('/src/components/PortLabel.tsx'))
    ;({ PortPill } = await server.ssrLoadModule('/src/components/PortPill.tsx'))
    ;({ NotebookInputDialog } = await server.ssrLoadModule('/src/components/NotebookInputDialog.tsx'))
    ;({ NodeInspector } = await server.ssrLoadModule('/src/components/NodeInspector.tsx'))
  } finally {
    await server.close()
  }
})

test('port labels and pills use the registered dataset color on both sides', () => {
  for (const dataType of ['Dataset', 'InstalledTable', 'SpecializedTable']) {
    for (const side of ['input', 'output']) {
      const props = { name: 'table', dataType, typeCatalog: catalog }
      const label = renderToStaticMarkup(React.createElement(PortLabel, {
        ...props, className: 'port-copy', showTypeDot: true,
        typeDotPosition: side === 'input' ? 'before' : 'after',
      }))
      assert.ok(label.includes('background-color:#4ade80'))
      assert.ok(label.includes(dataType))
      const pill = renderToStaticMarkup(React.createElement(PortPill, { ...props, side }))
      assert.ok(pill.includes('background-color:#4ade80'))
    }
  }
})

test('notebook input type UI uses the registered dataset color', () => {
  let tree
  function Capture() {
    tree = NotebookInputDialog({
      input: { name: 'table', dataType: 'SpecializedTable', description: '', defaultToNone: false },
      typeCatalog: catalog, existingIds: [], onClose() {}, onSave() {},
    })
    return null
  }
  renderToStaticMarkup(React.createElement(Capture))
  const title = renderToStaticMarkup(tree.props.title)
  assert.ok(title.includes('background-color:#4ade80'))
  assert.ok(title.includes('SpecializedTable'))
})

test('inspector input and output indicators use dataset ancestry', () => {
  const node = {
    id: 'notebook', title: 'Notebook', kind: 'notebook', state: 'idle',
    interface: {
      inputs: [{ name: 'input', data_type: 'InstalledTable', has_default: false }],
      outputs: [{ name: 'output', data_type: 'SpecializedTable' }],
    },
  }
  const markup = renderToStaticMarkup(React.createElement(NodeInspector, {
    node, snapshot: { graph: { nodes: [node], edges: [] }, artifacts: [], templates: [], type_catalog: catalog },
    serverNowMs: 0, serverNowClientAnchorMs: 0, nodeActions: [],
    assetCounts: { pending: 0, stale: 0, ready: 0 }, existingNodeIds: ['notebook'], onRenameNode() {},
  }))
  assert.equal(markup.split('background-color:#4ade80').length - 1, 2)
})
