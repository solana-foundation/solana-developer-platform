//! The steps that make the registry hold the definitions: create each organization and index,
//! publish each version, set each interface's approvals, set each head, then move each authority. A
//! step is planned only when the registry does not hold its result, so `apply` can run again after a
//! failure.
//!
//! The steps run in an order that the registry accepts. An interface version comes before the
//! implementations of it. An implementation's approval comes before its versions, so that an
//! interface with `approveNewVersions` approves them at publish. Each organization and index is
//! created with the authority that runs `apply`, and the authorities that the files name move last,
//! because each earlier step needs that authority.
//!
//! The catalog holds every version of each id, and the steps publish them lowest first. `publish`
//! checks a new interface version against the live versions beside it in its major, so a step names
//! them from the registry and from the versions that earlier steps publish.

use std::collections::HashMap;

use sdp_intents_compiler::{Catalog, CompiledCircuit, CompiledImplementation, CompiledInterface, Id};
use sdp_intents_planner::Account;
use sdp_intents_registry_client::{self as registry, RegistryInstruction};

use sdp_intents_spec::wire::{DocumentKind, SemverV1};
use sdp_intents_spec::Address;

use crate::labels::LabelsList;
use crate::lint::publisher;
use crate::settings::{IndexSettings, OrganizationSettings};
use crate::tree::Kind;

/// One change to the registry, and the transactions that make it, in order.
pub struct Step {
    pub description: String,
    pub transactions: Vec<StepTransaction>,
}

pub struct StepTransaction {
    pub signer: StepSigner,
    pub instructions: Vec<RegistryInstruction>,
}

/// Which neighbour of a new version a publish names.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Lower,
    Higher,
}

/// Who signs a transaction of a step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepSigner {
    /// The key that runs `apply`. It writes buffers, and creates organizations unless only another
    /// key, the registry admin, may.
    Writer,
    /// The organization authority, which also pays. With `--squads` it is a vault.
    Authority,
}

/// The definitions, the accounts that the registry holds for them, and the keys that sign. Without
/// `--squads`, the writer and the authority are the same key.
pub struct Sync<'s> {
    pub catalog: &'s Catalog,
    pub organizations: &'s [OrganizationSettings],
    pub indexes: &'s [IndexSettings],
    /// The organizations' labels lists, which the registry must hold as the files state them.
    pub lists: &'s [LabelsList],
    pub accounts: &'s HashMap<Address, Account>,
    pub writer: Address,
    pub authority: Address,
}

/// A document's place in the registry.
struct Place {
    organization: Address,
    index: Address,
    version: Address,
}

/// What a document publishes, and where.
struct Document<'d> {
    id: &'d Id,
    version: &'d SemverV1,
    bytes: &'d [u8],
    at: Place,
    interface_index: Option<Address>,
    kind: DocumentKind,
}

mod approvals;
mod documents;
mod indexes;
mod labels;
mod organizations;
mod plan;
#[cfg(test)]
mod tests;

fn all<S: IntoIterator<Item = Step>>(results: impl Iterator<Item = Result<S, String>>) -> Result<Vec<Step>, String> {
    results.collect::<Result<Vec<_>, _>>().map(|steps| steps.into_iter().flatten().collect())
}

/// A step of one transaction, which the authority signs.
fn step(description: String, instructions: Vec<RegistryInstruction>) -> Step {
    Step { description, transactions: vec![StepTransaction { signer: StepSigner::Authority, instructions }] }
}

fn organization_names(
    circuits: &[&CompiledCircuit],
    interfaces: &[&CompiledInterface],
    implementations: &[&CompiledImplementation],
) -> Vec<String> {
    let mut names: Vec<String> = circuits
        .iter()
        .map(|circuit| circuit.id.organization.clone())
        .chain(interfaces.iter().map(|interface| interface.id.organization.clone()))
        .chain(implementations.iter().map(|implementation| implementation.id.organization.clone()))
        .collect();
    names.sort_unstable();
    names.dedup();

    names
}

fn document_kind(kind: Kind) -> DocumentKind {
    match kind {
        Kind::Interface => DocumentKind::Interface,
        Kind::Implementation => DocumentKind::Implementation,
        Kind::Circuit => DocumentKind::Circuit,
    }
}

fn place(kind: DocumentKind, id: &Id, version: &SemverV1) -> Result<Place, String> {
    let organization = publisher(&id.organization);
    let name_hash = id.name_hash();
    let error = |error: registry::RegistryError| error.to_string();

    Ok(Place {
        organization,
        index: registry::index_address(kind, &organization, &name_hash).map_err(error)?,
        version: registry::version_address(kind, &organization, &name_hash, version).map_err(error)?,
    })
}

fn index_of(kind: DocumentKind, id: &Id) -> Result<Address, String> {
    registry::index_address(kind, &publisher(&id.organization), &id.name_hash()).map_err(|error| error.to_string())
}

/// The index of the interface that the implementation implements.
fn implemented_index(implementation: &CompiledImplementation) -> Result<Address, String> {
    let implements = &implementation.implements;

    registry::index_address(DocumentKind::Interface, &implements.publisher, &implements.name_hash)
        .map_err(|error| error.to_string())
}

fn sorted_circuits(catalog: &Catalog) -> Vec<&CompiledCircuit> {
    let mut circuits: Vec<_> = catalog.circuits().collect();
    circuits.sort_by_key(|circuit| (circuit.id.to_string(), circuit.version.to_string()));

    circuits
}

fn sorted_interfaces(catalog: &Catalog) -> Vec<&CompiledInterface> {
    let mut interfaces: Vec<_> = catalog.interfaces().collect();
    interfaces.sort_by_key(|interface| interface.id.to_string());

    interfaces
}

fn sorted_implementations(catalog: &Catalog) -> Vec<&CompiledImplementation> {
    let mut implementations: Vec<_> = catalog.implementations().collect();
    implementations.sort_by_key(|implementation| implementation.id.to_string());

    implementations
}
