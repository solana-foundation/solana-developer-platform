// What the adapters share: an error with the HTTP status that the adapter answers, and the JSON of
// an upstream API's answer.

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/// The JSON of `response`. A failed answer becomes a 502 that names `upstream`, its status, and its
/// body.
export async function upstreamJson(upstream, response) {
  const text = await response.text();

  if (!response.ok) throw httpError(502, `${upstream} answered ${response.status}: ${text}`);

  return JSON.parse(text);
}
