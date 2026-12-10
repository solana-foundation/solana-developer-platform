/** One SSE block (`event:` and `data:` lines) as `{ event, data }`, or null without data. */
function parseServerSentEvent(block: string): { event: string; data: string } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  return data.length > 0 ? { event, data: data.join("\n") } : null;
}

/**
 * Split a Server-Sent Events byte stream into `{ event, data }` messages. The dashboard reads its
 * streams with `fetch` (through `dashboardRequest`, which adds the Project header) rather than
 * `EventSource`, so it parses the frames itself. Comments (`: keep-alive`) carry no data and are
 * skipped.
 */
export async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const message = parseServerSentEvent(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      if (message) yield message;
      boundary = buffer.indexOf("\n\n");
    }
  }
}
