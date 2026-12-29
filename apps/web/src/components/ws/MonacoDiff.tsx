import { useLayoutEffect, useRef } from 'react';
import { DiffEditor, type DiffEditorProps, type MonacoDiffEditor } from '@monaco-editor/react';
import '../../monaco';

/** On a phone the code needs the width that the overview ruler and wide margins take. */
export const PHONE_DIFF: DiffEditorProps['options'] = {
  renderOverviewRuler: false, lineNumbersMinChars: 3, scrollbar: { verticalScrollbarSize: 8 },
};

/**
 * Monaco's diff view, closed in the order Monaco expects. On its own, @monaco-editor/react
 * disposes the two text models while the diff editor still shows them, and Monaco reports
 * "TextModel got disposed before DiffEditorWidget model got reset". Taking the models off the
 * editor first avoids that. A layout effect is cleaned up before the library's own (passive) one.
 */
export function MonacoDiff(props: DiffEditorProps) {
  const editor = useRef<MonacoDiffEditor | null>(null);
  useLayoutEffect(() => () => {
    const models = editor.current?.getModel();
    editor.current?.setModel(null);
    models?.original.dispose();
    models?.modified.dispose();
    editor.current = null;
  }, []);
  return (
    <DiffEditor
      {...props}
      onMount={(e, monaco) => {
        editor.current = e;
        props.onMount?.(e, monaco);
      }}
    />
  );
}
