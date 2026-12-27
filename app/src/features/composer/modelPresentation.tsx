import { useState } from "react";
import type { OpenRouterModel } from "@/protocol/messages";
import { modelIconRegistry } from "./modelIconAssets";
import { modelBrandInitials, resolveModelBrand } from "./modelIcons";

/**
 * Bare brand marks with a stable author monogram for missing artwork. A bare
 * model id is enough to find a mark before its catalog entry has arrived.
 */
export function BrandMark({ model, size = 16 }: { model: OpenRouterModel | string; size?: number }) {
  const identity = typeof model === "string" ? { id: model, provider: "", name: model } : model;
  const brand = resolveModelBrand(identity, modelIconRegistry);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return brand && brand.src !== failedSrc ? (
    <img
      src={brand.src}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailedSrc(brand.src)}
      className={`shrink-0 object-contain ${brand.monochrome ? "ai-brand-icon--mono" : ""}`}
    />
  ) : (
    <span className="model-fallback text-muted" aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.45)) }}>
      {modelBrandInitials(identity)}
    </span>
  );
}
