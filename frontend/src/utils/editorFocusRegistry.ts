// Tiny module-level registry that lets non-editor code request focus on a
// specific Monaco instance by node id. The DOM-selector path
// (querySelector('textarea.inputarea').focus()) is fragile because Monaco's
// internal focus state isn't always re-derived from a raw textarea focus
// event; calling editor.focus() through this registry uses Monaco's own
// API path instead.

type FocusFn = () => void;

const registry = new Map<string, FocusFn>();

/** Called by MonacoCodeEditor when it mounts. Returns a cleanup function the
 *  caller should invoke from a useEffect cleanup or unmount. */
export function registerEditorFocus(key: string, focus: FocusFn): () => void {
  registry.set(key, focus);
  return () => {
    if (registry.get(key) === focus) {
      registry.delete(key);
    }
  };
}

/** Focus the editor registered under `key`. Returns true if found. */
export function focusEditorByKey(key: string): boolean {
  const fn = registry.get(key);
  if (!fn) return false;
  fn();
  return true;
}
