import * as tls from "node:tls";

// Set Node's default trust before creating any HTTPS clients. Preserve
// bundled/extra certificates and add the OS store; certificate checks stay on.
if (typeof tls.getCACertificates === "function" && typeof tls.setDefaultCACertificates === "function") {
  tls.setDefaultCACertificates([...new Set([
    ...tls.getCACertificates("default"),
    ...tls.getCACertificates("system"),
  ])]);
}
