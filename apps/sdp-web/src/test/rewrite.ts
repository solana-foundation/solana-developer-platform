/**
 * What a proxy rewrite sends on: its destination and exactly the request
 * headers Next forwards with it. A rewrite whose request headers were not
 * replaced would forward every inbound header, so it is an error here. Next
 * skips an override that names no header, so an empty list is one too.
 */
export function forwardedRequest(response: unknown): {
  url: string;
  headers: Record<string, string>;
} {
  if (!(response instanceof Response)) {
    throw new Error("proxy returned no response");
  }
  const url = response.headers.get("x-middleware-rewrite");
  if (url === null) {
    throw new Error("proxy did not rewrite the request");
  }
  const names = response.headers.get("x-middleware-override-headers");
  if (names === null || names === "") {
    throw new Error("rewrite forwards every inbound request header");
  }
  const headers: Record<string, string> = {};
  for (const name of names.split(",").filter(Boolean)) {
    const value = response.headers.get(`x-middleware-request-${name}`);
    if (value === null) {
      throw new Error(`rewrite is missing the forwarded value for ${name}`);
    }
    headers[name] = value;
  }
  return { url, headers };
}
