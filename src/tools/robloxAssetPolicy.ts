// Checks for explicit markers in text, not for codes or links in image pixels.
export function mentionsQrCode(text: string): boolean {
  return /(?:^|[^a-z0-9])q[\s._-]*r[\s._-]*codes?(?=$|[^a-z0-9])/i.test(text);
}

export function hasOffsiteWebUrl(text: string): boolean {
  for (const [url] of text.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi)) {
    try {
      const bare = url.replace(/[.,!?)\]}]+$/, "");
      const host = new URL(/^www\./i.test(bare) ? `https://${bare}` : bare).hostname.toLowerCase().replace(/\.$/, "");
      if (host === "roblox.com" || host.endsWith(".roblox.com")) continue;
    } catch { /* A malformed web link does not belong in asset metadata either. */ }
    return true;
  }
  return false;
}
