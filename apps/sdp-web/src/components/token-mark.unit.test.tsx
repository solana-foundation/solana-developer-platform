// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TokenMark } from "./token-mark";

const ROCKAWAYX_SHARES = "DgHN3q3dSYAchNX7V3D4aYiTWMx8RHTgHbfPiwiqBkE9";

afterEach(cleanup);

describe("TokenMark", () => {
  it("wears an Earn strategy's mark on its receipt token", () => {
    const { container } = render(<TokenMark mint={ROCKAWAYX_SHARES} symbol="RockawayX RWA USDC" />);
    expect(container.querySelector("img")?.getAttribute("src")).toContain(
      "/token-logos/earn/kamino-kvault.svg"
    );
  });

  it("never resolves a strategy's mark from its name alone", () => {
    const { container } = render(<TokenMark mint="SomeOtherMint" symbol="RockawayX RWA USDC" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("ROC");
  });
});
