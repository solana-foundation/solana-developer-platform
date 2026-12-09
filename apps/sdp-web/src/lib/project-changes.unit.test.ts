// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import * as dashboardFetch from "./dashboard-fetch";
import { resetProjectChangesForTests, subscribeToProjectChanges } from "./project-changes";

let transport: MockInstance<typeof dashboardFetch.dashboardRequest>;

/** A stream the test writes SSE frames into. */
function openStream() {
  let push: (frame: string) => void = () => {};
  let end: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      push = (frame) => controller.enqueue(encoder.encode(frame));
      end = () => controller.close();
    },
  });
  return {
    response: new Response(body, { status: 200 }),
    push: (f: string) => push(f),
    end: () => end(),
  };
}

beforeEach(() => {
  transport = vi.spyOn(dashboardFetch, "dashboardRequest");
  window.history.replaceState(null, "", "/dashboard/prj_abc/payments/requests/preq_1");
});
afterEach(() => {
  resetProjectChangesForTests();
  transport.mockRestore();
  vi.useRealTimers();
});

it("opens one stream for every subscriber and hands each only its kind and row", async () => {
  const stream = openStream();
  transport.mockResolvedValue(stream.response);
  const request = vi.fn();
  const otherRequest = vi.fn();
  const operations = vi.fn();
  subscribeToProjectChanges("payment_request", "preq_1", request);
  subscribeToProjectChanges("payment_request", "preq_2", otherRequest);
  subscribeToProjectChanges("operation", null, operations);

  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  expect(transport.mock.calls[0]?.[0]).toBe("/api/dashboard/changes");
  stream.push('event: status\ndata: {"live":true}\n\n');
  stream.push('event: change\ndata: {"kind":"payment_request","id":"preq_1"}\n\n');
  stream.push('event: change\ndata: {"kind":"operation","id":"op_9"}\n\n');
  stream.push("event: change\ndata: not json\n\n");

  await vi.waitFor(() => expect(operations).toHaveBeenCalledWith("op_9"));
  expect(request).toHaveBeenCalledExactlyOnceWith("preq_1");
  expect(otherRequest).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledTimes(1);
});

it("resyncs every subscriber on a server resync and after reconnecting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const first = openStream();
  const second = openStream();
  transport.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
  const changed = vi.fn();
  subscribeToProjectChanges("payment_request", "preq_1", changed);
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));

  first.push("event: resync\ndata: {}\n\n");
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(null));

  // The API ends the stream; the tab reconnects and resyncs what passed in between.
  first.end();
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  expect(changed).toHaveBeenLastCalledWith(null);
});

it("keeps no stream once the last subscriber leaves, and none for a refused one", async () => {
  transport.mockResolvedValue(new Response("{}", { status: 403 }));
  const stop = subscribeToProjectChanges("operation", null, vi.fn());
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(transport).toHaveBeenCalledTimes(1);
});

it("backs off and retries a stream the quota refused, but never one refused for access", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = openStream();
  transport
    .mockResolvedValueOnce(new Response("{}", { status: 429 }))
    .mockResolvedValueOnce(stream.response);
  subscribeToProjectChanges("operation", null, vi.fn());
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
  resetProjectChangesForTests();

  transport.mockReset();
  transport.mockResolvedValue(new Response("{}", { status: 403 }));
  subscribeToProjectChanges("operation", null, vi.fn());
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(transport).toHaveBeenCalledTimes(1);
});
