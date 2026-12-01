import type { ProviderRequest, Sender } from "#/provider";

/** A sender that records every request it carries and answers each through `answer`. */
export function recordingSender(answer: Sender): { sent: ProviderRequest[]; sender: Sender } {
  const sent: ProviderRequest[] = [];
  return {
    sent,
    sender: (request, signal) => {
      sent.push(request);
      return answer(request, signal);
    },
  };
}
