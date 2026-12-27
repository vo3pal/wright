const STUDIO_PREFIX = "studio:";

/** Build the safe Markdown target used for model-authored Studio mentions. */
export function studioReferenceHref(path: string): string {
  return `${STUDIO_PREFIX}${encodeURIComponent(path)}`;
}

/** Decode a Studio mention while rejecting control characters and junk URLs. */
export function studioReferencePath(value: string): string | null {
  if (!value.toLowerCase().startsWith(STUDIO_PREFIX)) return null;
  try {
    const path = decodeURIComponent(value.slice(STUDIO_PREFIX.length)).trim();
    if (!path || path.length > 1_024 || /[\u0000-\u001f\u007f<>]/.test(path)) return null;
    return path;
  } catch {
    return null;
  }
}

/** The last segment of a Studio path, which is the name people recognise. */
export function leafName(path: string): string {
  const slash = path.lastIndexOf("/");
  const tail = slash >= 0 ? path.slice(slash + 1).replace(/^\d+:/, "") : path.slice(path.lastIndexOf(".") + 1);
  try { return decodeURIComponent(tail) || path; } catch { return tail || path; }
}
