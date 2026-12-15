import type { List, ListItem, Nodes, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import {
  FACT_SEPARATOR,
  REQUIRED_FACT,
  RESPONSES_HEADING,
  SAME_FIELDS_LEAD,
  VALUE_SEPARATOR,
  VARIANT_LEADS,
} from "./api-reference-format";

/**
 * An operation page's fields as the page shows them, where the Markdown agents, search and the
 * llms files get keeps the nested lists the generator writes (scripts/lib/api-reference-page.ts).
 *
 * - A field with fields or variants of its own folds them behind `<ApiFold>`, a native
 *   `<details>`, closed until the reader opens it.
 * - Variants are not folded themselves: they are the alternatives the field's fold lists.
 * - A list whose items are not fields, such as a description's own bullets, stays prose.
 * - `## Responses` becomes `<ApiResponses>`, a tab per status. A status whose Markdown points at
 *   an earlier one (`Same fields as \`400\`.`) gets a copy of those fields, so each tab stands on
 *   its own; the copies carry no source position, so search indexes the fields once.
 *
 * Every element it adds takes string attributes only and carries no source position.
 */

type FlowElement = Extract<RootContent, { type: "mdxJsxFlowElement" }>;
type TextElement = Extract<RootContent, { type: "mdxJsxTextElement" }>;
type Attribute = FlowElement["attributes"][number];
type BlockNode = ListItem["children"][number];

/**
 * Lays out the fields of an operation page's `<ApiOperation>` body in place, before
 * `remarkDocsBlocks` walks the tree. Other pages, and the samples in `<ApiPanel>`, are left as
 * they are.
 */
export function layoutOperationFields(tree: Root, where: string): void {
  const operation = tree.children.find(
    (node): node is FlowElement => node.type === "mdxJsxFlowElement" && node.name === "ApiOperation"
  );
  if (operation === undefined) return;
  let inResponses = false;
  operation.children = operation.children.map((child) => {
    if (child.type === "heading") inResponses = plainTextOf(child.children) === RESPONSES_HEADING;
    return inResponses && child.type === "list" ? responseTabs(child, where) : child;
  });
  layoutBlocks(operation.children, where);
}

function attribute(name: string, value: string): Attribute {
  return { type: "mdxJsxAttribute", name, value };
}

function markClass(node: List | ListItem | Paragraph, className: string): void {
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, className: [className] } };
}

/**
 * An inline `<span>` around `children`, its class first and then any other string attributes, for
 * what a reference page shows apart from its Markdown. `remarkDocsBlocks` builds its fact
 * separators and method badges with it too.
 */
export function classedSpan(
  className: string,
  children: PhrasingContent[],
  attributes: Readonly<Record<string, string>> = {}
): TextElement {
  return {
    type: "mdxJsxTextElement",
    name: "span",
    attributes: Object.entries({ className, ...attributes }).map(([name, value]) =>
      attribute(name, value)
    ),
    children,
  };
}

function plainTextOf(nodes: PhrasingContent[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text" || node.type === "inlineCode") return node.value;
      return "children" in node ? plainTextOf(node.children) : "";
    })
    .join("");
}

function isVariantLead(node: BlockNode | RootContent): node is Paragraph {
  if (node.type !== "paragraph") return false;
  const [only, ...rest] = node.children;
  return (
    rest.length === 0 &&
    only?.type === "text" &&
    Object.values<string>(VARIANT_LEADS).includes(only.value)
  );
}

/** A field's first line: `**\`name\`** · \`type\` · required · facts…`. */
type FieldHead = { name: string; type: string; required: boolean; facts: PhrasingContent[] };

/** Read a generated field's facts separately from its prose description. */
export function fieldHeadOf(head: Paragraph): FieldHead | undefined {
  const [label, separator, type, ...rest] = head.children;
  if (label?.type !== "strong") return undefined;
  const [name, ...more] = label.children;
  if (name?.type !== "inlineCode" || more.length > 0) return undefined;
  if (separator?.type !== "text" || separator.value !== FACT_SEPARATOR) return undefined;
  if (type?.type !== "inlineCode") return undefined;
  const [first, ...others] = rest;
  if (first === undefined)
    return { name: name.value, type: type.value, required: false, facts: [] };
  if (first.type !== "text" || !first.value.startsWith(FACT_SEPARATOR)) return undefined;
  let lead = first.value.slice(FACT_SEPARATOR.length);
  const required = lead === REQUIRED_FACT || lead.startsWith(`${REQUIRED_FACT}${FACT_SEPARATOR}`);
  if (required) lead = lead.slice(REQUIRED_FACT.length + FACT_SEPARATOR.length);
  const facts = lead === "" ? others : [{ ...first, value: lead }, ...others];
  return { name: name.value, type: type.value, required, facts };
}

/** A variant's first line: `**title** · facts…`, its title text and code (`**\`small\`**`). */
function isVariantHead(head: Paragraph): boolean {
  const [label] = head.children;
  return (
    label?.type === "strong" &&
    label.children.every((child) => child.type === "text" || child.type === "inlineCode")
  );
}

/** A list of fields: some item leads with a field's first line. Any other list is prose. */
function isFieldList(list: List): boolean {
  return list.children.some((item) => {
    const [head] = item.children;
    return head?.type === "paragraph" && fieldHeadOf(head) !== undefined;
  });
}

/** Whether `nodes[index]` is a list of variants: the list right after their lead (`One of:`). */
function isVariantList(nodes: BlockNode[], index: number): boolean {
  const previous = nodes[index - 1];
  return nodes[index]?.type === "list" && previous !== undefined && isVariantLead(previous);
}

/**
 * A field or variant's parts: its first line, its description, and what nests under them (its
 * fields, or its variants after their lead, `One of:`). A field is a `FieldHead`; a variant has
 * none.
 */
type ItemParts = {
  head: Paragraph;
  field: FieldHead | undefined;
  description: BlockNode[];
  nested: BlockNode[];
};

/** What a list holds: fields, or the variants after their lead. */
type ListKind = "field" | "variant";

function partsOf(item: ListItem, kind: ListKind): ItemParts | undefined {
  const [head, ...rest] = item.children;
  if (head?.type !== "paragraph") return undefined;
  const field = kind === "field" ? fieldHeadOf(head) : undefined;
  const readable = kind === "field" ? field !== undefined : isVariantHead(head);
  if (!readable) return undefined;
  // What nests starts at the first field list or variant lead; a list before it is description.
  const start = rest.findIndex(
    (node) => isVariantLead(node) || (node.type === "list" && isFieldList(node))
  );
  return {
    head,
    field,
    description: start === -1 ? rest : rest.slice(0, start),
    nested: start === -1 ? [] : rest.slice(start),
  };
}

/**
 * Lays out sibling nodes: a field list, and a list of variants after its lead (`One of:`). Any
 * other list, such as a description's own bullets, stays prose.
 */
function layoutBlocks(nodes: BlockNode[], where: string): void {
  nodes.forEach((node, index) => {
    if (isVariantLead(node)) markClass(node, "launch-api-variant-lead");
    if (node.type !== "list") return;
    if (isVariantList(nodes, index)) layoutList(node, "variant", where);
    else if (isFieldList(node)) layoutList(node, "field", where);
  });
}

function layoutList(list: List, kind: ListKind, where: string): void {
  markClass(list, "launch-api-fields");
  // A loose list keeps each first line in its own <p>; a tight one (a lone field with no
  // description) would drop it, and the line's class with it.
  list.spread = true;
  for (const item of list.children) {
    const parts = partsOf(item, kind);
    if (parts === undefined) {
      throw new Error(`${where}: a ${kind} list holds an item that is not a ${kind}`);
    }
    layoutItem(item, parts, where);
  }
}

/**
 * One field or variant. A field keeps its first line and description and folds what nests under
 * them. A variant lists its fields as they are, inside its parent field's fold.
 */
function layoutItem(item: ListItem, parts: ItemParts, where: string): void {
  const { head, field, description, nested } = parts;
  // Counted before the layout below rewrites the first lines it reads fields by.
  const label = foldLabel(nested);
  layoutBlocks(nested, where);
  if (field === undefined) {
    markClass(item, "launch-api-variant");
    markClass(head, "launch-api-variant-head");
    return;
  }
  markClass(item, "launch-api-field");
  markClass(head, "launch-api-field-head");
  head.children = headChildren(field);
  for (const node of description) {
    if (node.type === "paragraph" || node.type === "list") {
      markClass(node, "launch-api-field-description");
    }
  }
  item.children = [head, ...description];
  if (nested.length > 0) item.children.push(fold(nested, label));
}

/**
 * The first line's parts, each in its own span: name, type, required and the other facts. A space
 * sits between spans so the line's text reads apart without styles; on the page the head's gap
 * spaces them. The commas between a fact's values are visually hidden, so the chips space them
 * while screen readers and copied text keep them.
 */
function headChildren({ name, type, required, facts }: FieldHead): PhrasingContent[] {
  const parts = [
    classedSpan("launch-api-field-name", [{ type: "text", value: name }]),
    classedSpan("launch-api-field-type", [{ type: "text", value: type }]),
  ];
  if (required) {
    parts.push(classedSpan("launch-api-field-required", [{ type: "text", value: REQUIRED_FACT }]));
  }
  const values = facts.flatMap((node): PhrasingContent[] =>
    node.type === "text" && node.value === VALUE_SEPARATOR
      ? [
          classedSpan("visually-hidden", [{ type: "text", value: "," }]),
          { type: "text", value: " " },
        ]
      : [node]
  );
  if (values.length > 0) parts.push(classedSpan("launch-api-field-facts", values));
  return parts.flatMap((part, index): PhrasingContent[] =>
    index === 0 ? [part] : [{ type: "text", value: " " }, part]
  );
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What a fold holds, by count: `17 fields`, `2 variants`, or both. */
function foldLabel(nested: BlockNode[]): string {
  let fields = 0;
  let variants = 0;
  nested.forEach((node, index) => {
    if (node.type !== "list") return;
    if (isVariantList(nested, index)) variants += node.children.length;
    else if (isFieldList(node)) fields += node.children.length;
  });
  const parts = [];
  if (fields > 0) parts.push(countLabel(fields, "field"));
  if (variants > 0) parts.push(countLabel(variants, "variant"));
  return parts.join(", ");
}

function fold(nested: BlockNode[], label: string): FlowElement {
  return {
    type: "mdxJsxFlowElement",
    name: "ApiFold",
    attributes: [attribute("label", label)],
    children: nested,
  };
}

/** A status's code, its description and the nodes of its body, from `- **\`200\`** …`. */
type StatusEntry = { status: string; description: Paragraph; body: BlockNode[] };

function statusOf(item: ListItem, where: string): StatusEntry {
  const [head, ...body] = item.children;
  const [label, ...text] = head?.type === "paragraph" ? head.children : [];
  const code = label?.type === "strong" ? label.children[0] : undefined;
  if (head?.type !== "paragraph" || code?.type !== "inlineCode" || !/^\d{3}$/.test(code.value)) {
    throw new Error(`${where}: a Responses entry does not lead with its status`);
  }
  const [first, ...others] = text;
  head.children =
    first?.type === "text" ? [{ ...first, value: first.value.trimStart() }, ...others] : text;
  markClass(head, "launch-api-response-description");
  return { status: code.value, description: head, body };
}

/** The status a body points at (`Same fields as \`400\`.`), or undefined. */
function sameFieldsAs(body: BlockNode[]): string | undefined {
  const [only, ...rest] = body;
  if (rest.length > 0 || only?.type !== "paragraph") return undefined;
  const [lead, status, end, ...more] = only.children;
  if (more.length > 0 || lead?.type !== "text" || lead.value !== SAME_FIELDS_LEAD) return undefined;
  if (status?.type !== "inlineCode" || end?.type !== "text" || end.value !== ".") return undefined;
  return status.value;
}

function stripPositions(node: Nodes): void {
  delete node.position;
  if ("children" in node) node.children.forEach(stripPositions);
}

/** A copy of `nodes` with no source positions, which search would otherwise index again. */
function unpositioned(nodes: BlockNode[]): BlockNode[] {
  const copies = structuredClone(nodes);
  copies.forEach(stripPositions);
  return copies;
}

function responseTabs(list: List, where: string): FlowElement {
  const entries = list.children.map((item) => statusOf(item, where));
  const bodies = new Map(entries.map((entry) => [entry.status, entry.body]));
  // A status is a tab's value and key, so two of one would leave a tab with two panels.
  if (bodies.size < entries.length) throw new Error(`${where}: Responses lists a status twice`);
  // Every copy is taken from the Markdown's own nodes before any body is laid out.
  const shown = entries.map((entry) => {
    const listed = sameFieldsAs(entry.body);
    if (listed === undefined) return { ...entry, nodes: entry.body };
    const source = bodies.get(listed);
    if (source === undefined) {
      throw new Error(
        `${where}: ${entry.status} points at ${listed}, which the page does not list`
      );
    }
    return { ...entry, nodes: unpositioned(source) };
  });
  const panels = shown.map(({ status, description, nodes }): FlowElement => {
    layoutBlocks(nodes, where);
    return {
      type: "mdxJsxFlowElement",
      name: "ApiResponse",
      attributes: [attribute("status", status)],
      children: [description, ...nodes],
    };
  });
  return { type: "mdxJsxFlowElement", name: "ApiResponses", attributes: [], children: panels };
}
