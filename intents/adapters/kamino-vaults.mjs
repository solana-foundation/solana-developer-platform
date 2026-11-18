// The Kamino vault list: an endpoint for a remote read (DESIGN.md, 4.20) that answers `vault.list`
// from Kamino's public API. The list is advisory. A caller reads each vault it picks with a point
// read, and a deposit bounds its amount with its own postconditions.

const KAMINO = process.env.KAMINO_API ?? "https://api.kamino.finance";
/// Kamino's list changes when a vault opens, so an answer can be a minute old.
const LIST_LIFETIME_MS = 60_000;

let cached = { at: 0, vaults: [] };

async function vaults() {
  if (Date.now() - cached.at < LIST_LIFETIME_MS) return cached.vaults;

  const response = await fetch(`${KAMINO}/kvaults/vaults`);
  const text = await response.text();

  if (!response.ok) throw Object.assign(new Error(`Kamino answered ${response.status}: ${text}`), { status: 502 });

  cached = { at: Date.now(), vaults: JSON.parse(text) };

  return cached.vaults;
}

/// The vaults of the asset, largest first by Kamino's last assets under management.
export async function kaminoVaults(call) {
  const asset = call.inputs?.asset;

  if (typeof asset !== "string") throw Object.assign(new Error("the call has no `asset` input"), { status: 422 });

  const listed = (await vaults())
    .filter((vault) => vault.state?.tokenMint === asset)
    .sort((left, right) => Number(right.state.prevAum ?? 0) - Number(left.state.prevAum ?? 0))
    .map((vault) => vault.address);

  return { kind: "outputs", outputs: { vaults: listed } };
}
