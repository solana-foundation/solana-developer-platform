// The registry as a tree. Each organization is a root, and each `.` in a document's name opens a
// group: `solana.org/multisig.propose` is `solana.org` › `multisig` › `propose`.

import type { ListedImplementation, ListedIndex, ListedInterface, Registry } from "@/api";

/// The organization whose section is open when the page loads.
export const HOME_ORGANIZATION = "solana.org";

export interface InterfaceLeaf {
  kind: "interface";
  listed: ListedInterface;
  implementations: ListedImplementation[];
  /// The implementations that the search matches. Empty when nothing is searched.
  matchedImplementations: ListedImplementation[];
}

/// An organization's implementation of another organization's interface.
export interface ImplementationLeaf {
  kind: "implementation";
  implementation: ListedImplementation;
}

export interface CircuitLeaf {
  kind: "circuit";
  circuit: ListedIndex;
}

export type TreeLeaf = InterfaceLeaf | ImplementationLeaf | CircuitLeaf;

/// A document at its place in the tree. The last part of `path` is its label.
export interface PlacedLeaf {
  key: string;
  path: string[];
  leaf: TreeLeaf;
}

export interface TreeGroup {
  key: string;
  label: string;
  groups: TreeGroup[];
  leaves: PlacedLeaf[];
  leafCount: number;
}

/// Each organization as a tree of the documents that match `query`. An empty query matches all.
export function registryTree(
  registry: Registry,
  visible: ListedImplementation[],
  query: string
): TreeGroup[] {
  const needle = query.trim().toLowerCase();
  const trees = registry.organizations.map((organization) =>
    groupAt(organization.name, [], leavesOf(registry, visible, organization.name, needle))
  );

  return needle === "" ? trees : trees.filter((tree) => tree.leafCount > 0);
}

/// The keys of the groups that hold `listed`, from its organization down.
export function ancestorKeys(listed: ListedInterface): string[] {
  const parts = listed.name.split(".").slice(0, -1);

  return [...Array(parts.length + 1).keys()].map((end) =>
    groupKey(listed.organization, parts.slice(0, end))
  );
}

function groupKey(organization: string, prefix: string[]): string {
  return [organization, ...prefix].join("/");
}

function matches(index: ListedIndex, needle: string): boolean {
  return [index.id, index.name].some((text) => text.toLowerCase().includes(needle));
}

function byName(a: ListedIndex, b: ListedIndex): number {
  return a.name.localeCompare(b.name);
}

function interfaceLeaf(
  listed: ListedInterface,
  visible: ListedImplementation[],
  needle: string
): InterfaceLeaf {
  const implementations = visible.filter(
    (implementation) => implementation.interface === listed.id
  );
  const matchedImplementations =
    needle === ""
      ? []
      : implementations.filter((implementation) => matches(implementation, needle));

  return { kind: "interface", listed, implementations, matchedImplementations };
}

function leavesOf(
  registry: Registry,
  visible: ListedImplementation[],
  organization: string,
  needle: string
): PlacedLeaf[] {
  const listedIds = new Set(registry.interfaces.map((listed) => listed.id));
  const own = registry.interfaces.filter((listed) => listed.organization === organization);
  const ownIds = new Set(own.map((listed) => listed.id));
  const kept = (index: ListedIndex) => needle === "" || matches(index, needle);

  const interfaces = [...own]
    .sort(byName)
    .map((listed) => interfaceLeaf(listed, visible, needle))
    .filter((leaf) => kept(leaf.listed) || leaf.matchedImplementations.length > 0);
  const foreign = visible
    .filter(
      (implementation) =>
        implementation.organization === organization &&
        !ownIds.has(implementation.interface ?? "") &&
        listedIds.has(implementation.interface ?? "")
    )
    .filter(kept)
    .sort(byName)
    .map((implementation): ImplementationLeaf => ({ kind: "implementation", implementation }));
  const circuits = (registry.circuits ?? [])
    .filter((circuit) => circuit.organization === organization)
    .filter(kept)
    .sort(byName)
    .map((circuit): CircuitLeaf => ({ kind: "circuit", circuit }));

  return [...interfaces, ...foreign, ...circuits].map((leaf) => {
    const index = indexOf(leaf);

    return { key: index.address, path: index.name.split("."), leaf };
  });
}

function indexOf(leaf: TreeLeaf): ListedIndex {
  switch (leaf.kind) {
    case "interface":
      return leaf.listed;
    case "implementation":
      return leaf.implementation;
    case "circuit":
      return leaf.circuit;
  }
}

/// The group of the leaves whose names start with `prefix`. Each leaf holds at least one more part.
function groupAt(organization: string, prefix: string[], placed: PlacedLeaf[]): TreeGroup {
  const depth = prefix.length;
  const isHere = (entry: PlacedLeaf) => entry.path.length === depth + 1;
  const nested = placed.filter((entry) => !isHere(entry));
  const heads = [...new Set(nested.map((entry) => entry.path[depth] ?? ""))].sort((a, b) =>
    a.localeCompare(b)
  );

  return {
    key: groupKey(organization, prefix),
    label: prefix.at(-1) ?? organization,
    groups: heads.map((head) =>
      groupAt(
        organization,
        [...prefix, head],
        nested.filter((entry) => entry.path[depth] === head)
      )
    ),
    leaves: placed.filter(isHere),
    leafCount: placed.length,
  };
}
