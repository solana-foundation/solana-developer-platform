/** Shared by the Customers readings and their loading state. */
export const CUSTOMER_READINGS = "grid grid-cols-2 gap-4 @lg:grid-cols-3";

/** The Customers list rows have the same height before their data lands. */
export const CUSTOMER_STRATEGY_ROW = "flex min-h-16 w-full items-center gap-3 px-3 py-2.5";

export const CUSTOMER_WALLET_COLUMNS = {
  wallet: "w-[36%]",
  strategies: "w-[18%] text-right",
  positions: "w-[18%] text-right",
  value: "w-[28%] text-right",
} as const;
