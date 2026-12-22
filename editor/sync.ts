// Document sync layer between Orca's custom editor host and our NotebookDocument model.
// Uses cell-ID 3-way merge so outside edits (e.g. an Orca agent modifying another cell)
// combine cleanly without overwriting active cell edits or outputs.

import type { EditorSession } from 'orca/frame'
import {
  mergeNotebooks,
  parseNotebook,
  serializeNotebook,
  type NotebookDocument
} from '../shared/nbformat.ts'

export function startNotebookSync(): Promise<EditorSession<NotebookDocument>> {
  if (!orca.document) {
    return Promise.reject(new Error('orca.document is only available inside a custom editor frame.'))
  }
  return orca.document.session<NotebookDocument>({
    decode: (content) =>
      parseNotebook(content.kind === 'text' ? content.text : ''),
    encode: (doc) => ({
      kind: 'text',
      text: serializeNotebook(doc)
    }),
    merge: (base, outside, mine) => mergeNotebooks(base, outside, mine),
    debounceMs: 200
  })
}
