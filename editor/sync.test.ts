import { assert, describe, mockEditorHost, test } from 'orca/testing'
import { parseNotebook, serializeNotebook } from '../shared/nbformat.ts'
import { startNotebookSync } from './sync.ts'

const INITIAL_NB = JSON.stringify(
  {
    cells: [
      {
        cell_type: 'code',
        execution_count: 1,
        id: 'c1',
        metadata: {},
        outputs: [],
        source: ['const a = 1;\n']
      },
      {
        cell_type: 'code',
        execution_count: null,
        id: 'c2',
        metadata: {},
        outputs: [],
        source: ['console.log(a);\n']
      }
    ],
    metadata: {
      kernelspec: { display_name: 'Bun (JS/TS)', language: 'typescript', name: 'bun' }
    },
    nbformat: 4,
    nbformat_minor: 5
  },
  null,
  2
)

describe('editor notebook sync', () => {
  test('decodes, edits, and 3-way merges concurrent outside agent edits by cell id', async () => {
    const host = mockEditorHost({ text: INITIAL_NB })
    const session = await startNotebookSync()

    try {
      assert.equal(session.value.cells.length, 2)
      assert.equal(session.value.cells[0].source, 'const a = 1;\n')

      // Local edit: update cell c1
      const localDoc = {
        ...session.value,
        cells: session.value.cells.map((c) =>
          c.id === 'c1' ? { ...c, source: 'const a = 99;\n' } : c
        )
      }
      session.change(localDoc)

      // Outside agent edit lands first: updates cell c2 and appends cell c3
      const outsideDoc = parseNotebook(INITIAL_NB)
      outsideDoc.cells[1].source = 'console.log("from agent", a);\n'
      outsideDoc.cells.push({
        id: 'c3',
        cell_type: 'markdown',
        source: '## Added by agent',
        metadata: {},
        execution_count: null,
        outputs: []
      })
      host.conflictNext(serializeNotebook(outsideDoc))

      await host.flush()

      const finalDoc = parseNotebook(host.text ?? '')
      assert.equal(finalDoc.cells.length, 3)
      assert.equal(finalDoc.cells.find((c) => c.id === 'c1')?.source, 'const a = 99;\n')
      assert.equal(
        finalDoc.cells.find((c) => c.id === 'c2')?.source,
        'console.log("from agent", a);\n'
      )
      assert.equal(finalDoc.cells.find((c) => c.id === 'c3')?.source, '## Added by agent')
    } finally {
      session.dispose()
      host.dispose()
    }
  })
})
