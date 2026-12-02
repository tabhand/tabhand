// A composer built the way X's post box is: a Draft.js editor. What Draft.js inserts is what the
// clipboard event carried, so the editor's text says whether the clipboard was shaped like a real
// copy. The page also reports the event itself, before Draft.js reads it.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { Editor, EditorState } from 'draft-js';

const report = (name, data) =>
  fetch(`/report/${name}`, { method: 'POST', body: JSON.stringify(data) }).catch(() => {});

function Composer() {
  const [editorState, setEditorState] = React.useState(() => EditorState.createEmpty());
  return (
    <Editor
      editorState={editorState}
      placeholder="Post text"
      ariaLabel="Post text"
      onChange={(next) => {
        setEditorState(next);
        report('draft', { text: next.getCurrentContent().getPlainText() });
      }}
    />
  );
}

createRoot(document.getElementById('composer')).render(<Composer />);

// The clipboard as the editor's own paste handler sees it.
document.addEventListener(
  'paste',
  (event) => {
    const clipboard = event.clipboardData;
    report('draft-event', {
      types: clipboard ? [...clipboard.types].join(',') : '',
      text: clipboard ? clipboard.getData('text/plain') : '',
      html: clipboard ? clipboard.getData('text/html') : '',
      files: clipboard ? [...clipboard.files].map((file) => `${file.name} ${file.type}`).join(',') : '',
    });
  },
  true,
);
