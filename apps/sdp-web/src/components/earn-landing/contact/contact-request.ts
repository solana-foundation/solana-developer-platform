import { z } from "zod";

/** Who wants to talk, as the contact card asks for it. */
export const CONTACT_SCHEMA = z.object({
  name: z.string().trim().min(1),
  company: z.string().trim().min(1),
  email: z.string().trim().pipe(z.email()),
});

export type ContactRequest = z.output<typeof CONTACT_SCHEMA>;

/**
 * Hands a request to the team.
 *
 * TODO(PRO-2396): the place these go to is not decided, so none is ever sent, and the card says so.
 *
 * @param _request - Who to write to.
 * @returns Whether the team has it.
 */
export async function sendContactRequest(_request: ContactRequest): Promise<boolean> {
  return false;
}
