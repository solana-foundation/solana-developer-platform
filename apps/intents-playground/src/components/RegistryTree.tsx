import { useState } from "react";

import { deprecationText, type ListedImplementation, type ListedIndex, type Registry } from "@/api";
import { LabelsSection } from "@/components/LabelsSection";
import { describe } from "@/errors";
import { useBunkerMode, useCircuitVersion } from "@/queries";
import {
  ancestorKeys,
  HOME_ORGANIZATION,
  type InterfaceLeaf,
  type PlacedLeaf,
  registryTree,
  type TreeGroup,
} from "@/registry-tree";

interface Props {
  registry: Registry;
  selectedInterface: string | null;
  selectedImplementation: string | null;
  showUnapproved: boolean;
  onShowUnapproved: (show: boolean) => void;
  onSelectInterface: (address: string) => void;
  onSelectImplementation: (implementation: ListedImplementation) => void;
}

/// Which groups of the tree are open, and whether a search filters it.
interface Accordion {
  searching: boolean;
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
}

/// The registry as an accordion. The home organization and the groups that hold the selected
/// interface start open. A search opens every group that holds a match.
export function RegistryTree(props: Props) {
  const { registry, showUnapproved } = props;
  const [query, setQuery] = useState("");
  const [browseToggles, setBrowseToggles] = useState<Record<string, boolean>>({});
  const [searchToggles, setSearchToggles] = useState<Record<string, boolean>>({});
  const bunkerMode = useBunkerMode();

  const visible = registry.implementations.filter(
    (implementation) => showUnapproved || implementation.approved
  );
  const trees = registryTree(registry, visible, query);
  const selected = registry.interfaces.find((listed) => listed.address === props.selectedInterface);
  const selectedAncestors = new Set(selected === undefined ? [] : ancestorKeys(selected));

  const searching = query.trim() !== "";
  const isOpen = (key: string) =>
    searching
      ? (searchToggles[key] ?? true)
      : (browseToggles[key] ?? (key === HOME_ORGANIZATION || selectedAncestors.has(key)));
  const toggle = (key: string) =>
    searching
      ? setSearchToggles({ ...searchToggles, [key]: !isOpen(key) })
      : setBrowseToggles({ ...browseToggles, [key]: !isOpen(key) });
  const accordion: Accordion = { searching, isOpen, toggle };

  return (
    <aside className="sidebar">
      <div className="sb-top tree">
        <div className="sb-header">
          <div className="org-btn">
            <img className="org-logo" src="/logo.svg" alt="" width={28} height={28} />
            <span className="org-name">Intents registry</span>
          </div>
        </div>

        <label className="tree-search">
          <SearchIcon />
          <input
            className="input"
            type="search"
            placeholder="Search interfaces"
            aria-label="Search interfaces and implementations"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSearchToggles({});
            }}
          />
        </label>

        <nav className="tree-groups">
          {trees.map((tree) => (
            <GroupItem key={tree.key} group={tree} depth={0} accordion={accordion} {...props} />
          ))}
          {trees.length === 0 && (
            <div className="tree-empty">Nothing matches “{query.trim()}”.</div>
          )}
        </nav>

        {bunkerMode && <LabelsSection />}
      </div>

      <div className="sb-bottom">
        <label className="tree-switch">
          <span className="toggle">
            <input
              type="checkbox"
              checked={showUnapproved}
              onChange={(event) => props.onShowUnapproved(event.target.checked)}
            />
            <span className="toggle-track" />
            <span className="toggle-thumb" />
          </span>
          Show unapproved implementations
        </label>
      </div>
    </aside>
  );
}

interface TreeProps extends Props {
  accordion: Accordion;
}

/// An organization at depth 0, or a group of names that share a prefix.
function GroupItem(props: TreeProps & { group: TreeGroup; depth: number }) {
  const { group, depth, accordion } = props;
  const open = accordion.isOpen(group.key);

  return (
    <div className={depth === 0 ? "tree-section" : undefined}>
      <button
        type="button"
        className={`tree-group ${depth === 0 ? "tree-org" : ""} ${open ? "open" : ""}`}
        aria-expanded={open}
        title={group.key}
        onClick={() => accordion.toggle(group.key)}
      >
        <ChevronIcon />
        <span className="tree-name">{group.label}</span>
        <span className="tree-count">{group.leafCount}</span>
      </button>

      {open && (
        <div className="tree-children">
          {group.groups.map((child) => (
            <GroupItem key={child.key} {...props} group={child} depth={depth + 1} />
          ))}
          {group.leaves.map((placed) => (
            <LeafItem key={placed.key} {...props} placed={placed} />
          ))}
        </div>
      )}
    </div>
  );
}

function LeafItem(props: TreeProps & { placed: PlacedLeaf }) {
  const { leaf, path } = props.placed;
  const label = path.at(-1) ?? "";

  switch (leaf.kind) {
    case "interface":
      return <InterfaceItem {...props} leaf={leaf} label={label} />;
    case "implementation":
      return <ImplementationItem {...props} implementation={leaf.implementation} />;
    case "circuit":
      return <CircuitItem circuit={leaf.circuit} label={label} />;
  }
}

/// An interface. The selected one lists its implementations, and a search lists the ones it matches.
function InterfaceItem(props: TreeProps & { leaf: InterfaceLeaf; label: string }) {
  const { leaf, accordion } = props;
  const open = props.selectedInterface === leaf.listed.address;
  const listedImplementations = open
    ? leaf.implementations
    : accordion.searching
      ? leaf.matchedImplementations
      : [];

  return (
    <>
      <button
        type="button"
        className={`nav-item tree-item ${open ? "active open" : ""}`}
        title={leaf.listed.id}
        onClick={() => props.onSelectInterface(leaf.listed.address)}
      >
        <span className="tree-name">{props.label}</span>
        <span className="tree-version">{leaf.listed.head ?? "no head"}</span>
      </button>

      {listedImplementations.length > 0 && (
        <div className="sub-nav">
          {listedImplementations.map((implementation) => (
            <ImplementationItem
              key={implementation.address}
              {...props}
              implementation={implementation}
            />
          ))}
        </div>
      )}
    </>
  );
}

function ImplementationItem(props: Props & { implementation: ListedImplementation }) {
  const { implementation } = props;
  const active = props.selectedImplementation === implementation.id;

  return (
    <button
      type="button"
      className={`sub-nav-item tree-item ${active ? "active" : ""}`}
      title={implementation.id}
      onClick={() => props.onSelectImplementation(implementation)}
    >
      <span className="tree-name">{implementation.name}</span>
      {!implementation.approved && <span className="badge badge-amber">unapproved</span>}
      {implementation.deprecation !== null && (
        <span className="badge badge-gray" title={deprecationText(implementation.deprecation)}>
          deprecated
        </span>
      )}
    </button>
  );
}

/// A circuit that shielded recipes prove with. It opens to show its pinned proving keys and sources.
function CircuitItem({ circuit, label }: { circuit: ListedIndex; label: string }) {
  const [open, setOpen] = useState(false);
  const version = circuit.head ?? circuit.versions.at(-1)?.version ?? null;
  const read = useCircuitVersion(circuit.id, version, open);
  const document = read.data?.document ?? null;

  return (
    <>
      <button
        type="button"
        className={`nav-item tree-item ${open ? "open" : ""}`}
        title={circuit.id}
        onClick={() => setOpen(!open)}
      >
        <span className="tree-name">{label}</span>
        <span className="badge badge-gray">circuit</span>
        <span className="tree-version">{version ?? "no head"}</span>
      </button>
      {open && read.error !== null && (
        <div className="sub-nav circuit-detail error-text">{describe(read.error)}</div>
      )}
      {open && document !== null && (
        <div className="sub-nav circuit-detail">
          <div>
            {document.protocol} · {document.proofSystem}
          </div>
          <div title={document.provingKeys}>proving keys {document.provingKeys.slice(0, 12)}…</div>
          {document.sources.map((source) => (
            <div key={source} className="circuit-source" title={source}>
              {source}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function ChevronIcon() {
  return (
    <svg className="tree-chev" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M6 4l4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg className="tree-search-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
