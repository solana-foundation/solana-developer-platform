import { existsSync } from "node:fs";
import { join } from "node:path";
import { isOnEarnShelf } from "@sdp/types/earn-shelf";
import { describe, expect, it } from "vitest";
import { EARN_STRATEGY_LOGOS, earnStrategyLogo } from "./earn-strategy-logos";

const PUBLIC_DIR = join(__dirname, "../../public");

describe("EARN_STRATEGY_LOGOS", () => {
  it.each(EARN_STRATEGY_LOGOS)("pins $provider $providerReference to the shelf", (logo) => {
    expect(
      isOnEarnShelf({
        hostCluster: logo.cluster,
        provider: logo.provider,
        providerReference: logo.providerReference,
      })
    ).toBe(true);
    expect(existsSync(join(PUBLIC_DIR, logo.src))).toBe(true);
  });

  it("names each share mint once", () => {
    const mints = EARN_STRATEGY_LOGOS.map((logo) => logo.shareMint);
    expect(new Set(mints).size).toBe(mints.length);
  });
});

describe("earnStrategyLogo", () => {
  const STEAKHOUSE_SHARES = "7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS";

  it("resolves a shelf strategy's mark by its share mint", () => {
    expect(earnStrategyLogo(STEAKHOUSE_SHARES)).toBe("/token-logos/earn/kamino-kvault.svg");
    expect(earnStrategyLogo(STEAKHOUSE_SHARES, "kamino")).toBe(
      "/token-logos/earn/kamino-kvault.svg"
    );
  });

  it("resolves nothing for another provider, an unknown mint or no mint", () => {
    expect(earnStrategyLogo(STEAKHOUSE_SHARES, "veda")).toBeUndefined();
    expect(earnStrategyLogo("SomeOtherMint")).toBeUndefined();
    expect(earnStrategyLogo(undefined)).toBeUndefined();
    expect(earnStrategyLogo(null)).toBeUndefined();
  });
});
