/** The tool row owns the disclosure and failure label. Keep its diagnostic
 * body plain, using the same typography as other activity details. */
export function ToolErrorNotice({ error }: { error: string }) {
  return <div className="tool-error-notice selectable" role="status">{error}</div>;
}
