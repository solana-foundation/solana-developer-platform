import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

/**
 * What an error boundary shows: a warning mark, what failed, its actions and, when Next supplies
 * a digest, the reference support can match to the server's logs. The dashboard's boundary and
 * the global one draw this same card.
 *
 * @param props.headingLevel - `h1` where nothing above names the page; `h2` under the dashboard
 *   shell, which already does.
 * @param props.reference - The worded reference, or undefined without a digest.
 * @param props.children - The actions, Try again first.
 */
export function ErrorPanel({
  headingLevel: Heading,
  title,
  description,
  reference,
  children,
}: {
  headingLevel: "h1" | "h2";
  title: string;
  description: string;
  reference: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="max-w-lg rounded-2xl border border-border-default bg-surface-raised p-6 text-center">
      <span className="mx-auto flex h-9 w-9 items-center justify-center rounded-[10px] border border-border-subtle bg-fill-subtle text-warning">
        <TriangleAlert className="h-[18px] w-[18px]" strokeWidth={1.75} />
      </span>
      <Heading className="mt-4 text-xl font-medium text-primary">{title}</Heading>
      <p className="mt-2 text-sm leading-6 text-tertiary">{description}</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">{children}</div>
      {reference === undefined ? null : <p className="mt-4 text-xs text-tertiary">{reference}</p>}
    </div>
  );
}
