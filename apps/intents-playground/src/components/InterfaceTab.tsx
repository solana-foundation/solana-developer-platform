import type { ListedInterface, Registry } from "@/api";
import { indexAuthority, PublishedDocument } from "@/components/IndexDocument";
import { AddressRow, Row } from "@/components/Plan";
import { useInterfaceVersion } from "@/queries";

/// The selected interface: its index, and its definition as the registry holds it.
export function InterfaceTab({
  listed,
  organizations,
}: {
  listed: ListedInterface | null;
  organizations: Registry["organizations"];
}) {
  const read = useInterfaceVersion(listed?.id ?? null, listed?.shown ?? null);

  if (listed === null) {
    return <div className="section-sub">Select an interface to see its definition.</div>;
  }

  const update = indexAuthority(listed.updateAuthority, listed.organization, organizations);
  const approve = indexAuthority(listed.approveAuthority, listed.organization, organizations);

  return (
    <>
      <div>
        <div className="section-title">{listed.id}</div>
        <div className="section-sub">
          {listed.shown} · {listed.approveNewVersions ? "approves" : "does not approve"} new
          versions of approved implementations
        </div>
      </div>
      <div className="data-rows">
        <AddressRow label="Index" address={listed.address} />
        <AddressRow label="Update authority" address={update.address} sub={update.sub} />
        <AddressRow label="Approve authority" address={approve.address} sub={approve.sub} />
        {listed.versions.map((entry) => (
          <Row
            key={entry.version}
            label={`Version ${entry.version}`}
            value={entry.removed ? "removed" : "published"}
          />
        ))}
      </div>
      <PublishedDocument noun="interface" read={read} />
    </>
  );
}
