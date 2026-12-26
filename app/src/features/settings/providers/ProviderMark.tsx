import { Server } from "lucide-react";
import { STATUS_LABEL, type ProviderDefinition, type ProviderStatus } from "./providerCatalog";

/** The provider's mark, drawn bare: no tile, border or tint behind it. */
export function ProviderMark({ provider }: { provider: ProviderDefinition }) {
  return (
    <span className="provider-mark" aria-hidden="true">
      {provider.icon ? (
        <img
          src={provider.icon}
          alt=""
          width={20}
          height={20}
          className={provider.monochrome ? "ai-brand-icon--mono" : undefined}
        />
      ) : (
        <Server size={18} strokeWidth={1.65} />
      )}
    </span>
  );
}

/** A row's state in plain coloured text. */
export function ProviderStatusText({ status }: { status: ProviderStatus }) {
  return <span className={`provider-status is-${status}`}>{STATUS_LABEL[status]}</span>;
}
