import assert from 'node:assert/strict'
import { test } from 'node:test'
import { conditionalConnectionNotice, isTabularArtifact, typeCompatibility, typesCompatible } from './typeCompatibility.ts'

// Deliberately non-provider names: frontend behavior comes from the installed
// catalog rather than a second hierarchy maintained in TypeScript.
const catalog = [
  { id: 'Table', ancestors: [], tabular: true, compatibility: { Table: 'guaranteed', SpecializedTable: 'conditional' } },
  { id: 'SpecializedTable', ancestors: ['Table'], tabular: true, compatibility: { Table: 'guaranteed', SpecializedTable: 'guaranteed', OtherTable: 'incompatible' } },
]

test('catalog determines directional compatibility and ordinary admissibility', () => {
  assert.equal(typeCompatibility('SpecializedTable', 'Table', catalog), 'guaranteed')
  assert.equal(typeCompatibility('Table', 'SpecializedTable', catalog), 'conditional')
  assert.equal(typesCompatible('Table', 'SpecializedTable', catalog), true)
  assert.equal(typesCompatible('SpecializedTable', 'OtherTable', catalog), false)
  assert.equal(conditionalConnectionNotice('Table', 'SpecializedTable', catalog), 'You are connecting a generic `Table` artifact to an input that expects its subclass `SpecializedTable`. Be aware that runtime checks will prevent execution if the actual artifact is not compatible with `SpecializedTable`.')
  assert.equal(conditionalConnectionNotice('SpecializedTable', 'Table', catalog), null)
})

test('non-dataset and missing-catalog types preserve exact-equality behavior', () => {
  assert.equal(typesCompatible('int', 'int'), true)
  assert.equal(typesCompatible('int', 'float', catalog), false)
  for (const source of ['object', 'pandas.DataFrame', 'Documents']) {
    assert.equal(typesCompatible(source, 'SpecializedTable', catalog), false)
  }
})

test('table viewing uses artifact or catalog capabilities, not provider names', () => {
  assert.equal(isTabularArtifact({ data_type: 'Table' }, catalog), true)
  assert.equal(isTabularArtifact({ data_type: 'Unknown', capabilities: ['tabular'] }), true)
  assert.equal(isTabularArtifact({ data_type: 'Unknown', tabular: true }), true)
  assert.equal(isTabularArtifact({ data_type: 'Unknown', preview: { kind: 'dataframe', tabular: true } }), true)
  assert.equal(isTabularArtifact({ data_type: 'pandas.DataFrame' }), true)
  assert.equal(isTabularArtifact({ data_type: 'UnregisteredPosts' }), false)
  assert.equal(isTabularArtifact({ data_type: 'object' }), false)
})
