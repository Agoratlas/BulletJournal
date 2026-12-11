import { useState } from 'react'
import { NOTE_COLORS, type NoteContent } from '../lib/note'
import { Modal } from './Dialogs'

export function EditNoteDialog({ creating, initial, onClose, onSave }: {
  creating: boolean
  initial: NoteContent
  onClose: () => void
  onSave: (content: NoteContent) => Promise<void>
}) {
  const [text, setText] = useState(initial.text)
  const [color, setColor] = useState(initial.color)
  const [busy, setBusy] = useState(false)

  return <Modal title={creating ? 'Create Note' : 'Edit Note'} onClose={onClose} contentClassName="area-editor-dialog-card">
    <form className="form-grid" onSubmit={async (event) => {
      event.preventDefault()
      if (busy) return
      setBusy(true)
      try {
        await onSave({ text, color })
      } finally {
        setBusy(false)
      }
    }}>
      <label>
        <span>Text (Markdown)</span>
        <textarea autoFocus rows={8} value={text} onChange={(event) => setText(event.target.value)} />
      </label>
      <div className="area-color-section">
        <span>Color</span>
        <div className="area-color-grid" role="group" aria-label="Note color">
          {(Object.keys(NOTE_COLORS) as NoteContent['color'][]).map((key) => (
            <button key={key} type="button" className="area-color-swatch note-swatch"
              style={{ backgroundColor: NOTE_COLORS[key] }} aria-label={key} title={key}
              aria-pressed={key === color} onClick={() => setColor(key)}>
              {key === color ? '✓' : null}
            </button>
          ))}
        </div>
      </div>
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onClose}>Cancel</button>
        <button type="submit" disabled={busy || (!creating && text === initial.text && color === initial.color)}>
          {busy ? 'Saving...' : creating ? 'Create note' : 'Save changes'}
        </button>
      </div>
    </form>
  </Modal>
}
