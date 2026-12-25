/**
 * An API-provided string renders as a link's `href` only through this gate.
 * `new URL` alone accepts `javascript:` and `data:` schemes, which a rendered
 * link would act on, and a URL can also smuggle credentials, which a customer
 * surface must never propagate. Upstreams validate their URLs at write time
 * where they own the value; this render boundary is shared by every surface,
 * so anything that is not a credential-free https URL is refused rather than
 * linked.
 */
export function isHttpsUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}
