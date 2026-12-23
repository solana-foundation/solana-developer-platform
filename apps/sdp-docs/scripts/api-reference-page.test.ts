import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiFamily, ApiOperation, ApiSchema } from "@sdp/api-catalog/reference";
import { structure } from "fumadocs-core/mdx-plugins/remark-structure";
import type { List, Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { expandDocsBlocks, remarkDocsBlocks, stripMdxEsm } from "@/lib/docs-blocks";
import { publicSurface } from "@/lib/release-channel";
import { docsPageSlugOf } from "@/lib/site";
import {
  codeSpan,
  mdxText,
  operationGroups,
  renderApiIndex,
  renderFamilyIndex,
  renderOperation,
  renderOperationPage,
  splitFirstSentence,
  tableCell,
} from "@/scripts/lib/api-reference-page";

function schema(overrides: Partial<ApiSchema>): ApiSchema {
  return {
    type: "string",
    format: null,
    nullable: false,
    description: null,
    enum: null,
    constraints: [],
    properties: [],
    items: null,
    additionalProperties: null,
    variantMode: null,
    variants: [],
    ...overrides,
  };
}

const ERROR_EXAMPLE = {
  error: { code: "NOT_FOUND", message: "Resource not found" },
  meta: { requestId: "req_example" },
};

const ERROR_SCHEMA = schema({
  type: "object",
  properties: [
    {
      name: "error",
      required: true,
      schema: schema({
        type: "object",
        properties: [
          { name: "code", required: true, schema: schema({}) },
          { name: "message", required: true, schema: schema({}) },
          {
            name: "details",
            required: false,
            schema: schema({
              type: "object",
              additionalProperties: schema({ type: null, nullable: true }),
            }),
          },
        ],
      }),
    },
    {
      name: "meta",
      required: false,
      schema: schema({
        type: "object",
        properties: [{ name: "requestId", required: true, schema: schema({}) }],
      }),
    },
  ],
});

const WIDGET_SCHEMA = schema({
  type: "object",
  properties: [
    {
      name: "data",
      required: true,
      schema: schema({
        type: "object",
        description: "The widget.",
        properties: [
          { name: "id", required: true, schema: schema({ example: "wdg_1" }) },
          {
            name: "owner",
            required: false,
            schema: schema({
              type: "object",
              nullable: true,
              properties: [{ name: "name", required: true, schema: schema({}) }],
            }),
          },
        ],
      }),
    },
  ],
});

const CREATE_WIDGET: ApiOperation = {
  operationId: "createWidget",
  endpointId: "create-widget",
  method: "POST",
  path: "/v1/widgets/{widgetId}",
  module: "custody",
  action: "wallets.manage",
  auth: "apiKey",
  takesIdempotencyKey: false,
  summary: "Create widget",
  group: null,
  description: "Creates a widget. Then it shapes it {once}, with `{braces}` in code.",
  deprecated: false,
  parameters: [
    {
      name: "widgetId",
      in: "path",
      required: true,
      description: "Widget ID.",
      schema: schema({ example: "wdg_1", constraints: [{ kind: "minLength", value: 1 }] }),
      sample: "wdg_1",
    },
    {
      name: "page",
      in: "query",
      required: false,
      description: null,
      schema: schema({
        type: "integer",
        constraints: [{ kind: "exclusiveMinimum", value: 0 }],
        default: 1,
      }),
      sample: 1,
    },
  ],
  requestBody: {
    required: true,
    description: "The widget.",
    contentType: "application/json",
    schema: schema({
      type: "object",
      properties: [
        {
          name: "kind",
          required: true,
          schema: schema({ enum: ["round", "square"], description: "Its shape." }),
        },
        {
          name: "size",
          required: false,
          schema: schema({
            type: null,
            variantMode: "anyOf",
            variants: [
              { title: "string", schema: schema({}) },
              { title: "integer", schema: schema({ type: "integer" }) },
            ],
          }),
        },
        {
          name: "tags",
          required: false,
          schema: schema({ type: "array", items: schema({ enum: ["a", "b"] }) }),
        },
      ],
    }),
  },
  responses: [
    {
      headers: [],
      status: "201",
      description: "Created it",
      body: { kind: "json", schema: WIDGET_SCHEMA, example: { data: { id: "wdg_1" } } },
    },
    { headers: [], status: "204", description: "No body", body: { kind: "empty" } },
    {
      headers: [],
      status: "404",
      description: "Error",
      body: { kind: "json", schema: ERROR_SCHEMA, example: ERROR_EXAMPLE },
    },
    {
      headers: [],
      status: "409",
      description: "Error",
      body: {
        kind: "json",
        schema: ERROR_SCHEMA,
        example: { ...ERROR_EXAMPLE, error: { code: "CONFLICT", message: "Conflict" } },
      },
    },
  ],
  request: { path: "/v1/widgets/wdg_1", body: { kind: "round" } },
};

describe("renderOperation", () => {
  const markdown = renderOperation(CREATE_WIDGET);

  it("links the shared quota headers once without repeating the definitions", () => {
    const headers = ["Limit", "Remaining", "Reset"].map((suffix) => ({
      name: `X-RateLimit-${suffix}`,
      required: false,
      description: "Shared quota definition.",
      schema: schema({ type: "integer" }),
    }));
    const page = renderOperation({
      ...CREATE_WIDGET,
      responses: CREATE_WIDGET.responses.map((response) => ({ ...response, headers })),
    });
    assert.equal(
      page.split("/docs/reference/conventions/rate-limits#reading-the-headers").length,
      2
    );
    assert.ok(!page.includes("Shared quota definition."));
  });

  it("lists a shared response header once with the applicable statuses", () => {
    const header = {
      name: "Retry-After",
      required: false,
      description: "Minimum wait in seconds.",
      schema: schema({ type: "integer", constraints: [{ kind: "minimum", value: 1 }] }),
    };
    const page = renderOperation({
      ...CREATE_WIDGET,
      responses: CREATE_WIDGET.responses.map((response) =>
        response.status.startsWith("4") ? { ...response, headers: [header] } : response
      ),
    });
    assert.equal(page.match(/\bRetry-After\b/g)?.length, 1);
    assert.ok(page.includes("## Response headers"));
    assert.ok(page.includes("**`Retry-After`** · `integer` · min 1"));
    assert.ok(page.includes("May appear on `404`, `409`. Minimum wait in seconds."));
    assert.ok(!markdown.includes("## Response headers"));
  });

  it("leads with the endpoint, then the description after its first sentence", () => {
    assert.ok(
      markdown.startsWith(
        '<ApiOperation>\n\n<ApiEndpoint method="POST" path="/v1/widgets/{widgetId}" />\n\nThen it shapes it'
      )
    );
    assert.ok(!markdown.includes("Creates a widget."));
    assert.ok(
      markdown.includes(
        "Requires an [API key](/docs/developing-with-sdp/authentication) with the `wallets.manage` action."
      )
    );
  });

  it("escapes MDX outside code spans only", () => {
    assert.ok(markdown.includes("Then it shapes it \\{once\\}, with `{braces}` in code."));
  });

  it("lists parameters by location with their facts", () => {
    assert.ok(markdown.includes("## Path parameters"));
    assert.ok(
      markdown.includes(
        "- **`widgetId`** · `string` · required · min length 1 · example `wdg_1`\n\n  Widget ID."
      )
    );
    assert.ok(markdown.includes("- **`page`** · `integer` · greater than 0 · default `1`"));
    assert.ok(!markdown.includes("## Headers"));
  });

  it("nests body fields, variants and array items", () => {
    assert.ok(markdown.includes("`application/json` · required\n\nThe widget."));
    assert.ok(
      markdown.includes(
        "- **`kind`** · `string` · required · one of `round`, `square`\n\n  Its shape."
      )
    );
    assert.ok(
      markdown.includes("- **`size`** · `string | integer`\n\n  Any of:\n\n  - **string**")
    );
    assert.ok(markdown.includes("- **`tags`** · `string[]` · each one of `a`, `b`"));
  });

  it("names a single allowed value as what the field always is", () => {
    const [widgetId] = CREATE_WIDGET.parameters;
    assert.ok(widgetId);
    const page = renderOperation({
      ...CREATE_WIDGET,
      parameters: [{ ...widgetId, schema: schema({ enum: ["fixed"] }) }],
    });
    assert.ok(page.includes("- **`widgetId`** · `string` · required · always `fixed`"));
  });

  it("lists every status and shows the useful response examples", () => {
    const at = ["- **`201`** Created it", "- **`204`** No body", "- **`404`** Not Found"].map(
      (status) => markdown.indexOf(status)
    );
    assert.ok(!at.includes(-1), at.join(", "));
    assert.deepEqual(
      at,
      [...at].sort((left, right) => left - right)
    );
    assert.ok(markdown.includes("- **`204`** No body\n\n- **`404`** Not Found"));
    for (const tab of ['tab="cURL"', 'tab="TypeScript"', 'tab="Python"', 'tab="201"']) {
      assert.ok(markdown.includes(tab), tab);
    }
    assert.ok(!markdown.includes('tab="204"'));
    assert.ok(!markdown.includes('tab="404"'));
    assert.ok(!markdown.includes('tab="409"'));
    assert.ok(markdown.includes("[standard error shape](/docs/reference/conventions/errors)"));
    assert.ok(markdown.includes("curl -X POST 'https://sdp-api.solana.com/v1/widgets/wdg_1'"));
  });

  it("nests a JSON response's fields under its status, object in object", () => {
    assert.ok(
      markdown.includes(
        [
          "- **`201`** Created it",
          "",
          "  - **`data`** · `object` · required",
          "",
          "    The widget.",
          "",
          "    - **`id`** · `string` · required · example `wdg_1`",
          "",
          "    - **`owner`** · `object | null`",
          "",
          "      - **`name`** · `string` · required",
          "",
          "- **`204`** No body",
        ].join("\n")
      )
    );
    assert.ok(markdown.includes("    - **`details`** · `object`\n\n      - **`*`** · `any`\n"));
  });

  it("points a status at the first one listing the same fields", () => {
    assert.ok(markdown.includes("- **`409`** Conflict\n\n  Same fields as `404`."));
    assert.equal(markdown.match(/\*\*`error`\*\*/g)?.length, 1);
    // A different example of the same schema changes no field, so it points there too.
    const [, , notFound] = CREATE_WIDGET.responses;
    assert.ok(notFound);
    const page = renderOperation({
      ...CREATE_WIDGET,
      responses: [
        notFound,
        {
          headers: [],
          status: "503",
          description: "Error",
          body: {
            kind: "json",
            schema: { ...ERROR_SCHEMA, example: ERROR_EXAMPLE },
            example: ERROR_EXAMPLE,
          },
        },
      ],
    });
    assert.ok(page.includes("- **`503`** Service Unavailable\n\n  Same fields as `404`."));
  });

  it("lists a oneOf response's variants, an array of them included", () => {
    const discriminatorProperty = (value: string) => ({
      name: "kind",
      required: true,
      schema: schema({ enum: [value] }),
    });
    const page = renderOperation({
      ...CREATE_WIDGET,
      responses: [
        {
          headers: [],
          status: "200",
          description: "Widgets",
          body: {
            kind: "json",
            schema: schema({
              type: "object",
              properties: [
                {
                  name: "data",
                  required: true,
                  schema: schema({
                    type: "array",
                    items: schema({
                      type: null,
                      variantMode: "oneOf",
                      variants: [
                        {
                          title: 'kind: "round"',
                          schema: schema({
                            type: "object",
                            properties: [discriminatorProperty("round")],
                          }),
                        },
                        {
                          title: "A square.",
                          schema: schema({
                            type: "object",
                            constraints: [{ kind: "includes", value: ["side"] }],
                            properties: [discriminatorProperty("square")],
                          }),
                        },
                      ],
                    }),
                  }),
                },
              ],
            }),
            example: { data: [{ kind: "round" }] },
          },
        },
      ],
    });
    assert.ok(
      page.includes(
        [
          "- **`200`** Widgets",
          "",
          "  - **`data`** · `object[]` · required",
          "",
          "    One of:",
          "",
          '    - **kind: "round"**',
          "",
          "      - **`kind`** · `string` · required · always `round`",
          "",
          "    - **A square.** · must include `side`",
        ].join("\n")
      )
    );
  });

  it("samples a public route without a key", () => {
    const health = renderOperation({
      ...CREATE_WIDGET,
      method: "GET",
      auth: "none",
      action: null,
      requestBody: null,
      request: { path: "/health", body: null },
    });
    assert.ok(health.includes("Public: this route takes no API key."));
    assert.ok(!health.includes("SDP_API_KEY"));
  });

  it("sends an Idempotency-Key in the samples only where the route takes one", () => {
    assert.ok(!markdown.includes("Idempotency-Key"));
    const keyed = renderOperation({ ...CREATE_WIDGET, takesIdempotencyKey: true });
    assert.ok(keyed.includes("IDEMPOTENCY_KEY=$(uuidgen)"));
    assert.ok(keyed.includes('  -H "Idempotency-Key: $IDEMPOTENCY_KEY"'));
    assert.ok(keyed.includes("const idempotencyKey = crypto.randomUUID();"));
    assert.ok(keyed.includes('    "Idempotency-Key": idempotencyKey'));
    assert.ok(keyed.includes("idempotency_key = str(uuid.uuid4())"));
    assert.ok(keyed.includes('"Idempotency-Key": idempotency_key'));
  });

  it("renders the route's retry policy without duplicating the shared key format", () => {
    const header = {
      name: "Idempotency-Key",
      in: "header" as const,
      required: false,
      schema: schema({
        example: "key",
        constraints: [{ kind: "pattern", value: "^[a-z]+$" }],
      }),
      sample: "key",
    };
    const shared = renderOperation({
      ...CREATE_WIDGET,
      parameters: [
        {
          ...header,
          description:
            "Use 1–255 printable ASCII characters. Retry a 5xx with the same key. [Retry and recovery rules](/docs/developing-with-sdp/idempotency)",
        },
      ],
    });
    assert.ok(shared.includes("[Retry and recovery rules](/docs/developing-with-sdp/idempotency)"));
    assert.ok(shared.includes("Retry a 5xx with the same key."));
    assert.ok(shared.includes("1–255 printable ASCII characters"));
    assert.ok(!shared.includes("pattern `^[a-z]+$`"));
    assert.ok(!shared.includes("example `key`"));

    const custom = renderOperation({
      ...CREATE_WIDGET,
      parameters: [{ ...header, description: "This route has custom retry rules." }],
    });
    assert.ok(custom.includes("This route has custom retry rules."));
    assert.ok(custom.includes("pattern `^[a-z]+$`"));
  });

  it("shows the schema sample and named response examples as separate tabs", () => {
    const custom = renderOperation({
      ...CREATE_WIDGET,
      responses: [
        {
          headers: [],
          status: "400",
          description: "Invalid widget.",
          body: {
            kind: "json",
            schema: ERROR_SCHEMA,
            example: ERROR_EXAMPLE,
            examples: { missingAccount: { value: { error: { message: "Open an account." } } } },
          },
        },
      ],
    });
    assert.ok(custom.includes('tab="400"'));
    assert.ok(custom.includes('tab="400 missing account"'));
    assert.ok(custom.includes('"message": "Open an account."'));
  });

  it("keeps an example for a route-specific error", () => {
    const custom = renderOperation({
      ...CREATE_WIDGET,
      responses: [
        ...CREATE_WIDGET.responses,
        {
          headers: [],
          status: "422",
          description: "Request conflicts with the existing widget.",
          body: { kind: "json", schema: ERROR_SCHEMA, example: ERROR_EXAMPLE },
        },
      ],
    });
    assert.ok(custom.includes('tab="422"'));
    assert.ok(!custom.includes('tab="404"'));
  });
});

describe("the operation's panel", () => {
  const markdown = renderOperation(CREATE_WIDGET);

  it("holds the samples and example responses, after the responses list", () => {
    const panel = markdown.slice(markdown.indexOf("<ApiPanel>"), markdown.indexOf("</ApiPanel>"));
    assert.ok(markdown.indexOf("## Responses") < markdown.indexOf("<ApiPanel>"));
    for (const part of ["## Example request", 'tab="cURL"', "## Example responses", 'tab="201"']) {
      assert.ok(panel.includes(part), part);
    }
    // The response fields stay in the body, under Responses.
    assert.ok(markdown.indexOf("**`data`**") < markdown.indexOf("<ApiPanel>"));
    assert.ok(!panel.includes("**`data`**"));
    assert.ok(markdown.endsWith("</ApiPanel>\n\n</ApiOperation>"));
  });

  it("unwraps into the Markdown it holds, links and all", () => {
    const expanded = expandDocsBlocks(`${markdown}\n`, "widgets/create-widget.mdx");
    assert.ok(!/<\/?Api(Operation|Panel|Endpoint)/.test(expanded));
    assert.ok(expanded.startsWith("`POST /v1/widgets/{widgetId}`\n\nThen it shapes it"));
    assert.ok(expanded.includes("## Example request\n\n```bash"));
    assert.ok(expanded.includes("[API key](/docs/developing-with-sdp/authentication) with"));
  });
});

describe("the operation's fields on the page", () => {
  const REFERENCE_PATH = "/repo/apps/sdp-docs/content/docs/reference/api/widgets/create-widget.mdx";
  const object = (properties: ApiSchema["properties"]) => schema({ type: "object", properties });
  const [, , notFound, conflict] = CREATE_WIDGET.responses;
  assert.ok(notFound && conflict);
  const operation: ApiOperation = {
    ...CREATE_WIDGET,
    responses: [
      {
        headers: [],
        status: "200",
        description: "The widget",
        body: {
          kind: "json",
          example: { data: { id: "wdg_1" } },
          schema: object([
            {
              name: "data",
              required: true,
              schema: object([
                {
                  name: "id",
                  required: true,
                  schema: schema({
                    description: "Its ID.\n\n- starts with `wdg_`\n- never reused",
                  }),
                },
                {
                  name: "owner",
                  required: true,
                  schema: object([
                    {
                      name: "address",
                      required: false,
                      schema: object([{ name: "city", required: true, schema: schema({}) }]),
                    },
                  ]),
                },
                {
                  name: "parts",
                  required: true,
                  schema: schema({
                    type: "array",
                    items: object([{ name: "sku", required: true, schema: schema({}) }]),
                  }),
                },
              ]),
            },
          ]),
        },
      },
      notFound,
      conflict,
    ],
  };
  const body = renderOperation(operation);

  type JsxElement = Extract<Nodes, { type: "mdxJsxFlowElement" | "mdxJsxTextElement" }>;
  type JsxAttribute = Extract<JsxElement["attributes"][number], { type: "mdxJsxAttribute" }>;
  const everyNode = (node: Nodes): Nodes[] => [
    node,
    ...("children" in node ? node.children.flatMap(everyNode) : []),
  ];
  const named = (node: Nodes, name: string) =>
    everyNode(node).filter(
      (each): each is JsxElement =>
        (each.type === "mdxJsxFlowElement" || each.type === "mdxJsxTextElement") &&
        each.name === name
    );
  const attributeOf = (element: JsxElement, name: string) =>
    element.attributes.find(
      (attribute): attribute is JsxAttribute =>
        attribute.type === "mdxJsxAttribute" && attribute.name === name
    );
  const classesOf = (node: Nodes) => {
    const className = node.data?.hProperties?.className;
    return Array.isArray(className) ? className : [];
  };
  const textOf = (node: Nodes): string =>
    "value" in node ? node.value : "children" in node ? node.children.map(textOf).join("") : "";
  const laidOut = (path: string, source = body) => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkMdx)
      .use(remarkDocsBlocks, { surface: publicSurface });
    const tree = processor.parse(source);
    processor.runSync(tree, { path });
    return tree;
  };
  const page = laidOut(REFERENCE_PATH);
  const panels = named(page, "ApiResponse");
  const foldsOf = (node: Nodes) =>
    named(node, "ApiFold").map((fold) => attributeOf(fold, "label")?.value);

  it("sets each status as a tab, in order", () => {
    assert.equal(named(page, "ApiResponses").length, 1);
    assert.deepEqual(
      panels.map((panel) => attributeOf(panel, "status")?.value),
      ["200", "404", "409"]
    );
  });

  it("folds every field's own fields behind a count of them", () => {
    const [ok, missing] = panels;
    assert.ok(ok && missing);
    // data, then owner, address and parts inside it.
    assert.deepEqual(foldsOf(ok), ["3 fields", "1 field", "1 field", "1 field"]);
    // error, details inside it, then meta.
    assert.deepEqual(foldsOf(missing), ["3 fields", "1 field", "1 field"]);
  });

  it("gives a status that points at another one its own copy of those fields", () => {
    const [, missing, conflicting] = panels;
    assert.ok(missing && conflicting);
    assert.ok(!textOf(conflicting).includes("Same fields as"));
    assert.deepEqual(foldsOf(conflicting), foldsOf(missing));
    assert.ok(textOf(conflicting).startsWith("Conflict"));
  });

  it("lists variants inside their field's fold, titled and never folded themselves", () => {
    const [size] = named(page, "ApiFold").filter(
      (fold) => attributeOf(fold, "label")?.value === "2 variants"
    );
    assert.ok(size);
    const variants = everyNode(size).filter((node) =>
      classesOf(node).includes("launch-api-variant")
    );
    assert.deepEqual(
      variants.map((variant) => textOf(variant)),
      ["string", "integer"]
    );
    assert.ok(variants.every((variant) => named(variant, "ApiFold").length === 0));
  });

  it("sets a field's name, type, required and other facts apart on its first line", () => {
    const spans = named(page, "span").map(
      (span) => `${attributeOf(span, "className")?.value}:${textOf(span)}`
    );
    for (const part of [
      "launch-api-field-name:kind",
      "launch-api-field-type:string",
      "launch-api-field-required:required",
      "launch-api-field-facts:one of round, square",
      "visually-hidden:,",
      "launch-api-field-name:page",
      "launch-api-field-facts:greater than 0 · default 1",
    ]) {
      assert.ok(spans.includes(part), part);
    }
    // Text read without styles keeps the parts apart.
    const heads = everyNode(page)
      .filter((node) => classesOf(node).includes("launch-api-field-head"))
      .map(textOf);
    assert.ok(heads.includes("kind string required one of round, square"));
    assert.ok(heads.includes("page integer greater than 0 · default 1"));
    // A loose list keeps a lone field's first line (`*` under details) in its own <p>.
    const lists = everyNode(page).filter((node) => classesOf(node).includes("launch-api-fields"));
    assert.ok(lists.length > 0);
    assert.ok(lists.every((list) => list.type === "list" && list.spread === true));
  });

  it("fails a page with a field line it cannot read", () => {
    assert.throws(
      () => laidOut(REFERENCE_PATH, body.replace("- **`kind`**", "- kind")),
      /create-widget\.mdx: a field list holds an item that is not a field/
    );
  });

  it("fails a page that lists a status twice", () => {
    assert.throws(
      () => laidOut(REFERENCE_PATH, body.replace("- **`409`**", "- **`404`**")),
      /create-widget\.mdx: Responses lists a status twice/
    );
  });

  it("leaves a description's own bullets as prose, neither counted nor folded", () => {
    const [ok] = panels;
    assert.ok(ok);
    const [bullets, ...more] = everyNode(ok).filter(
      (node): node is List => node.type === "list" && !classesOf(node).includes("launch-api-fields")
    );
    assert.ok(bullets && more.length === 0);
    assert.ok(classesOf(bullets).includes("launch-api-field-description"));
    assert.deepEqual(bullets.children.map(textOf), ["starts with wdg_", "never reused"]);
  });

  it("reads a variant titled with code", () => {
    const coded = renderOperation({
      ...operation,
      requestBody: {
        required: true,
        description: null,
        contentType: "application/json",
        schema: object([
          {
            name: "size",
            required: false,
            schema: schema({
              type: null,
              variantMode: "oneOf",
              variants: [
                { title: "`small`", schema: schema({}) },
                { title: "a `large` one", schema: schema({ type: "integer" }) },
              ],
            }),
          },
        ]),
      },
    });
    const variants = everyNode(laidOut(REFERENCE_PATH, coded)).filter((node) =>
      classesOf(node).includes("launch-api-variant")
    );
    assert.deepEqual(variants.map(textOf), ["small", "a large one"]);
  });

  it("keeps search to the Markdown's text, each field once", () => {
    const onReferencePage = () => (_tree: Root, file: { path: string }) => {
      file.path = REFERENCE_PATH;
    };
    const search = structure(body, [
      onReferencePage,
      remarkMdx,
      [remarkDocsBlocks, { surface: publicSurface }],
    ]);
    const markdown = structure(body, [remarkMdx, [remarkDocsBlocks, { surface: publicSurface }]]);
    // The copy that stands in for "Same fields as `404`." is not indexed again.
    assert.deepEqual(search, {
      ...markdown,
      contents: markdown.contents.filter(({ content }) => !content.startsWith("Same fields as")),
    });
    assert.equal(
      search.contents.filter(({ content }) => content.includes("**`error`**")).length,
      1
    );
  });

  it("leaves the Markdown agents get, and pages without an operation, as they are", () => {
    const expanded = expandDocsBlocks(`${body}\n`, "widgets/create-widget.mdx");
    assert.ok(expanded.includes("- **`409`** Conflict\n\n  Same fields as `404`."));
    const guide = laidOut("/repo/apps/sdp-docs/content/docs/guides/widgets.mdx");
    assert.equal(named(guide, "ApiFold").length + named(guide, "ApiResponses").length, 0);
  });
});

describe("renderOperationPage", () => {
  it("titles the page by its summary and describes it by its first sentence", () => {
    assert.ok(
      renderOperationPage(CREATE_WIDGET).startsWith(
        [
          "---",
          "title: Create widget",
          "description: Creates a widget.",
          "icon: method:POST",
          "apiReference: true",
          "---",
          "",
          "<ApiOperation>",
          "",
          '<ApiEndpoint method="POST"',
        ].join("\n")
      )
    );
  });

  it("drops code ticks from the description, which nothing renders as Markdown", () => {
    const page = renderOperationPage({ ...CREATE_WIDGET, description: "Reads `id` values." });
    assert.ok(page.includes("description: Reads id values.\n"));
  });
});

describe("operation groups", () => {
  const widget = (operationId: string, group: string | null): ApiOperation => ({
    ...CREATE_WIDGET,
    operationId,
    endpointId: operationId,
    summary: operationId,
    group,
  });
  const family = (operations: ApiOperation[]) => ({
    name: "Widgets",
    description: "Widget endpoints.",
    operations,
  });

  it("groups a family's operations in the order it first names each group", () => {
    const groups = operationGroups(
      family([widget("a", "Shapes"), widget("b", "Colours"), widget("c", "Shapes")])
    );
    assert.deepEqual(
      groups.map(({ title, operations }) => [title, operations.map((each) => each.operationId)]),
      [
        ["Shapes", ["a", "c"]],
        ["Colours", ["b"]],
      ]
    );
  });

  it("keeps a family flat when it names no group or only one", () => {
    for (const operations of [
      [widget("a", null), widget("b", null)],
      [widget("a", "Shapes"), widget("b", "Shapes")],
    ]) {
      assert.deepEqual(
        operationGroups(family(operations)).map(({ title }) => title),
        [null]
      );
    }
  });

  it("gives each group its heading and table on the family's page", () => {
    const page = renderFamilyIndex(
      family([widget("a", "Shapes"), widget("b", "Colours")]),
      (operation) => `/docs/reference/api/widgets/${operation.endpointId}`
    );
    assert.ok(
      page.includes(
        "## Shapes\n\n<ApiOperationTable>\n\n| Method | Endpoint | Summary |\n| --- | --- | --- |\n| `POST` | `/v1/widgets/{widgetId}` | [a](/docs/reference/api/widgets/a) |\n\n</ApiOperationTable>\n\n## Colours\n\n<ApiOperationTable>"
      )
    );
  });

  it("leaves a group's folder out of its pages' URLs, as Fumadocs does", () => {
    assert.equal(
      docsPageSlugOf("reference/api/payments/(transfers)/list-payment-transfers.mdx"),
      "reference/api/payments/list-payment-transfers"
    );
    assert.equal(
      docsPageSlugOf("reference/api/payments/index.mdx"),
      "reference/api/payments/index"
    );
  });
});

describe("renderApiIndex", () => {
  const families: ApiFamily[] = [
    { name: "Widgets", description: "Create and read widgets.", operations: [CREATE_WIDGET] },
    { name: "Projects", description: "Manage project settings.", operations: [CREATE_WIDGET] },
  ];
  const page = renderApiIndex(
    families,
    (family) => `/docs/reference/api/${family.name.toLowerCase()}`,
    "/docs/postman/collection.json"
  );

  it("links each family once and leaves its operations on the family page", () => {
    for (const family of families) {
      const link = `[${family.name}](/docs/reference/api/${family.name.toLowerCase()})`;
      assert.equal(page.split(link).length - 1, 1);
      assert.ok(page.includes(family.description));
    }
    assert.doesNotMatch(page, /ApiOperationTable|\| Method \| Endpoint \| Summary \|/);
    assert.ok(!page.includes(CREATE_WIDGET.summary));
    assert.ok(!page.includes(CREATE_WIDGET.path));
    assert.ok(!page.includes(CREATE_WIDGET.endpointId));
    assert.ok(page.includes("[API conventions](/docs/reference/conventions)"));
    assert.ok(page.includes('href="/docs/postman/collection.json" download'));
  });

  it("keeps family descriptions and Markdown family links in the agent view", () => {
    const markdown = expandDocsBlocks(page, "reference/api/index.mdx");
    assert.doesNotMatch(markdown, /ApiFamilyList|ActionLinks|ApiOperationTable/);
    for (const family of families) {
      assert.ok(
        markdown.includes(`[${family.name}](/docs/reference/api/${family.name.toLowerCase()}.md)`)
      );
      assert.ok(markdown.includes(family.description));
    }
    assert.ok(!markdown.includes(CREATE_WIDGET.path));
  });

  it("summarizes the directory while keeping the full description on the family page", () => {
    const family: ApiFamily = {
      name: "Projects",
      description: "Manage project settings. Project members use the dashboard.",
      operations: [CREATE_WIDGET],
    };
    const directory = renderApiIndex(
      [family],
      () => "/docs/reference/api/projects",
      "/docs/postman/collection.json"
    );
    const familyPage = renderFamilyIndex(
      family,
      (operation) => `/docs/reference/api/projects/${operation.endpointId}`
    );
    assert.ok(directory.includes("Manage project settings."));
    assert.ok(!directory.includes("Project members use the dashboard."));
    assert.ok(familyPage.includes(family.description));
  });

  it("escapes family text that would otherwise open MDX expressions or JSX", () => {
    const escaped = renderApiIndex(
      [
        {
          name: "Widgets {owned} <public>",
          description: "Read {state} < safely with `x < y` as code. Preserve more details.",
          operations: [CREATE_WIDGET],
        },
      ],
      () => "/docs/reference/api/widgets",
      "/docs/postman/collection.json"
    );
    assert.ok(escaped.includes("Widgets \\{owned\\} \\<public>"));
    assert.ok(escaped.includes("Read \\{state\\} \\< safely with `x < y` as code."));
    const body = escaped.replace(/^---[\s\S]*?---\r?\n/, "");
    assert.doesNotThrow(() => unified().use(remarkParse).use(remarkMdx).parse(body));
  });
});

describe("renderFamilyIndex", () => {
  const page = renderFamilyIndex(
    { name: "Widgets", description: "Widget endpoints.", operations: [CREATE_WIDGET] },
    (operation) => `/docs/reference/api/widgets/${operation.endpointId}`
  );

  it("is the family's table, each row linking to its operation's page", () => {
    assert.ok(page.startsWith("---\ntitle: Widgets\ndescription: Widget endpoints.\n---\n"));
    assert.ok(
      page.includes(
        "| `POST` | `/v1/widgets/{widgetId}` | [Create widget](/docs/reference/api/widgets/create-widget) |"
      )
    );
  });

  it("links each row to the operation's Markdown in the Markdown agents get", () => {
    const markdown = expandDocsBlocks(page, "widgets/index.mdx");
    assert.ok(!markdown.includes("ApiOperationTable"));
    assert.ok(
      markdown.includes("| [Create widget](/docs/reference/api/widgets/create-widget.md) |")
    );
  });

  it("fails on a row that links anything but a docs page inline", () => {
    for (const link of ["[x](https://example.com)", "[x](/docs/a#b)", '[x](/docs/a "t")']) {
      const table = `<ApiOperationTable>\n\n| Summary |\n| --- |\n| ${link} |\n\n</ApiOperationTable>\n`;
      assert.throws(() => expandDocsBlocks(table, "t.mdx"), /not a docs page inline/);
    }
  });

  it("keeps a summary's MDX escapes and escapes its pipes", () => {
    const table = renderFamilyIndex(
      {
        name: "Widgets",
        description: "Widget endpoints.",
        operations: [{ ...CREATE_WIDGET, summary: "Read {a} | b" }],
      },
      (operation) => `/docs/reference/api/widgets/${operation.endpointId}`
    );
    assert.ok(
      table.includes("| [Read \\{a\\} \\| b](/docs/reference/api/widgets/create-widget) |")
    );
  });
});

describe("tableCell", () => {
  it("escapes the pipes that would end a cell and only those", () => {
    assert.equal(tableCell("a | b"), "a \\| b");
    assert.equal(tableCell("a \\| b"), "a \\| b");
    assert.equal(tableCell("a \\\\| b"), "a \\\\\\| b");
    assert.equal(tableCell("`x|y`"), "`x\\|y`");
  });
});

describe("splitFirstSentence", () => {
  it("splits at the first sentence end before a capital, a code span or a parenthesis", () => {
    assert.deepEqual(splitFirstSentence("Lists wallets. Use `page` to page."), {
      first: "Lists wallets.",
      rest: "Use `page` to page.",
    });
    assert.deepEqual(splitFirstSentence("Reads v1.2 values. `id` names it."), {
      first: "Reads v1.2 values.",
      rest: "`id` names it.",
    });
    assert.deepEqual(splitFirstSentence("One sentence only."), {
      first: "One sentence only.",
      rest: null,
    });
  });
});

describe("Markdown helpers", () => {
  it("fences a code span around backticks", () => {
    assert.equal(codeSpan("plain"), "`plain`");
    assert.equal(codeSpan("a`b"), "``a`b``");
    assert.equal(codeSpan("`edge`"), "`` `edge` ``");
  });

  it("leaves text without MDX syntax as it is", () => {
    assert.equal(mdxText("Plain text, `code` and a <tag>"), "Plain text, `code` and a \\<tag>");
  });
});

describe("<ApiEndpoint />", () => {
  const page =
    '---\ntitle: Widgets\n---\n\n<ApiEndpoint method="GET" path="/v1/widgets/{widgetId}" />\n';

  it("is `METHOD /path` in the Markdown agents and the llms files get", () => {
    assert.equal(
      expandDocsBlocks(page, "widgets.mdx"),
      "---\ntitle: Widgets\n---\n\n`GET /v1/widgets/{widgetId}`\n"
    );
  });

  it("stays a component on the page, with the same text for search", () => {
    const body = page.replace(/^---[\s\S]*?---\n/, "");
    const processor = unified()
      .use(remarkParse)
      .use(remarkMdx)
      .use(remarkDocsBlocks, { surface: publicSurface });
    const tree = processor.parse(body);
    processor.runSync(tree);
    const [element] = tree.children;
    assert.equal(element?.type, "mdxJsxFlowElement");
    const search = structure(body, [remarkMdx, [remarkDocsBlocks, { surface: publicSurface }]]);
    assert.deepEqual(
      search.contents.map(({ content }) => content),
      ["GET /v1/widgets/{widgetId}"]
    );
  });

  it("refuses a method the API does not use", () => {
    assert.throws(() =>
      expandDocsBlocks('<ApiEndpoint method="TRACE" path="/health" />\n', "bad.mdx")
    );
  });
});

describe("fact separators", () => {
  const facts = "- **`page`** · `integer` · greater than 0\n";
  const compiled = (path: string) => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkMdx)
      .use(remarkDocsBlocks, { surface: publicSurface });
    return JSON.stringify(processor.runSync(processor.parse(facts), { path }));
  };

  it("sets each dot apart on a generated reference page, and only there", () => {
    const page = compiled("/repo/apps/sdp-docs/content/docs/reference/api/widgets/list.mdx");
    assert.equal(page.match(/launch-api-separator/g)?.length, 2);
    const guide = compiled("/repo/apps/sdp-docs/content/docs/guides/widgets.mdx");
    assert.ok(!guide.includes("launch-api-separator"));
  });

  it("keeps the dots as text in the Markdown agents get", () => {
    assert.equal(expandDocsBlocks(facts, "content/docs/reference/api/widgets/list.mdx"), facts);
  });
});

describe("method badges", () => {
  const table = "| Method | Endpoint |\n| --- | --- |\n| `GET` | `/v1/widgets` |\n";
  const compiled = (path: string) => {
    const processor = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkMdx)
      .use(remarkDocsBlocks, { surface: publicSurface });
    return JSON.stringify(processor.runSync(processor.parse(table), { path }));
  };

  it("colours a table's method cell on a generated reference page, and only there", () => {
    const page = compiled("/repo/apps/sdp-docs/content/docs/reference/api/widgets/index.mdx");
    assert.equal(page.match(/"launch-api-method"/g)?.length, 1);
    assert.ok(page.includes('"name":"data-method","value":"GET"'));
    assert.ok(page.includes('"type":"inlineCode","value":"/v1/widgets"'));
    const guide = compiled("/repo/apps/sdp-docs/content/docs/guides/widgets.mdx");
    assert.ok(!guide.includes("launch-api-method"));
  });
});

describe("<ActionLinks>", () => {
  it("is its links alone in the Markdown agents get", () => {
    const links = [
      '<a href="/docs/postman/collection.json" download>Download Postman collection</a>',
      '<a href="/docs/postman/collection.json">Open raw JSON</a>',
    ];
    const page = `<ActionLinks>\n  ${links[0]}\n  ${links[1]}\n</ActionLinks>\n`;
    assert.equal(expandDocsBlocks(page, "postman-collection.mdx"), `${links[0]}\n  ${links[1]}\n`);
  });
});

describe("stripMdxEsm", () => {
  it("drops the page's imports and keeps an import inside a code fence", () => {
    const page = [
      'import { Tab } from "fumadocs-ui/components/tabs";',
      "",
      "Call it:",
      "",
      '```python tab="Python"',
      "import os, requests",
      "",
      'r = requests.get("https://sdp-api.solana.com/health")',
      "```",
      "",
    ].join("\n");
    const markdown = stripMdxEsm(page, "page.mdx");
    assert.ok(!markdown.includes("fumadocs-ui"));
    assert.ok(markdown.includes("import os, requests\n\nr = requests.get"));
  });
});
