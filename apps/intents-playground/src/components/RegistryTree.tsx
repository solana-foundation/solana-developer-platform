import { useState } from "react";

import {
  deprecationText,
  type ListedImplementation,
  type ListedIndex,
  type ListedInterface,
  type Registry,
} from "@/api";
import { describe } from "@/errors";
import { useCircuitVersion } from "@/queries";

interface Props {
  registry: Registry;
  selectedInterface: string | null;
  selectedImplementation: string | null;
  showUnapproved: boolean;
  onShowUnapproved: (show: boolean) => void;
  onSelectInterface: (address: string) => void;
  onSelectImplementation: (implementation: ListedImplementation) => void;
}

/// Each organization with its packages, each package with its interfaces, and each interface with the
/// implementations behind it. Documents in no package come first. An organization's implementations of
/// other organizations' interfaces follow its interfaces.
export function RegistryTree(props: Props) {
  const { registry, showUnapproved } = props;
  const visible = registry.implementations.filter(
    (implementation) => showUnapproved || implementation.approved
  );

  return (
    <aside className="sidebar">
      <div className="sb-top tree">
        <div className="sb-header">
          <div className="org-btn">
            <div className="org-avatar" />
            <span className="org-name">Intents registry</span>
          </div>
        </div>

        <nav className="nav-groups">
          {registry.organizations.map((organization) => (
            <div className="nav-group" key={organization.address}>
              <div className="nav-section-label">{organization.name}</div>
              {packagesOf(registry, visible, organization.name).map((group) => (
                <PackageItems key={group.name ?? ""} group={group} {...props} />
              ))}
            </div>
          ))}
        </nav>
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

/// What one package of an organization lists. `name` is null for the documents in no package.
interface PackageGroup {
  name: string | null;
  interfaces: ListedInterface[];
  /// The package's implementations of other organizations' interfaces.
  foreign: ListedImplementation[];
  circuits: ListedIndex[];
  /// Every visible implementation, which each interface filters for its own.
  implementations: ListedImplementation[];
}

function packagesOf(
  registry: Registry,
  visible: ListedImplementation[],
  organization: string
): PackageGroup[] {
  const ownInterfaces = new Set(registry.interfaces.map((listed) => listed.id));
  const interfaces = registry.interfaces.filter((listed) => listed.organization === organization);
  const foreign = visible.filter(
    (implementation) =>
      implementation.organization === organization &&
      !interfaces.some((listed) => listed.id === implementation.interface) &&
      ownInterfaces.has(implementation.interface ?? "")
  );
  const circuits = (registry.circuits ?? []).filter(
    (circuit) => circuit.organization === organization
  );
  const names = [
    ...new Set([...interfaces, ...foreign, ...circuits].map((listed) => listed.package)),
  ];
  const ordered = names.sort((a, b) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)));
  const inPackage = (name: string | null) => (listed: ListedIndex) => listed.package === name;

  return ordered.map((name) => ({
    name,
    interfaces: interfaces.filter(inPackage(name)),
    foreign: foreign.filter(inPackage(name)),
    circuits: circuits.filter(inPackage(name)),
    implementations: visible,
  }));
}

function PackageItems(props: Props & { group: PackageGroup }) {
  const { group } = props;

  return (
    <>
      {group.name !== null && <div className="tree-package">{group.name}</div>}
      {group.interfaces.map((listed) => (
        <InterfaceItem
          key={listed.address}
          listed={listed}
          implementations={group.implementations.filter(
            (implementation) => implementation.interface === listed.id
          )}
          {...props}
        />
      ))}
      {group.foreign.map((implementation) => (
        <ImplementationItem
          key={implementation.address}
          implementation={implementation}
          {...props}
        />
      ))}
      {group.circuits.map((circuit) => (
        <CircuitItem key={circuit.address} circuit={circuit} />
      ))}
    </>
  );
}

function InterfaceItem(
  props: Props & { listed: ListedInterface; implementations: ListedImplementation[] }
) {
  const { listed, implementations } = props;
  const open = props.selectedInterface === listed.address;

  return (
    <>
      <button
        type="button"
        className={`nav-item tree-item ${open ? "active open" : ""}`}
        onClick={() => props.onSelectInterface(listed.address)}
      >
        <span className="tree-name">{listed.id?.split("/")[1] ?? listed.address}</span>
        <span className="tree-version">{listed.head ?? "no head"}</span>
      </button>

      {open && (
        <div className="sub-nav">
          {implementations.map((implementation) => (
            <ImplementationItem
              key={implementation.address}
              implementation={implementation}
              {...props}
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
      onClick={() => props.onSelectImplementation(implementation)}
    >
      <span className="tree-name">
        {implementation.id?.split("/")[1] ?? implementation.address}
      </span>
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
function CircuitItem({ circuit }: { circuit: ListedIndex }) {
  const [open, setOpen] = useState(false);
  const version = circuit.head ?? circuit.versions.at(-1)?.version ?? null;
  const read = useCircuitVersion(circuit.id, version, open);
  const document = read.data?.document ?? null;

  return (
    <>
      <button
        type="button"
        className={`nav-item tree-item ${open ? "open" : ""}`}
        onClick={() => setOpen(!open)}
      >
        <span className="tree-name">{circuit.name}</span>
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
