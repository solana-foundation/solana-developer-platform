import { z } from "zod";

/** Who wants to talk, as the contact card asks for it. */
export const CONTACT_SCHEMA = z.object({
  name: z.string().trim().min(1),
  company: z.string().trim().min(1),
  email: z.string().trim().pipe(z.email()),
});

export type ContactRequest = z.output<typeof CONTACT_SCHEMA>;

/**
 * Whether the page offers a way to the team: the contact card and the links down to it.
 *
 * TODO(PRO-2396): the place requests go to is not decided, so none could be sent and the page
 * offers none. Turn this on when `sendContactRequest` delivers.
 */
export function takesContactRequests(): boolean {
  return false;
}

/**
 * Hands a request to the team.
 *
 * @param _request - Who to write to.
 * @returns Whether the team has it. It never throws: a request that did not get through is false.
 */
export async function sendContactRequest(_request: ContactRequest): Promise<boolean> {
  return false;
}
