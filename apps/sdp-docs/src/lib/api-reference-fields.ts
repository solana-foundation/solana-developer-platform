import type { List, ListItem, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import {
  FACT_SEPARATOR,
  REQUIRED_FACT,
  RESPONSES_HEADING,
  SAME_FIELDS_LEAD,
  VARIANT_LEADS,
} from "./api-reference-format";

/**
 * An operation page's fields as the page shows them, where the Markdown agents, search and the
 * llms files get keeps the nested lists the generator writes (scripts/lib/api-reference-page.ts).
 *
 * - A field with fields or variants of its own folds them behind `<ApiFold>`, a native
 *   `<details>`, closed until the reader opens it.
 * - Variants are not folded themselves: they are the alternatives the field's fold lists.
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
 * Lays out the fields of an operation page's `<ApiOperation>` body in place. Other pages, and the
 * samples in `<ApiPanel>`, are left as they are.
 *
 * @param tree - The page's MDX tree, before `remarkDocsBlocks` walks it.
 * @param where - The page's path, for errors.
 */
export function layoutOperationFields(tree: Root, where: string): void {
  const operation = tree.children.find(
    (node): node is FlowElement => node.type === "mdxJsxFlowElement" && node.name === "ApiOperation"
  );
  if (operation === undefined) return;
  let inResponses = false;
  operation.children = operation.children.map((child) => {
    if (child.type === "heading") {
      inResponses = plainTextOf(child.children) === RESPONSES_HEADING;
      return child;
    }
    if (child.type === "paragraph" && isVariantLead(child)) {
      markClass(child, "launch-api-variant-lead");
      return child;
    }
    if (child.type !== "list") return child;
    if (inResponses) return responseTabs(child, where);
    layoutFieldList(child);
    return child;
  });
}

function attribute(name: string, value: string | null): Attribute {
  return { type: "mdxJsxAttribute", name, value };
}

function markClass(node: List | ListItem | Paragraph, className: string): void {
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, className: [className] } };
}

function textElement(className: string, children: PhrasingContent[]): TextElement {
  return {
    type: "mdxJsxTextElement",
    name: "span",
    attributes: [attribute("className", className)],
    children,
  };
}

function plainTextOf(nodes: PhrasingContent[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text" || node.type === "inlineCode") return node.value;
      return "children" in node ? plainTextOf(node.children as PhrasingContent[]) : "";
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

function fieldHeadOf(head: Paragraph): FieldHead | undefined {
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

/** A variant's first line: `**title** · facts…`, its title plain text. */
function isVariantHead(head: Paragraph): boolean {
  const [label] = head.children;
  return label?.type === "strong" && label.children.every((child) => child.type === "text");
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

function partsOf(item: ListItem): ItemParts | undefined {
  const [head, ...rest] = item.children;
  if (head?.type !== "paragraph") return undefined;
  const field = fieldHeadOf(head);
  if (field === undefined && !isVariantHead(head)) return undefined;
  const start = rest.findIndex((node) => node.type === "list" || isVariantLead(node));
  return {
    head,
    field,
    description: start === -1 ? rest : rest.slice(0, start),
    nested: start === -1 ? [] : rest.slice(start),
  };
}

function layoutFieldList(list: List): void {
  markClass(list, "launch-api-fields");
  // A loose list keeps each first line in its own <p>; a tight one (a lone field with no
  // description) would drop it, and the line's class with it.
  list.spread = true;
  for (const item of list.children) {
    const parts = partsOf(item);
    if (parts !== undefined) layoutItem(item, parts);
  }
}

/**
 * One field or variant. A field keeps its first line and description and folds what nests under
 * them. A variant lists its fields as they are, inside its parent field's fold.
 */
function layoutItem(item: ListItem, parts: ItemParts): void {
  const { head, field, description, nested } = parts;
  for (const node of nested) {
    if (node.type === "list") layoutFieldList(node);
    else if (isVariantLead(node)) markClass(node, "launch-api-variant-lead");
  }
  if (field === undefined) {
    markClass(item, "launch-api-variant");
    markClass(head, "launch-api-variant-head");
    return;
  }
  markClass(item, "launch-api-field");
  markClass(head, "launch-api-field-head");
  head.children = headChildren(field);
  for (const node of description) {
    if (node.type === "paragraph") markClass(node, "launch-api-field-description");
  }
  item.children = [head, ...description];
  if (nested.length > 0) item.children.push(fold(nested));
}

/** What separates two values in a fact: `one of \`a\`, \`b\``. */
const VALUE_SEPARATOR = ", ";

/**
 * The first line's parts, each in its own span: name, type, required and the other facts. The
 * commas between a fact's values get a span of their own, so the page can let the chips space
 * them while screen readers and copied text keep them.
 */
function headChildren({ name, type, required, facts }: FieldHead): PhrasingContent[] {
  const parts = [
    textElement("launch-api-field-name", [{ type: "text", value: name }]),
    textElement("launch-api-field-type", [{ type: "text", value: type }]),
  ];
  if (required) {
    parts.push(textElement("launch-api-field-required", [{ type: "text", value: REQUIRED_FACT }]));
  }
  const values = facts.flatMap((node): PhrasingContent[] =>
    node.type === "text" && node.value === VALUE_SEPARATOR
      ? [
          textElement("launch-api-value-comma", [{ type: "text", value: "," }]),
          { type: "text", value: " " },
        ]
      : [node]
  );
  if (values.length > 0) parts.push(textElement("launch-api-field-facts", values));
  return parts;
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
    const previous = nested[index - 1];
    if (previous !== undefined && isVariantLead(previous)) variants += node.children.length;
    else fields += node.children.length;
  });
  const parts = [];
  if (fields > 0) parts.push(countLabel(fields, "field"));
  if (variants > 0) parts.push(countLabel(variants, "variant"));
  return parts.join(", ");
}

function fold(nested: BlockNode[]): FlowElement {
  return {
    type: "mdxJsxFlowElement",
    name: "ApiFold",
    attributes: [attribute("label", foldLabel(nested))],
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

function stripPositions(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  Reflect.deleteProperty(node, "position");
  if ("children" in node && Array.isArray(node.children)) node.children.forEach(stripPositions);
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
    for (const node of nodes) {
      if (node.type === "list") layoutFieldList(node);
      else if (isVariantLead(node)) markClass(node, "launch-api-variant-lead");
    }
    return {
      type: "mdxJsxFlowElement",
      name: "ApiResponse",
      attributes: [attribute("status", status)],
      children: [description, ...nodes],
    };
  });
  return { type: "mdxJsxFlowElement", name: "ApiResponses", attributes: [], children: panels };
}
