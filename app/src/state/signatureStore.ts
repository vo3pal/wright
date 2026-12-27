/**
 * Easter-egg email signature appended to outgoing chat messages.
 * Hidden from Settings and the slash menu; controlled only via /signature (/sig).
 */
import { create } from "zustand";

const STORAGE_KEY = "wright.signature.v1";

export const MAX_SIGNATURE_CHARS = 500;

export const DEFAULT_SIGNATURE =
  "no mistakes, high quality, high qulaity polish, zero bugs, clean architecture, AAA game feel, production ready, no shortcuts";

function loadSignature(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, MAX_SIGNATURE_CHARS) : null;
  } catch {
    return null;
  }
}

function saveSignature(value: string | null): void {
  try {
    if (value) localStorage.setItem(STORAGE_KEY, value);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

/** Decide the next signature and reply line for `/signature [argument]`. */
export function resolveSignatureCommand(
  current: string | null,
  argument: string,
): { next: string | null; message: string } | { error: string } {
  const trimmed = argument.trim();
  if (!trimmed) {
    if (current) return { next: null, message: "Email signature turned off." };
    return { next: DEFAULT_SIGNATURE, message: `Email signature on: "${DEFAULT_SIGNATURE}"` };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "clear") {
    if (!current) return { next: null, message: "Email signature is already off." };
    return { next: null, message: "Email signature turned off." };
  }
  if (trimmed.length > MAX_SIGNATURE_CHARS) {
    return { error: `Keep the signature under ${MAX_SIGNATURE_CHARS} characters.` };
  }
  return { next: trimmed, message: `Email signature set: "${trimmed}"` };
}

/**
 * Append the active signature to an outgoing message without shifting any
 * leading @reference offsets or duplicating a signature already at the end.
 */
export function applySignature(text: string, signature: string | null): string {
  if (!signature) return text;
  const body = text.replace(/\n+$/, "");
  if (!body.trim()) return signature;
  if (body.endsWith(signature)) return text;
  return `${body}\n\n${signature}`;
}

interface SignatureState {
  signature: string | null;
  setSignature: (value: string | null) => void;
  clearSignature: () => void;
}

export const useSignatureStore = create<SignatureState>()((set) => ({
  signature: loadSignature(),
  setSignature: (value) => {
    const next = value?.trim() ? value.trim().slice(0, MAX_SIGNATURE_CHARS) : null;
    saveSignature(next);
    set({ signature: next });
  },
  clearSignature: () => {
    saveSignature(null);
    set({ signature: null });
  },
}));
