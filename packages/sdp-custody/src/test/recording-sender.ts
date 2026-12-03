import type { ProviderRequest, Sender } from "#/provider";

/** A sender that records every request it carries and answers each through `answer`. */
export function recordingSender(answer: Sender) {
  const sent: ProviderRequest[] = [];
  const sender: Sender = (request, signal) => {
    sent.push(request);
    return answer(request, signal);
  };
  return { sent, sender };
}
