"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "fumadocs-ui/components/ui/tabs";
import { Children, isValidElement, type ReactNode, useRef, useState } from "react";

type ApiResponseProps = { status: string; children: ReactNode };

/**
 * One status's description and fields, a tab of `<ApiResponses>`. A hidden tab stays mounted, so
 * the server HTML holds every status and the folds a reader opened are still open when they come
 * back to it.
 */
export function ApiResponse({ status, children }: ApiResponseProps) {
  return (
    <TabsContent value={status} forceMount className="launch-api-response">
      {children}
    </TabsContent>
  );
}

function statusesOf(children: ReactNode): string[] {
  return Children.toArray(children).flatMap((child) =>
    isValidElement<Partial<ApiResponseProps>>(child) && typeof child.props.status === "string"
      ? [child.props.status]
      : []
  );
}

/**
 * An operation's statuses as tabs (`layoutOperationFields`), the first one open. From 768px the
 * tab list stays at the top of the window while a long status scrolls under it; a status picked
 * there opens at its start, under the list, which stays where it is.
 */
export function ApiResponses({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<string>();
  const statuses = statusesOf(children);
  const [first] = statuses;
  if (first === undefined) throw new Error("<ApiResponses> holds no <ApiResponse>");
  const select = (status: string) => {
    setPicked(status);
    const element = root.current;
    if (element !== null && element.getBoundingClientRect().top < 0) {
      element.scrollIntoView({ block: "start", behavior: "instant" });
    }
  };
  return (
    <Tabs
      ref={root}
      value={picked ?? first}
      onValueChange={select}
      className="launch-api-responses"
    >
      <TabsList aria-label="Response status" className="launch-api-responses-list">
        {statuses.map((status) => (
          <TabsTrigger key={status} value={status} className="launch-api-responses-tab">
            {status}
          </TabsTrigger>
        ))}
      </TabsList>
      {children}
    </Tabs>
  );
}
