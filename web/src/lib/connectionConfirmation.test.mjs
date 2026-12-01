import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { createServer } from 'vite'

let approveConnections
let connectionTypesForOperations
before(async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } })
  try {
    ;({ approveConnections, connectionTypesForOperations } = await server.ssrLoadModule('/src/lib/connectionConfirmation.ts'))
  } finally {
    await server.close()
  }
})

const catalog = [
  { id: 'Dataset', ancestors: [], tabular: true, compatibility: { Dataset: 'guaranteed', Posts: 'conditional' } },
  { id: 'Posts', ancestors: ['Dataset'], tabular: true, compatibility: { Dataset: 'guaranteed', Posts: 'guaranteed', Users: 'incompatible' } },
]
const snapshot = {
  project: { id: 'test' }, type_catalog: catalog,
  validation_issues: [], notices: [], artifacts: [], runs: [], checkpoints: [], templates: [],
  graph: { meta: {}, layout: [], edges: [], nodes: [
    { id: 'source', kind: 'notebook', interface: { issues: [], inputs: [], outputs: [{ name: 'posts', data_type: 'Dataset' }] } },
    { id: 'target', kind: 'notebook', interface: { issues: [], inputs: [{ name: 'posts', data_type: 'Posts' }], outputs: [] } },
    { id: 'organizer', kind: 'organizer', ui: { organizer_ports: [] } },
  ] },
}
const edge = { type: 'add_edge', source_node: 'source', source_port: 'posts', target_node: 'target', target_port: 'posts' }

for (const confirmed of [true, false]) {
  test(`conditional edge waits before saving; ${confirmed ? 'confirm saves once' : 'cancel saves nothing'}`, async () => {
    let answer
    let saved = 0
    let prompts = 0
    const save = async () => {
      if (await approveConnections(connectionTypesForOperations(snapshot, [edge]), catalog, (message) => {
        prompts++
        assert.equal(message, 'You are connecting a generic `Dataset` artifact to an input that expects its subclass `Posts`. Be aware that runtime checks will prevent execution if the actual artifact is not compatible with `Posts`.')
        return new Promise((resolve) => { answer = resolve })
      })) saved++
    }
    const pending = save()
    assert.equal(saved, 0)
    assert.equal(prompts, 1)
    answer(confirmed)
    await pending
    assert.equal(saved, confirmed ? 1 : 0)
  })
}

test('inferred exact types and guaranteed widening never prompt; incompatible types stay blocked', async () => {
  const noPrompt = async () => { assert.fail('unnecessary confirmation') }
  assert.equal(await approveConnections([{ source: 'Posts', target: 'Posts' }], catalog, noPrompt), true)
  assert.equal(await approveConnections([{ source: 'Posts', target: 'Dataset' }], catalog, noPrompt), true)
  assert.equal(await approveConnections([{ source: 'Posts', target: 'Users' }], catalog, noPrompt), false)
  assert.equal(await approveConnections([{ source: 'Posts', target: 'Users' }], catalog, noPrompt, true), false)
})

test('pipeline edges are trusted; draft materialization and history do not prompt twice', async () => {
  const noPrompt = async () => { assert.fail('unnecessary confirmation') }
  assert.deepEqual(connectionTypesForOperations(snapshot, [{ type: 'add_pipeline_template', template_ref: 'provider/pipeline' }]), [])
  assert.equal(await approveConnections([{ source: 'Dataset', target: 'Posts' }], catalog, noPrompt, true), true)
  assert.deepEqual(connectionTypesForOperations({ ...snapshot, graph: { ...snapshot.graph, edges: [{ ...edge, id: 'existing' }] } }, [edge]), [])
})

test('organizer lanes and newly declared draft inputs use prospective types', () => {
  const organizerOperations = [
    { type: 'update_organizer_ports', node_id: 'organizer', ports: [{ key: 'lane', name: 'Posts', data_type: 'Posts' }] },
    { ...edge, target_node: 'organizer', target_port: 'lane' },
  ]
  assert.deepEqual(connectionTypesForOperations(snapshot, organizerOperations), [{ source: 'Dataset', target: 'Posts' }])
  const draftOperations = [
    { type: 'add_notebook_node', node_id: 'draft', title: 'Draft', inputs: [{ name: 'input', data_type: 'Posts' }] },
    { ...edge, target_node: 'draft', target_port: 'input' },
  ]
  assert.deepEqual(connectionTypesForOperations(snapshot, draftOperations), [{ source: 'Dataset', target: 'Posts' }])
})
