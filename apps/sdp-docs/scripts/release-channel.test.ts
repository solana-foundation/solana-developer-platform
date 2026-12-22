import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  isCustodyProviderPublished,
  SDP_MODULES,
  SDP_RELEASE_CHANNELS,
} from "@sdp/types/release-channels";
import { structure } from "fumadocs-core/mdx-plugins/remark-structure";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { expandDocsBlocks, remarkDocsBlocks } from "@/lib/docs-blocks";
import {
  isPagePublished,
  isPageSourcePublished,
  type PublicSurface,
  pageGateOf,
  parsePageGateFields,
} from "@/lib/release-channel";

const ALL: Pick<PublicSurface, "allModules" | "allRampProviders" | "rateLimits"> = {
  allModules: SDP_MODULES,
  allRampProviders: ["moonpay", "stripe"],
  rateLimits: {
    windowSeconds: 60,
    perApiKey: 100,
    unauthenticatedPerIp: 20,
    metered: [],
  },
};

const STABLE: PublicSurface = {
  releaseChannel: "stable",
  modules: ["custody", "payments"],
  rampProviders: [],
  custodyProviders: ["privy"],
  byokCustodyProviders: ["privy"],
  walletCreateDedupe: [
    { provider: "privy", mode: "managed", window: "permanent" },
    { provider: "privy", mode: "byok", window: "permanent" },
  ],
  grantableActions: [{ module: "transfers", verbs: ["read", "execute"] }],
  ...ALL,
};

const EXPERIMENTAL: PublicSurface = {
  releaseChannel: "experimental",
  modules: SDP_RELEASE_CHANNELS.experimental,
  rampProviders: ["stripe"],
  custodyProviders: ["fireblocks", "privy", "turnkey"],
  byokCustodyProviders: ["fireblocks", "privy"],
  walletCreateDedupe: [
    { provider: "fireblocks", mode: "byok", window: "24h" },
    { provider: "privy", mode: "managed", window: "permanent" },
    { provider: "privy", mode: "byok", window: "permanent" },
  ],
  grantableActions: [
    { module: "transfers", verbs: ["read", "execute"] },
    { module: "onramp", verbs: ["read", "execute"] },
  ],
  ...ALL,
};

const PAGE = [
  "---\r",
  "title: Shared\r",
  "---\r",
  "",
  "## Modules",
  "",
  "<ModuleTable />",
  "",
  "<RampProviderMatrix />",
  "",
  "<ApiKeyGrantsTable />",
  "",
  '```bash title="Terminal" rotate-providers',
  'curl -d \'{ "provider": "moonpay" }\'',
  "```",
  "After",
].join("\n");

const bodyOf = (source: string) => source.replace(/^---[\s\S]*?---\r?\n/, "");

function compiledText(source: string, surface: PublicSurface): string {
  const processor = unified()
    .use(remarkParse)
    .use(remarkMdx)
    .use(remarkGfm)
    .use(remarkDocsBlocks, { surface });
  return JSON.stringify(processor.runSync(processor.parse(bodyOf(source))));
}

function searchText(source: string, surface: PublicSurface): string {
  const search = structure(bodyOf(source), [remarkMdx, [remarkDocsBlocks, { surface }]]);
  return search.contents.map(({ content }) => content).join("\n");
}

describe("docs follow the release channel", () => {
  it("publishes a page tagged with a module or ramp provider only when the build does", () => {
    assert.equal(isPagePublished({ module: "issuance" }, "p", STABLE), false);
    assert.equal(isPagePublished({ module: "issuance" }, "p", EXPERIMENTAL), true);
    assert.equal(isPagePublished({ rampProvider: "moonpay" }, "p", EXPERIMENTAL), false);
    assert.equal(isPagePublished({ rampProvider: "stripe" }, "p", EXPERIMENTAL), true);
    assert.equal(isPagePublished({}, "p", STABLE), true);
    assert.throws(
      () => isPagePublished({ module: "issuence" }, "p", STABLE),
      /module must be one of/
    );
  });

  it("publishes custody provider pages from the API manifest in every channel", () => {
    const source =
      "---\ntitle: Connect Fireblocks\ncustodyProvider: fireblocks\n---\nSetup steps.\n";
    const fields = parsePageGateFields(
      { title: "Connect Fireblocks", custodyProvider: "fireblocks" },
      "wallet-operations/fireblocks.mdx"
    );
    assert.deepEqual(pageGateOf(fields, "wallet-operations/fireblocks.mdx"), {
      custodyProvider: "fireblocks",
    });

    for (const releaseChannel of ["stable", "beta", "experimental"] as const) {
      const published = isCustodyProviderPublished(releaseChannel, "fireblocks");
      const surface: PublicSurface = {
        ...STABLE,
        releaseChannel,
        custodyProviders: published ? ["privy", "fireblocks"] : ["privy"],
      };
      assert.equal(isPagePublished(fields, "fireblocks.mdx", surface), published);
      assert.equal(isPageSourcePublished(source, "fireblocks.mdx", surface), published);
    }

    // A provider promotion needs only a new API manifest, with no docs gate edit.
    assert.equal(
      isPageSourcePublished(source, "fireblocks.mdx", {
        ...STABLE,
        custodyProviders: ["privy", "fireblocks"],
      }),
      true
    );
  });

  it("publishes a BYOK-only guide only where the channel runs that provider's BYOK setup", () => {
    const source =
      "---\ntitle: Connect Fireblocks\nbyokCustodyProvider: fireblocks\n---\nCSR steps.\n";
    // Model a deployment that publishes Managed Fireblocks before BYOK setup.
    const managedOnly: PublicSurface = {
      ...STABLE,
      releaseChannel: "beta",
      custodyProviders: ["privy", "fireblocks"],
      byokCustodyProviders: ["privy"],
    };
    assert.equal(isPageSourcePublished(source, "fireblocks.mdx", managedOnly), false);
    assert.equal(isPageSourcePublished(source, "fireblocks.mdx", EXPERIMENTAL), true);
  });

  it("rejects unknown custody providers and conflicting page gates before publication", () => {
    assert.throws(
      () =>
        isPageSourcePublished(
          "---\ncustodyProvider: fireblokcs\n---\nHidden page.\n",
          "fireblocks.mdx",
          STABLE
        ),
      /custodyProvider must be one of/
    );
    for (const otherGate of [{ module: "custody" }, { rampProvider: "stripe" }]) {
      assert.throws(
        () => parsePageGateFields({ custodyProvider: "fireblocks", ...otherGate }, "p"),
        /only one of module, rampProvider, custodyProvider or byokCustodyProvider/
      );
    }
    assert.throws(
      () => parsePageGateFields({ custodyProvider: ["fireblocks"] }, "p"),
      /invalid frontmatter/
    );
  });

  it("publishes Earn pages and shared listings through the ordinary module gate", () => {
    for (const [releaseChannel, published] of [
      ["stable", false],
      ["beta", true],
      ["experimental", true],
    ] as const) {
      const surface: PublicSurface = {
        ...EXPERIMENTAL,
        releaseChannel,
        modules: SDP_RELEASE_CHANNELS[releaseChannel],
      };
      assert.equal(isPagePublished({ module: "earn" }, "earn/index.mdx", surface), published);
      const modules = expandDocsBlocks("<ModuleTable />\n", "introduction.mdx", { surface });
      assert.equal(modules.includes("**Earn**"), published);
    }
  });

  it("renders generated blocks for what the build publishes, in text", () => {
    const stable = expandDocsBlocks(PAGE, "page.mdx", { surface: STABLE });
    assert.match(stable, /\| \*\*Payments\*\* \|/);
    assert.doesNotMatch(stable, /Issuance|Ramps|Stripe|onramp\.execute|ModuleTable/);
    assert.match(stable, /`transfers\.execute`/);

    const experimental = expandDocsBlocks(PAGE, "page.mdx", { surface: EXPERIMENTAL });
    assert.match(experimental, /\| \*\*Issuance\*\* \|/);
    assert.match(experimental, /\[Stripe\]\(\/docs\/payments\/ramps-stripe\)/);
    assert.doesNotMatch(experimental, /MoonPay/);
    assert.match(experimental, /"provider": "stripe"/);
    assert.match(experimental, /After$/);
  });

  it("lists the published tutorials on the tutorial landing page", () => {
    const page = readFileSync(
      path.resolve(import.meta.dirname, "../content/docs/tutorials/index.mdx"),
      "utf8"
    );
    const stable = expandDocsBlocks(page, "tutorials/index.mdx", { surface: STABLE });

    assert.match(stable, /end-to-end-payment-flow/);
    assert.doesNotMatch(stable, /TutorialLinks/);
  });

  it("tables only the custody providers the build publishes", () => {
    const stable = expandDocsBlocks("<CustodyProviderTable />\n", "wallets.mdx", {
      surface: STABLE,
    });
    assert.match(stable, /\| \*\*Privy\*\* \|/);
    assert.doesNotMatch(stable, /Fireblocks|Turnkey|Local/);

    const experimental = expandDocsBlocks("<CustodyProviderTable />\n", "wallets.mdx", {
      surface: EXPERIMENTAL,
    });
    assert.match(
      experimental,
      /\| \*\*\[Fireblocks\]\(\/docs\/wallet-operations\/fireblocks\)\*\* \|/
    );
    assert.match(experimental, /\| \*\*Turnkey\*\* \|/);

    // Beta publishes both Fireblocks custody modes and links the BYOK guide.
    const beta = expandDocsBlocks("<CustodyProviderTable />\n", "wallets.mdx", {
      surface: { ...EXPERIMENTAL, releaseChannel: "beta" },
    });
    assert.match(beta, /\| \*\*\[Fireblocks\]\(\/docs\/wallet-operations\/fireblocks\)\*\* \|/);
  });

  it("keeps custody setup links consistent in Markdown, compiled pages and search", () => {
    const source = "<CustodyProviderGuides />\n";
    const beta: PublicSurface = { ...EXPERIMENTAL, releaseChannel: "beta" };
    for (const surface of [STABLE, beta, EXPERIMENTAL]) {
      const published =
        surface.custodyProviders.includes("fireblocks") &&
        surface.byokCustodyProviders.includes("fireblocks");
      const markdown = expandDocsBlocks(source, "wallets.mdx", { surface });
      const compiled = compiledText(source, surface);
      const search = searchText(source, surface);
      assert.equal(markdown.includes("/docs/wallet-operations/fireblocks"), published);
      assert.equal(compiled.includes("/docs/wallet-operations/fireblocks"), published);
      assert.equal(search.includes("Connect Fireblocks"), published);
      assert.doesNotMatch(markdown, /CustodyProviderGuides/);
      if (published) assert.match(markdown, /your own Fireblocks workspace for production custody/);
    }
    assert.match(
      expandDocsBlocks(source, "wallets.mdx", {
        surface: {
          ...STABLE,
          custodyProviders: ["privy", "fireblocks"],
          byokCustodyProviders: ["privy", "fireblocks"],
        },
      }),
      /\[Connect Fireblocks\]\(\/docs\/wallet-operations\/fireblocks\)/
    );
  });

  it("tables the wallet creates a same-key retry reruns, with each window", () => {
    const stable = expandDocsBlocks("<WalletCreateRetryTable />\n", "idempotency.mdx", {
      surface: STABLE,
    });
    assert.match(stable, /\| \*\*Privy\*\* \| Managed \(`provider`\) \| Always \|/);
    assert.doesNotMatch(stable, /Fireblocks|Coinbase/);

    const experimental = expandDocsBlocks("<WalletCreateRetryTable />\n", "idempotency.mdx", {
      surface: EXPERIMENTAL,
    });
    assert.match(
      experimental,
      /\| \*\*Fireblocks\*\* \| Custody Connection \(`connectionId`\) \| Within 24 hours of the first attempt \|/
    );
  });

  it("tables the API's rate limits from the manifest", () => {
    const limits = expandDocsBlocks("<RateLimitTable />\n", "rate-limits.mdx", { surface: STABLE });
    assert.equal(
      limits,
      [
        "| Caller | Requests per minute |",
        "| --- | --- |",
        "| An API key | 100 |",
        "| No API key, per IP address | 20 |",
        "",
      ].join("\n")
    );
  });

  it("renders the same blocks into the compiled page", () => {
    assert.doesNotMatch(compiledText(PAGE, STABLE), /Issuance|Stripe/);
    assert.match(compiledText(PAGE, EXPERIMENTAL), /Issuance/);
    assert.match(compiledText(PAGE, EXPERIMENTAL), /Stripe/);
  });

  it("labels the Earn quotas only on channels that publish them", () => {
    const source = "<MeteredQuotaTable />\n";
    const surface: PublicSurface = {
      ...EXPERIMENTAL,
      rateLimits: {
        ...EXPERIMENTAL.rateLimits,
        metered: [{ operation: "Earn position reads", actorMax: 30, orgMax: 120 }],
      },
    };
    assert.equal(expandDocsBlocks(source, "rate-limits.mdx", { surface: STABLE }).trim(), "");
    assert.doesNotMatch(compiledText(source, STABLE), /Earn/);
    const markdown = expandDocsBlocks(source, "rate-limits.mdx", { surface });
    assert.match(markdown, /Earn operations only/);
    assert.match(markdown, /Earn position reads \| 30 \| 120/);
    const compiled = compiledText(source, surface);
    assert.match(compiled, /Earn operations only/);
    assert.match(compiled, /Earn position reads/);
  });

  it("indexes the blocks' rows for search", () => {
    assert.match(searchText(PAGE, EXPERIMENTAL), /\*\*Issuance\*\*/);
    assert.match(searchText(PAGE, EXPERIMENTAL), /`transfers\.execute`/);
    assert.doesNotMatch(searchText(PAGE, STABLE), /Issuance|Stripe/);
  });

  it("leaves no sentence-level gates in the content", () => {
    const contentDir = path.resolve(import.meta.dirname, "../content/docs");
    const files = readdirSync(contentDir, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".mdx")
    );
    // An empty scan cannot tell "clean" from "scanned nothing".
    assert.ok(files.length > 0, `no .mdx files found under ${contentDir}`);
    const gated = files.filter((file) =>
      /<(InChannel|ChannelRow)\b/.test(readFileSync(path.join(contentDir, file), "utf8"))
    );
    assert.deepEqual(gated, []);
  });
});
