// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { CachedRead, DashboardSWRCache } from "@/test/swr";
import { useDropDashboardReads } from "./use-drop-dashboard-reads";

const READS = ["First page", "Paid, second page", "One request"];

function DropRequestsLists() {
  const drop = useDropDashboardReads();
  const [dropped, setDropped] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await drop(paymentsQueryKeys.isPaymentRequestsKey);
        setDropped(true);
      }}
    >
      {dropped ? "Dropped" : "Drop"}
    </button>
  );
}

function shown(): (string | null)[] {
  return READS.map((name) => screen.getByLabelText(name).textContent);
}

afterEach(cleanup);

it("drops every read the matcher names, keeps the others, and reads none of them again", async () => {
  render(
    <DashboardSWRCache>
      <CachedRead
        name="First page"
        swrKey={paymentsQueryKeys.paymentRequests({ page: 1, pageSize: 25, status: null })}
      />
      <CachedRead
        name="Paid, second page"
        swrKey={paymentsQueryKeys.paymentRequests({ page: 2, pageSize: 25, status: "paid" })}
      />
      <CachedRead name="One request" swrKey={paymentsQueryKeys.paymentRequestWatch("preq_1")} />
      <DropRequestsLists />
    </DashboardSWRCache>
  );
  await waitFor(() => expect(shown()).toEqual(["cached", "cached", "cached"]));

  fireEvent.click(screen.getByRole("button", { name: "Drop" }));
  await screen.findByRole("button", { name: "Dropped" });

  // A drop that re-read its keys would have them cached again by the time it settles.
  expect(shown()).toEqual(["dropped", "dropped", "cached"]);
});
