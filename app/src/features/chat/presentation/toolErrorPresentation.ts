export function studioPathName(path: string): string {
  if (!path.startsWith("/")) return path.split(".").at(-1) ?? path;
  const segment = path.split("/").at(-1)?.replace(/^\d+:/u, "") ?? path;
  try { return decodeURIComponent(segment); } catch { return segment; }
}
