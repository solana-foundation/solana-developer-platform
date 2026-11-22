//! The registry as JSON resources: organizations, interfaces, implementations, and each published
//! version with its document in the definition format that `intents/definitions` uses.
//!
//! A list reads the organizations and indexes of the registry listing (`listing.rs`) through the
//! cache, then the document that names each index. The follower keeps the first two current and the
//! documents are pinned, so a list after the start-up read makes no RPC call. A single index or
//! version reads only the addresses that its organization, name, and version derive.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use sdp_intents_chain::{CachedRpc, Freshness, ProgramAccount};
use sdp_intents_client::json::{base58, base64};
use sdp_intents_compiler::{decompile_circuit, decompile_implementation, decompile_interface, Id, Organizations};
use sdp_intents_registry_client::{
    version_address, Deprecation, IndexView, OrganizationView, VersionEntry, INDEX_DISCRIMINATOR,
    ORGANIZATION_DISCRIMINATOR, REGISTRY_PROGRAM,
};

use crate::listing::RegistryListing;
use sdp_intents_spec::wire::{DocumentKind, SemverV1};
use sdp_intents_spec::{Address, Circuit, Implementation, Interface};

use crate::error::ServiceError;
use crate::registry::{released, IndexKey, Registry, VersionChoice};

/// Every organization and index that the registry holds, with the name of each index.
struct Snapshot {
    organizations: Vec<ProgramAccount>,
    indexes: Vec<NamedIndex>,
}

struct NamedIndex {
    address: Address,
    data: Vec<u8>,
    id: Option<Id>,
}

/// `GET /v1/registry`: every organization, interface, and implementation, without documents.
pub async fn registry(chain: &CachedRpc, listing: &RegistryListing) -> Result<Value, ServiceError> {
    let snapshot = Snapshot::read(chain, listing).await?;

    Ok(json!({
        "organizations": snapshot.organizations(),
        "interfaces": snapshot.summaries(DocumentKind::Interface, None),
        "implementations": snapshot.summaries(DocumentKind::Implementation, None),
        "circuits": snapshot.summaries(DocumentKind::Circuit, None),
    }))
}

pub async fn organizations(chain: &CachedRpc, listing: &RegistryListing) -> Result<Value, ServiceError> {
    let organizations = listed(chain, &listing.get()?.organizations, &ORGANIZATION_DISCRIMINATOR).await?;

    Ok(json!({ "organizations": organizations.iter().filter_map(organization_json).collect::<Vec<_>>() }))
}

pub async fn kind_list(
    chain: &CachedRpc,
    listing: &RegistryListing,
    kind: DocumentKind,
) -> Result<Value, ServiceError> {
    let snapshot = Snapshot::read(chain, listing).await?;

    Ok(json!({ list_key(kind): snapshot.summaries(kind, None) }))
}

/// The implementations of one interface, approved or not, each with whether the interface approves it.
pub async fn implementations_of(
    chain: &CachedRpc,
    listing: &RegistryListing,
    interface: &Id,
) -> Result<Value, ServiceError> {
    let index = Registry { chain }.indexes(vec![IndexKey::interface(interface)]).await?;
    let address =
        index.first().map(|index| index.address).ok_or_else(|| unknown(DocumentKind::Interface, interface))?;
    let snapshot = Snapshot::read(chain, listing).await?;

    Ok(json!({ "implementations": snapshot.summaries(DocumentKind::Implementation, Some(&address)) }))
}

/// One interface or implementation index, by its id.
pub async fn index(chain: &CachedRpc, key: IndexKey) -> Result<Value, ServiceError> {
    let id = key.id.clone();
    let kind = key.kind;
    let index = Registry { chain }.indexes(vec![key]).await?.pop().ok_or_else(|| unknown(kind, &id))?;
    let view = index.view()?;
    let replacement: Vec<Address> =
        view.deprecation().and_then(|deprecation| deprecation.replaced_by).into_iter().collect();
    let deprecation = deprecation_json(view.deprecation(), &index_ids(chain, &replacement).await?);

    let mut summary = match kind {
        DocumentKind::Interface => interface_summary(&id, &index.address, &view),
        DocumentKind::Circuit => circuit_summary(&id, &index.address, &view),
        DocumentKind::Implementation | DocumentKind::Intent => {
            let interface = interface_of(chain, &view, &index.address).await?;

            implementation_summary(&id, &index.address, &view, interface.as_ref())
        }
    };
    if let Some(summary) = summary.as_object_mut() {
        summary.insert("deprecation".to_owned(), deprecation);
    }

    Ok(summary)
}

/// The interface that an implementation index names: its id, and whether it approves the index.
struct NamedInterface {
    id: Id,
    approves: bool,
}

/// `implementation_address` is the implementation index, which the interface's approved list names.
async fn interface_of(
    chain: &CachedRpc,
    implementation: &IndexView<'_>,
    implementation_address: &Address,
) -> Result<Option<NamedInterface>, ServiceError> {
    let interface_address = *implementation.interface();
    let Some(Some(account)) = chain.accounts(&[interface_address], Freshness::Live).await?.into_iter().next() else {
        return Ok(None);
    };

    let Ok(view) = IndexView::parse(&account.data) else { return Ok(None) };
    let Some(entry) = shown(&view) else { return Ok(None) };

    let choice = VersionChoice::of(&view, &entry)?;
    let reads = [choice.address()?, *view.organization()];
    let mut accounts = chain.accounts(&reads, Freshness::Published).await?.into_iter();
    let document = choice.document(accounts.next().flatten())?;
    let organization = accounts.next().flatten().and_then(|account| organization_name(&account.data));

    let name = Interface::parse(&document).ok().and_then(|interface| interface.name().ok().map(text));
    let id = organization.zip(name).map(|(organization, name)| Id { organization, name });

    Ok(id.map(|id| NamedInterface { id, approves: view.approves(implementation_address) }))
}

/// One published version, with its document as JSON and as the registry's bytes.
pub async fn version(chain: &CachedRpc, key: IndexKey, version: SemverV1) -> Result<Value, ServiceError> {
    let id = key.id.clone();
    let kind = key.kind;
    let index = Registry { chain }.indexes(vec![key]).await?.pop().ok_or_else(|| unknown(kind, &id))?;
    let view = index.view()?;
    let entry = view.entry(&version).ok_or_else(|| no_version(&id, version))?;

    if entry.removed {
        return Err(ServiceError::refused("removed", format!("{id}@{} was removed", version)));
    }

    let replacement: Vec<Address> =
        view.deprecation().and_then(|deprecation| deprecation.replaced_by).into_iter().collect();
    let deprecation = deprecation_json(view.deprecation(), &index_ids(chain, &replacement).await?);
    let choice = VersionChoice::of(&view, &entry)?;
    let address = choice.address()?;
    let bytes = Registry { chain }.documents(&[choice]).await?.pop().ok_or_else(|| no_version(&id, version))?;
    let document = match kind {
        DocumentKind::Interface => interface_document(&bytes, &id, &view)?,
        DocumentKind::Circuit => circuit_document(&bytes, &id, &view)?,
        DocumentKind::Implementation | DocumentKind::Intent => {
            implementation_document(chain, &bytes, &id, &view).await?
        }
    };

    Ok(json!({
        "id": id.to_string(),
        "version": version.to_string(),
        "address": base58(&address),
        "publishSlot": entry.publish_slot.to_string(),
        "approved": entry.approved,
        "removed": entry.removed,
        "tier": entry.tier,
        "deprecation": deprecation,
        "document": document,
        "bytes": base64(&bytes),
    }))
}

fn circuit_document(bytes: &[u8], id: &Id, view: &IndexView<'_>) -> Result<Value, ServiceError> {
    let organizations = Organizations::from([(*view.organization(), id.organization.clone())]);

    decompile_circuit(bytes, &organizations).map_err(ServiceError::bad_document)
}

fn interface_document(bytes: &[u8], id: &Id, view: &IndexView<'_>) -> Result<Value, ServiceError> {
    let organizations = Organizations::from([(*view.organization(), id.organization.clone())]);

    decompile_interface(bytes, &organizations).map_err(ServiceError::bad_document)
}

/// An implementation names its interface's inputs by position, so the interface version that it
/// implements is read with it, and the organization of that interface for its id.
async fn implementation_document(
    chain: &CachedRpc,
    bytes: &[u8],
    id: &Id,
    view: &IndexView<'_>,
) -> Result<Value, ServiceError> {
    let implementation = Implementation::parse(bytes).map_err(ServiceError::bad_document)?;
    let implements = implementation.implements();
    let interface_address =
        version_address(DocumentKind::Interface, &implements.publisher, &implements.name_hash, &implements.version)
            .map_err(|error| ServiceError::invalid_request(error.to_string()))?;

    let circuit_publisher = implementation.shielded().ok().flatten().map(|doc| doc.circuit.id.publisher);
    let reads: Vec<Address> = [interface_address, implements.publisher].into_iter().chain(circuit_publisher).collect();
    let mut accounts = chain.accounts(&reads, Freshness::Published).await?.into_iter();
    let interface_choice = VersionChoice {
        kind: DocumentKind::Interface,
        organization: implements.publisher,
        name_hash: implements.name_hash,
        version: implements.version,
    };
    let interface = interface_choice.document(accounts.next().flatten())?;
    let publisher = accounts.next().flatten().and_then(|account| organization_name(&account.data));
    let circuit_organization = accounts.next().flatten().and_then(|account| organization_name(&account.data));

    let organizations: Organizations = [(*view.organization(), id.organization.clone())]
        .into_iter()
        .chain(publisher.map(|name| (implements.publisher, name)))
        .chain(circuit_publisher.zip(circuit_organization))
        .collect();

    decompile_implementation(bytes, &interface, &organizations).map_err(ServiceError::bad_document)
}

impl Snapshot {
    /// The organizations and indexes, then one read of the document that names each index.
    async fn read(chain: &CachedRpc, listing: &RegistryListing) -> Result<Self, ServiceError> {
        let listed_now = listing.get()?;
        let organizations = listed(chain, &listed_now.organizations, &ORGANIZATION_DISCRIMINATOR).await?;
        let indexes = listed(chain, &listed_now.indexes, &INDEX_DISCRIMINATOR).await?;
        let names: HashMap<Address, String> = organizations
            .iter()
            .filter_map(|listed| Some((listed.address, organization_name(&listed.account.data)?)))
            .collect();

        let choices: Vec<Option<VersionChoice>> = indexes
            .iter()
            .map(|index| {
                let view = IndexView::parse(&index.account.data).ok()?;

                VersionChoice::of(&view, &shown(&view)?).ok()
            })
            .collect();
        let documents = documents(chain, &choices).await?;

        let named = indexes
            .into_iter()
            .zip(documents)
            .map(|(index, document)| {
                let organization =
                    IndexView::parse(&index.account.data).ok().and_then(|view| names.get(view.organization()).cloned());
                let name = document.as_deref().and_then(document_name);
                let id = organization.zip(name).map(|(organization, name)| Id { organization, name });

                NamedIndex { address: index.address, data: index.account.data, id }
            })
            .collect();

        Ok(Self { organizations, indexes: named })
    }

    fn organizations(&self) -> Vec<Value> {
        self.organizations.iter().filter_map(organization_json).collect()
    }

    /// Each index of `kind` that has a name. With `interface`, only the implementations of it.
    fn summaries(&self, kind: DocumentKind, interface: Option<&Address>) -> Vec<Value> {
        let ids = self.ids();

        self.indexes
            .iter()
            .filter_map(|index| Some((index, IndexView::parse(&index.data).ok()?, index.id.as_ref()?)))
            .filter(|(_, view, _)| view.kind() == Ok(kind))
            .filter(|(_, view, _)| interface.is_none_or(|address| view.interface() == address))
            .map(|(index, view, id)| {
                let mut summary = match kind {
                    DocumentKind::Interface => interface_summary(id, &index.address, &view),
                    DocumentKind::Circuit => circuit_summary(id, &index.address, &view),
                    DocumentKind::Implementation | DocumentKind::Intent => implementation_summary(
                        id,
                        &index.address,
                        &view,
                        self.interface(&view, &index.address).as_ref(),
                    ),
                };
                if let Some(summary) = summary.as_object_mut() {
                    summary.insert("deprecation".to_owned(), deprecation_json(view.deprecation(), &ids));
                }

                summary
            })
            .collect()
    }

    /// The id of each index that has a name, by its address.
    fn ids(&self) -> HashMap<Address, Id> {
        self.indexes.iter().filter_map(|index| Some((index.address, index.id.clone()?))).collect()
    }

    fn interface(&self, implementation: &IndexView<'_>, implementation_address: &Address) -> Option<NamedInterface> {
        let interface = self.indexes.iter().find(|index| index.address == *implementation.interface())?;
        let view = IndexView::parse(&interface.data).ok()?;

        Some(NamedInterface { id: interface.id.clone()?, approves: view.approves(implementation_address) })
    }
}

/// The accounts at `addresses` that the registry owns and whose data starts with `discriminator`.
async fn listed(
    chain: &CachedRpc,
    addresses: &[Address],
    discriminator: &[u8],
) -> Result<Vec<ProgramAccount>, ServiceError> {
    let accounts = chain.accounts(addresses, Freshness::Live).await?;

    Ok(addresses
        .iter()
        .zip(accounts)
        .filter_map(|(address, account)| Some(ProgramAccount { address: *address, account: account? }))
        .filter(|listed| listed.account.owner == REGISTRY_PROGRAM && listed.account.data.starts_with(discriminator))
        .collect())
}

/// The id of each index at `addresses`: one read of the indexes, then one of their organizations
/// and shown documents. It reads nothing when `addresses` is empty, so a request that names no
/// deprecated document pays nothing.
pub async fn index_ids(chain: &CachedRpc, addresses: &[Address]) -> Result<HashMap<Address, Id>, ServiceError> {
    if addresses.is_empty() {
        return Ok(HashMap::new());
    }

    let indexes = listed(chain, addresses, &INDEX_DISCRIMINATOR).await?;
    let choices: Vec<(Address, Address, VersionChoice)> = indexes
        .iter()
        .filter_map(|index| {
            let view = IndexView::parse(&index.account.data).ok()?;

            Some((index.address, *view.organization(), VersionChoice::of(&view, &shown(&view)?).ok()?))
        })
        .collect();
    let reads = choices
        .iter()
        .map(|(_, organization, choice)| Ok([*organization, choice.address()?]))
        .collect::<Result<Vec<_>, ServiceError>>()?
        .concat();
    let accounts = chain.accounts(&reads, Freshness::Published).await?;

    Ok(choices
        .iter()
        .zip(accounts.as_chunks::<2>().0)
        .filter_map(|((address, _, choice), [organization, version])| {
            let organization = organization_name(&organization.as_ref()?.data)?;
            let name = document_name(&choice.document(version.clone()).ok()?)?;

            Some((*address, Id { organization, name }))
        })
        .collect())
}

/// `null`, or the replacement's id and the end of life as a UTC time.
pub fn deprecation_json(deprecation: Option<Deprecation>, ids: &HashMap<Address, Id>) -> Value {
    let Some(deprecation) = deprecation else {
        return Value::Null;
    };
    let replaced_by = deprecation.replaced_by.map(|address| match ids.get(&address) {
        Some(id) => id.to_string(),
        None => base58(&address),
    });

    json!({
        "replacedBy": replaced_by,
        "endOfLife": deprecation.end_of_life.map(sdp_intents_planner::utc_time),
    })
}

/// What a caller of a deprecated document reads: its id, its replacement, and its end of life.
pub fn deprecation_warning(id: &str, deprecation: &Value) -> String {
    let replacement = deprecation["replacedBy"].as_str().map(|replacement| format!(". Use {replacement} instead"));
    let end_of_life = deprecation["endOfLife"].as_str().map(|time| format!(". Its publisher supports it until {time}"));

    format!("{id} is deprecated{}{}", replacement.unwrap_or_default(), end_of_life.unwrap_or_default())
}

/// The document of each choice, in one call. A choice that is `None` reads nothing.
async fn documents(chain: &CachedRpc, choices: &[Option<VersionChoice>]) -> Result<Vec<Option<Vec<u8>>>, ServiceError> {
    let present: Vec<VersionChoice> = choices.iter().flatten().cloned().collect();
    let mut read = Registry { chain }.documents(&present).await?.into_iter();

    Ok(choices.iter().map(|choice| choice.as_ref().and_then(|_| read.next())).collect())
}

fn interface_summary(id: &Id, address: &Address, view: &IndexView<'_>) -> Value {
    let mut summary = index_fields(id, address, view);
    summary.insert("approveAuthority".to_owned(), json!(base58(view.approve_authority())));
    summary.insert("approveNewVersions".to_owned(), json!(view.approve_new_versions()));

    Value::Object(summary)
}

fn circuit_summary(id: &Id, address: &Address, view: &IndexView<'_>) -> Value {
    Value::Object(index_fields(id, address, view))
}

fn index_fields(id: &Id, address: &Address, view: &IndexView<'_>) -> Map<String, Value> {
    let fields = [
        ("id", json!(id.to_string())),
        ("organization", json!(id.organization)),
        ("name", json!(id.name)),
        ("address", json!(base58(address))),
        ("head", json!(view.head().map(|version| version.to_string()))),
        ("versions", json!(view.versions().map(version_json).collect::<Vec<_>>())),
        ("updateAuthority", json!(base58(view.update_authority()))),
    ];

    fields.into_iter().map(|(key, value)| (key.to_owned(), value)).collect()
}

fn implementation_summary(
    id: &Id,
    address: &Address,
    view: &IndexView<'_>,
    interface: Option<&NamedInterface>,
) -> Value {
    json!({
        "id": id.to_string(),
        "organization": id.organization,
        "name": id.name,
        "address": base58(address),
        "interface": interface.map(|interface| interface.id.to_string()),
        "approved": interface.is_some_and(|interface| interface.approves),
        "head": view.head().map(|version| version.to_string()),
        "versions": view.versions().map(version_json).collect::<Vec<_>>(),
        "updateAuthority": base58(view.update_authority()),
    })
}

/// The head, or the newest version that is not removed when the index has no head.
fn shown(view: &IndexView<'_>) -> Option<VersionEntry> {
    released(view).or_else(|| view.versions().filter(|entry| !entry.removed).last())
}

fn document_name(document: &[u8]) -> Option<String> {
    let name = match (Interface::parse(document), Implementation::parse(document)) {
        (Ok(interface), _) => interface.name().ok(),
        (_, Ok(implementation)) => implementation.name().ok(),
        _ => Circuit::parse(document).ok()?.name().ok(),
    };

    name.map(text)
}

fn organization_json(listed: &ProgramAccount) -> Option<Value> {
    let view = OrganizationView::parse(&listed.account.data).ok()?;

    Some(
        json!({ "name": view.name().ok()?, "address": base58(&listed.address), "authority": base58(view.authority()) }),
    )
}

pub(crate) fn organization_name(data: &[u8]) -> Option<String> {
    OrganizationView::parse(data).ok()?.name().ok().map(str::to_owned)
}

fn version_json(entry: VersionEntry) -> Value {
    json!({
        "version": entry.version.to_string(),
        "publishSlot": entry.publish_slot.to_string(),
        "approved": entry.approved,
        "removed": entry.removed,
        "tier": entry.tier,
    })
}

fn list_key(kind: DocumentKind) -> &'static str {
    match kind {
        DocumentKind::Interface => "interfaces",
        DocumentKind::Circuit => "circuits",
        DocumentKind::Implementation | DocumentKind::Intent => "implementations",
    }
}

fn unknown(kind: DocumentKind, id: &Id) -> ServiceError {
    let (code, noun) = match kind {
        DocumentKind::Interface => ("unknownInterface", "interface"),
        DocumentKind::Circuit => ("unknownCircuit", "circuit"),
        DocumentKind::Implementation | DocumentKind::Intent => ("unknownImplementation", "implementation"),
    };

    ServiceError::not_found(code, format!("the registry holds no {noun} `{id}`"))
}

fn no_version(id: &Id, version: SemverV1) -> ServiceError {
    ServiceError::not_found("noVersion", format!("the registry holds no version {} of {id}", version))
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_replacement_and_the_end_of_life_of_a_deprecated_document() {
        let replacement = Address([3; 32]);
        let ids = HashMap::from([(replacement, Id { organization: "solana.org".into(), name: "new-transfer".into() })]);
        let deprecation = Deprecation { replaced_by: Some(replacement), end_of_life: Some(1_814_313_600) };
        let json = deprecation_json(Some(deprecation), &ids);

        assert_eq!(json, json!({ "replacedBy": "solana.org/new-transfer", "endOfLife": "2027-06-30T00:00:00Z" }));
        assert_eq!(
            deprecation_warning("solana.org/old-transfer@1.0.0", &json),
            "solana.org/old-transfer@1.0.0 is deprecated. Use solana.org/new-transfer instead. Its publisher supports it until 2027-06-30T00:00:00Z"
        );
        assert_eq!(deprecation_json(None, &ids), Value::Null);
    }
}
