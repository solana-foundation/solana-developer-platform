import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Badge } from "./badge";

describe("Badge", () => {
  it("draws an outline badge's border in the border token, not the design system's faint one", () => {
    const markup = renderToStaticMarkup(<Badge variant="outline">Beta</Badge>);

    expect(markup).toContain("border-color:var(--border-l)");
    expect(markup).not.toContain("currentColor 6%");
  });

  it("leaves a filled badge's border to the design system", () => {
    const markup = renderToStaticMarkup(<Badge variant="success">Settled</Badge>);

    expect(markup).not.toContain("var(--border-l)");
  });

  it("keeps a caller's style over the variant's", () => {
    const markup = renderToStaticMarkup(
      <Badge style={{ borderColor: "var(--border-m)" }} variant="outline">
        Beta
      </Badge>
    );

    expect(markup).toContain("border-color:var(--border-m)");
  });
});
