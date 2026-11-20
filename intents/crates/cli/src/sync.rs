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

use sha2::{Digest as _, Sha256};

use sdp_intents_client::json::base58;
use sdp_intents_compiler::{Catalog, CompiledCircuit, CompiledImplementation, CompiledInterface, Id};
use sdp_intents_planner::Account;
use sdp_intents_registry_client::{
    self as registry, Approval, Deprecation, IndexAuthorities, IndexChange, IndexView, LabelEntry, NewCircuit,
    NewImplementation, NewInterface, OrganizationView, Publication, RegistryInstruction, VERSION_DOCUMENT_OFFSET,
};
use sdp_intents_spec::labels::Labels;
use sdp_intents_spec::wire::{DocumentKind, SemverV1};
use sdp_intents_spec::Address;

use crate::labels::LabelsList;
use crate::lint::publisher;
use crate::settings::{IndexSettings, OrganizationSettings};
use crate::tree::Kind;

/// A buffer write holds at most 800 bytes of the document, so the transaction stays under its size
/// limit.
const BUFFER_PART: usize = 800;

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

impl Sync<'_> {
    /// Every account that the steps read: each organization, index, and version account.
    pub fn addresses(catalog: &Catalog) -> Result<Vec<Address>, String> {
        let interfaces = sorted_interfaces(catalog)
            .into_iter()
            .map(|interface| place(DocumentKind::Interface, &interface.id, &interface.version));
        let implementations = sorted_implementations(catalog)
            .into_iter()
            .map(|implementation| place(DocumentKind::Implementation, &implementation.id, &implementation.version));
        let circuits = sorted_circuits(catalog)
            .into_iter()
            .map(|circuit| place(DocumentKind::Circuit, &circuit.id, &circuit.version));
        let places = circuits.chain(interfaces).chain(implementations).collect::<Result<Vec<_>, _>>()?;

        let config = registry::config_address().map_err(|error| error.to_string())?;

        Ok(places.iter().flat_map(|at| [at.organization, at.index, at.version]).fold(
            vec![config],
            |mut unique, address| {
                if !unique.contains(&address) {
                    unique.push(address);
                }

                unique
            },
        ))
    }

    /// The account of each labels list.
    pub fn list_addresses(lists: &[LabelsList]) -> Result<Vec<Address>, String> {
        lists.iter().map(list_address).collect()
    }

    pub fn steps(&self) -> Result<Vec<Step>, String> {
        let circuits = sorted_circuits(self.catalog);
        let interfaces = sorted_interfaces(self.catalog);
        let implementations = sorted_implementations(self.catalog);
        let names = organization_names(&circuits, &interfaces, &implementations);

        let created = names.iter().filter_map(|name| self.create_organization(name)).collect::<Result<Vec<_>, _>>()?;
        let circuit_steps = all(circuits.iter().map(|circuit| self.circuit_steps(circuit)))?;
        let circuit_tails = all(circuits.iter().map(|circuit| self.index_tail(Kind::Circuit, &circuit.id)))?;
        let interface_steps = all(interfaces.iter().map(|interface| self.interface_steps(interface)))?;
        let policies = all(interfaces.iter().map(|interface| self.policy_step(&interface.id)))?;
        let indexes = all(implementations.iter().map(|implementation| self.implementation_index_step(implementation)))?;
        let approvals = all(interfaces.iter().map(|interface| self.approval_steps(&interface.id)))?;
        let versions =
            all(implementations.iter().map(|implementation| self.implementation_version_step(implementation)))?;
        let version_approvals = all(interfaces.iter().map(|interface| self.version_approval_steps(&interface.id)))?;
        let deprecations =
            all(interfaces.iter().map(|interface| self.deprecation_step(Kind::Interface, &interface.id)).chain(
                implementations
                    .iter()
                    .map(|implementation| self.deprecation_step(Kind::Implementation, &implementation.id)),
            ))?;
        let interface_tails = all(interfaces.iter().map(|interface| self.index_tail(Kind::Interface, &interface.id)))?;
        let implementation_tails = all(implementations
            .iter()
            .map(|implementation| self.index_tail(Kind::Implementation, &implementation.id)))?;
        let lists = all(self.lists.iter().map(|list| self.list_steps(list)))?;
        let moved =
            names.iter().filter_map(|name| self.move_organization_authority(name)).collect::<Result<Vec<_>, _>>()?;

        let groups = [
            created,
            circuit_steps,
            circuit_tails,
            interface_steps,
            policies,
            indexes,
            approvals,
            versions,
            version_approvals,
            deprecations,
            interface_tails,
            implementation_tails,
            lists,
            moved,
        ];

        let steps: Vec<Step> = groups.into_iter().flatten().collect();

        if !steps.is_empty() {
            names.iter().try_for_each(|name| self.check_signer(name))?;
        }

        Ok(steps)
    }

    /// Each step signs as the organization authority, so an organization that the registry holds
    /// must have that authority.
    fn check_signer(&self, name: &str) -> Result<(), String> {
        let Some(account) = self.accounts.get(&publisher(name)) else { return Ok(()) };
        let organization = OrganizationView::parse(&account.data).map_err(|error| format!("{name}: {error}"))?;

        match *organization.authority() == self.authority {
            true => Ok(()),
            false => Err(format!(
                "the authority of {name} is {}, not {}",
                base58(organization.authority()),
                base58(&self.authority)
            )),
        }
    }

    /// An organization that the registry does not hold is created with the authority. The writer
    /// creates it, unless the registry gates organizations to an admin. Then the admin must be the
    /// writer or the authority.
    fn create_organization(&self, name: &str) -> Option<Result<Step, String>> {
        let Some(account) = self.accounts.get(&publisher(name)) else {
            return Some(self.creation(name));
        };

        OrganizationView::parse(&account.data).err().map(|error| Err(format!("{name}: {error}")))
    }

    fn creation(&self, name: &str) -> Result<Step, String> {
        let signer = self.organization_creator(name)?;
        let creator = if signer == StepSigner::Writer { self.writer } else { self.authority };
        let instruction = registry::create_organization(&creator, &creator, name, &self.authority)
            .map_err(|error| error.to_string())?;

        Ok(Step {
            description: format!("create the organization {name}"),
            transactions: vec![StepTransaction { signer, instructions: vec![instruction] }],
        })
    }

    fn organization_creator(&self, name: &str) -> Result<StepSigner, String> {
        let config_address = registry::config_address().map_err(|error| error.to_string())?;
        let account = self
            .accounts
            .get(&config_address)
            .ok_or("the registry has no config. Its upgrade authority runs `sdp-intents init-registry` first.")?;
        let config =
            registry::ConfigView::parse(&account.data).map_err(|error| format!("the registry config: {error}"))?;

        match (config.organizations_gated(), *config.admin()) {
            (false, _) => Ok(StepSigner::Writer),
            (true, admin) if admin == self.writer => Ok(StepSigner::Writer),
            (true, admin) if admin == self.authority => Ok(StepSigner::Authority),
            (true, admin) => Err(format!(
                "only the registry admin {} creates organizations. Ask it to create {name} with the authority {}.",
                base58(&admin),
                base58(&self.authority)
            )),
        }
    }

    fn move_organization_authority(&self, name: &str) -> Option<Result<Step, String>> {
        let wanted = self.organizations.iter().find(|settings| settings.organization == name)?.authority?;
        let current = match self.accounts.get(&publisher(name)) {
            None => self.authority,
            Some(account) => match OrganizationView::parse(&account.data) {
                Ok(view) => *view.authority(),
                Err(error) => return Some(Err(format!("{name}: {error}"))),
            },
        };

        (current != wanted).then(|| {
            let instruction = registry::set_organization_authority(&publisher(name), &current, &wanted);

            Ok(step(format!("move the authority of {name} to {}", base58(&wanted)), vec![instruction]))
        })
    }

    fn interface_steps(&self, interface: &CompiledInterface) -> Result<Vec<Step>, String> {
        let at = place(DocumentKind::Interface, &interface.id, &interface.version)?;
        let index = (!self.exists(&at.index)).then(|| {
            let new = NewInterface {
                payer: &self.authority,
                authority: &self.authority,
                organization: &at.organization,
                index: &at.index,
            };
            let instruction = registry::create_interface(&new, &interface.id.name_hash(), IndexAuthorities::default());

            step(format!("create the interface index {}", interface.id), vec![instruction])
        });
        let document = Document {
            id: &interface.id,
            version: &interface.version,
            bytes: &interface.bytes,
            at,
            interface_index: None,
            kind: DocumentKind::Interface,
        };

        Ok(index.into_iter().chain(self.publish_step(&document)?).collect())
    }

    fn circuit_steps(&self, circuit: &CompiledCircuit) -> Result<Vec<Step>, String> {
        let at = place(DocumentKind::Circuit, &circuit.id, &circuit.version)?;
        let index = (!self.exists(&at.index)).then(|| {
            let new = NewCircuit {
                payer: &self.authority,
                authority: &self.authority,
                organization: &at.organization,
                index: &at.index,
            };
            let instruction = registry::create_circuit(&new, &circuit.id.name_hash(), &Address::default());

            step(format!("create the circuit index {}", circuit.id), vec![instruction])
        });
        let document = Document {
            id: &circuit.id,
            version: &circuit.version,
            bytes: &circuit.bytes,
            at,
            interface_index: None,
            kind: DocumentKind::Circuit,
        };

        Ok(index.into_iter().chain(self.publish_step(&document)?).collect())
    }

    fn implementation_index_step(&self, implementation: &CompiledImplementation) -> Result<Option<Step>, String> {
        let at = place(DocumentKind::Implementation, &implementation.id, &implementation.version)?;

        if self.exists(&at.index) {
            return Ok(None);
        }

        let interface_index = implemented_index(implementation)?;
        let new = NewImplementation {
            payer: &self.authority,
            authority: &self.authority,
            organization: &at.organization,
            interface_index: &interface_index,
            index: &at.index,
        };
        let instruction = registry::create_implementation(&new, &implementation.id.name_hash(), &Address::default());

        Ok(Some(step(format!("create the implementation index {}", implementation.id), vec![instruction])))
    }

    fn implementation_version_step(&self, implementation: &CompiledImplementation) -> Result<Option<Step>, String> {
        let document = Document {
            id: &implementation.id,
            version: &implementation.version,
            bytes: &implementation.bytes,
            at: place(DocumentKind::Implementation, &implementation.id, &implementation.version)?,
            interface_index: Some(implemented_index(implementation)?),
            kind: DocumentKind::Implementation,
        };

        self.publish_step(&document)
    }

    /// Writes the document to a buffer in parts, then publishes it. A version that the registry
    /// holds must hold the same document, because a version never changes.
    fn publish_step(&self, document: &Document<'_>) -> Result<Option<Step>, String> {
        let label = format!("{}@{}", document.id, *document.version);
        let at = &document.at;

        if let Some(account) = self.accounts.get(&at.version) {
            return match account.data.get(VERSION_DOCUMENT_OFFSET..) == Some(document.bytes) {
                true => Ok(None),
                false => Err(format!("the registry holds another document at {label}. Publish a new version.")),
            };
        }

        let bytes = document.bytes;
        let document_hash: [u8; 32] = Sha256::digest(bytes).into();
        let buffer_id = document_hash.first_chunk::<4>().map_or(0, |prefix| u32::from_le_bytes(*prefix));
        let buffer = registry::buffer_address(&self.writer, buffer_id).map_err(|error| error.to_string())?;
        let writes = bytes
            .chunks(BUFFER_PART)
            .zip((0..).step_by(BUFFER_PART))
            .map(|(part, offset)| {
                registry::write_buffer(&self.writer, &buffer, buffer_id, bytes.len(), offset, part)
                    .map(|instruction| StepTransaction { signer: StepSigner::Writer, instructions: vec![instruction] })
                    .map_err(|error| error.to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let publication = Publication {
            payer: self.authority,
            authority: self.authority,
            organization: at.organization,
            index: at.index,
            buffer,
            buffer_writer: self.writer,
            version: at.version,
            interface_index: document.interface_index,
            lower_version: self.neighbour(document, Side::Lower)?,
            higher_version: self.neighbour(document, Side::Higher)?,
        };

        let publish = StepTransaction {
            signer: StepSigner::Authority,
            instructions: vec![publication.instruction(&document_hash)],
        };
        let transactions = writes.into_iter().chain([publish]).collect();

        Ok(Some(Step { description: format!("publish {label}"), transactions }))
    }

    /// The version account of the live version beside an interface's new version in its major: the
    /// highest one below it, or the lowest one above it. A version below it is live when the
    /// registry holds it or an earlier step publishes it, because the steps publish in order. A
    /// version above it is live only when the registry holds it.
    fn neighbour(&self, document: &Document<'_>, side: Side) -> Result<Option<Address>, String> {
        if document.kind != DocumentKind::Interface {
            return Ok(None);
        }

        let version = *document.version;
        let held = self.index(&document.at.index)?.map(|index| {
            index.versions().filter(|entry| !entry.removed).map(|entry| entry.version).collect::<Vec<_>>()
        });
        let planned = self.catalog.interface_versions(document.id).map(|interface| interface.version);
        let candidates = held.into_iter().flatten().chain(planned.filter(|_| side == Side::Lower));
        let same_major = candidates.filter(|candidate| candidate.major == version.major);
        let neighbour = match side {
            Side::Lower => same_major.filter(|candidate| *candidate < version).max(),
            Side::Higher => same_major.filter(|candidate| *candidate > version).min(),
        };

        neighbour
            .map(|neighbour| place(DocumentKind::Interface, document.id, &neighbour).map(|at| at.version))
            .transpose()
    }

    fn policy_step(&self, interface: &Id) -> Result<Option<Step>, String> {
        let wanted =
            self.index_settings(Kind::Interface, interface).is_some_and(|settings| settings.approve_new_versions);
        let index = index_of(DocumentKind::Interface, interface)?;
        let current = self.index(&index)?.is_some_and(|view| view.approve_new_versions());

        if current == wanted {
            return Ok(None);
        }

        let instruction = self.change(interface, index).set_approval_policy(wanted);

        Ok(Some(step(format!("set approveNewVersions of {interface} to {wanted}"), vec![instruction])))
    }

    fn approval_steps(&self, interface: &Id) -> Result<Vec<Step>, String> {
        let Some(settings) = self.index_settings(Kind::Interface, interface) else { return Ok(Vec::new()) };
        let interface_index = index_of(DocumentKind::Interface, interface)?;

        settings
            .approvals
            .iter()
            .map(|implementation| {
                let approval = self.approval(interface, &interface_index, &implementation.id)?;
                let approved =
                    self.index(&interface_index)?.is_some_and(|view| view.approves(&approval.implementation_index));
                let description = format!("approve {} for {interface}", implementation.id);

                Ok((!approved).then(|| step(description, vec![approval.approve_implementation(&self.authority)])))
            })
            .filter_map(Result::transpose)
            .collect()
    }

    /// A version that is new and that the interface approves at publish needs no approval.
    fn version_approval_steps(&self, interface: &Id) -> Result<Vec<Step>, String> {
        let Some(settings) = self.index_settings(Kind::Interface, interface) else { return Ok(Vec::new()) };
        let interface_index = index_of(DocumentKind::Interface, interface)?;
        let mut steps = Vec::new();

        for implementation in &settings.approvals {
            let approval = self.approval(interface, &interface_index, &implementation.id)?;

            for version in &implementation.versions {
                let entry = self.index(&approval.implementation_index)?.and_then(|view| view.entry(version));
                let approved_at_publish = entry.is_none() && settings.approve_new_versions;

                if entry.is_some_and(|entry| entry.approved) || approved_at_publish {
                    continue;
                }

                let description = format!("approve {}@{}", implementation.id, *version);
                steps.push(step(description, vec![approval.approve_version(version)]));
            }
        }

        Ok(steps)
    }

    /// The head, then the authorities, that the index file states.
    fn index_tail(&self, kind: Kind, id: &Id) -> Result<Vec<Step>, String> {
        let Some(settings) = self.index_settings(kind, id) else { return Ok(Vec::new()) };
        let index = index_of(document_kind(kind), id)?;
        let view = self.index(&index)?;
        let change = self.change(id, index);

        let current_head = view.as_ref().and_then(IndexView::head);
        let head = settings
            .head
            .filter(|head| current_head != Some(*head))
            .map(|head| step(format!("set the head of {id} to {}", head), vec![change.set_head(&head)]));

        let update = view.as_ref().map_or(Address::default(), |view| *view.update_authority());
        let update_step = (update != settings.update_authority).then(|| {
            let description = format!("move the update authority of {id} to {}", base58(&settings.update_authority));

            step(description, vec![change.set_update_authority(&settings.update_authority)])
        });

        let approve = view.as_ref().map_or(Address::default(), |view| *view.approve_authority());
        let approve_step = (kind == Kind::Interface && approve != settings.approve_authority).then(|| {
            let description = format!("move the approve authority of {id} to {}", base58(&settings.approve_authority));

            step(description, vec![change.set_approve_authority(&settings.approve_authority)])
        });

        Ok(head.into_iter().chain(update_step).chain(approve_step).collect())
    }

    /// The deprecation that the index file states, when the index holds another. Every
    /// replacement exists by now, and no authority has moved yet.
    fn deprecation_step(&self, kind: Kind, id: &Id) -> Result<Option<Step>, String> {
        let Some(settings) = self.index_settings(kind, id) else { return Ok(None) };
        let index = index_of(document_kind(kind), id)?;
        let view = self.index(&index)?;
        let change = self.change(id, index);

        let deprecation = settings
            .deprecated
            .as_ref()
            .map(|deprecated| {
                let replaced_by = deprecated
                    .replaced_by
                    .as_ref()
                    .map(|replacement| index_of(document_kind(kind), replacement))
                    .transpose()?;

                Ok::<_, String>(Deprecation { replaced_by, end_of_life: deprecated.end_of_life })
            })
            .transpose()?;

        Ok((view.as_ref().and_then(IndexView::deprecation) != deprecation).then(|| {
            let description = match deprecation {
                Some(_) => format!("deprecate {id}"),
                None => format!("clear the deprecation of {id}"),
            };

            step(description, vec![change.set_deprecation(deprecation.as_ref())])
        }))
    }

    fn approval(&self, interface: &Id, interface_index: &Address, implementation: &Id) -> Result<Approval, String> {
        Ok(Approval {
            authority: self.authority,
            organization: publisher(&interface.organization),
            interface_index: *interface_index,
            implementation_index: index_of(DocumentKind::Implementation, implementation)?,
        })
    }

    fn change(&self, id: &Id, index: Address) -> IndexChange {
        IndexChange { authority: self.authority, organization: publisher(&id.organization), index }
    }

    fn index_settings(&self, kind: Kind, id: &Id) -> Option<&IndexSettings> {
        self.indexes.iter().find(|settings| settings.kind == kind && settings.id == *id)
    }

    /// The index at `address`, or `None` when the registry holds no index there.
    fn index(&self, address: &Address) -> Result<Option<IndexView<'_>>, String> {
        self.accounts
            .get(address)
            .map(|account| IndexView::parse(&account.data).map_err(|error| error.to_string()))
            .transpose()
    }

    fn exists(&self, address: &Address) -> bool {
        self.accounts.contains_key(address)
    }
}

/// How many entries one transaction adds or removes, so that it fits 1,232 bytes with a label of
/// 30 bytes and a kind of 31.
const LIST_BATCH: usize = 8;

impl Sync<'_> {
    fn list_steps(&self, list: &LabelsList) -> Result<Vec<Step>, String> {
        let owner = publisher(&list.organization);
        let held = match self.accounts.get(&list_address(list)?) {
            Some(account) => held_entries(&account.data)?,
            None => Vec::new(),
        };
        let ListChanges { removed, added } = list_changes(&held, &list.entries);
        let id = format!("{}/{}", list.organization, list.name);

        let removals = removed.chunks(LIST_BATCH).map(|chunk| {
            let instruction = registry::remove_labels(&self.authority, &self.authority, &owner, &list.name, chunk)
                .map_err(|error| error.to_string())?;

            Ok(step(format!("remove {} labels from {id}", chunk.len()), vec![instruction]))
        });
        let additions = added.chunks(LIST_BATCH).map(|chunk| {
            let instruction = registry::add_labels(&self.authority, &self.authority, &owner, &list.name, chunk)
                .map_err(|error| error.to_string())?;

            Ok(step(format!("label {} addresses in {id}", chunk.len()), vec![instruction]))
        });

        removals.chain(additions).collect()
    }
}

/// The removals, which run first, and the adds that make a held list the wanted one.
struct ListChanges {
    removed: Vec<Address>,
    added: Vec<LabelEntry>,
}

/// The registry refuses an add of a label that another address holds at that moment, so every held
/// entry that differs from the file goes first. Each held entry left is then one that the file
/// states, the file holds each label once, and no add in any order meets a label that another
/// address holds.
fn list_changes(held: &[LabelEntry], wanted: &[LabelEntry]) -> ListChanges {
    ListChanges {
        removed: held.iter().filter(|entry| !wanted.contains(entry)).map(|entry| entry.address).collect(),
        added: wanted.iter().filter(|entry| !held.contains(entry)).cloned().collect(),
    }
}

fn list_address(list: &LabelsList) -> Result<Address, String> {
    registry::labels_address(&publisher(&list.organization), &list.name).map_err(|error| error.to_string())
}

/// The entries that a list account holds, with their kinds as text.
fn held_entries(data: &[u8]) -> Result<Vec<LabelEntry>, String> {
    let labels = Labels::parse(data).map_err(|error| format!("a labels list does not parse: {error}"))?;

    labels
        .entries
        .iter()
        .map(|entry| {
            let label = entry.label().map_err(|error| error.to_string())?.to_owned();
            let kind = labels.kind(entry).map_err(|error| error.to_string())?.to_owned();

            Ok(LabelEntry { address: entry.address, label, kind })
        })
        .collect()
}

/// The steps of each item, in order, or the first failure.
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

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::lint::compile_tree;
    use crate::settings::{read_settings, TreeSettings};
    use crate::tree::Tree;

    const SIGNER: Address = Address([1; 32]);
    const VAULT: Address = Address([2; 32]);

    fn definitions() -> Tree {
        Tree::read(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../definitions")).unwrap()
    }

    /// The registry config, gated to `admin` or open.
    fn config(admin: Address, gated: bool) -> HashMap<Address, Account> {
        let data = [registry::CONFIG_DISCRIMINATOR.as_slice(), &admin.0, &[u8::from(gated)]].concat();
        let account = Account { owner: registry::REGISTRY_PROGRAM, lamports: 1, data };

        HashMap::from([(registry::config_address().unwrap(), account)])
    }

    fn descriptions(tree: &Tree, settings: &TreeSettings) -> Vec<String> {
        let compiled = compile_tree(tree);
        let accounts = config(SIGNER, true);
        let sync = Sync {
            catalog: &compiled.catalog,
            organizations: &settings.organizations,
            indexes: &settings.indexes,
            lists: &[],
            accounts: &accounts,
            writer: SIGNER,
            authority: SIGNER,
        };

        sync.steps().unwrap().into_iter().map(|step| step.description).collect()
    }

    fn creator(accounts: &HashMap<Address, Account>, authority: Address) -> Result<StepSigner, String> {
        let tree = definitions();
        let compiled = compile_tree(&tree);
        let settings = read_settings(&tree).unwrap();
        let sync = Sync {
            catalog: &compiled.catalog,
            organizations: &settings.organizations,
            indexes: &settings.indexes,
            lists: &[],
            accounts,
            writer: SIGNER,
            authority,
        };

        sync.organization_creator("solana.org")
    }

    #[test]
    fn the_admin_creates_each_organization_while_the_registry_gates_them() {
        assert_eq!(creator(&config(SIGNER, true), VAULT), Ok(StepSigner::Writer));
        assert_eq!(creator(&config(VAULT, true), VAULT), Ok(StepSigner::Authority));
        assert!(creator(&config(Address([3; 32]), true), VAULT).unwrap_err().contains("only the registry admin"));
        assert_eq!(creator(&config(Address([3; 32]), false), VAULT), Ok(StepSigner::Writer));
        assert!(creator(&HashMap::new(), VAULT).unwrap_err().contains("no config"));
    }

    /// An empty registry needs the organizations first, then each interface, then each
    /// implementation's index and approval before its version, and the version approvals last.
    #[test]
    fn plans_an_empty_registry_in_the_order_that_it_accepts() {
        let tree = definitions();
        let steps = descriptions(&tree, &read_settings(&tree).unwrap());
        let position = |text: &str| steps.iter().position(|step| step == text).unwrap();
        let (organizations, rest) = steps.split_at(tree.organizations().len());

        assert!(organizations.iter().all(|step| step.starts_with("create the organization ")));
        assert!(organizations.contains(&"create the organization solana.org".to_owned()));
        assert!(!rest.iter().any(|step| step.starts_with("create the organization ")));
        assert!(
            position("publish solana.org/token.transfer@1.0.0")
                < position("create the implementation index solana.org/system.token.transfer")
        );
        assert!(
            position("approve solana.org/system.token.transfer for solana.org/token.transfer")
                < position("publish solana.org/system.token.transfer@1.0.0")
        );
        assert!(steps.last().is_some_and(|step| step.starts_with("set the head of ")));
        assert_eq!(steps.iter().collect::<std::collections::HashSet<_>>().len(), steps.len());
    }

    /// The registry's rule, applied as a sync's steps apply it: each removal, then each add, which
    /// fails on a label that another address holds.
    fn apply_list(held: &[LabelEntry], changes: &ListChanges) -> Result<Vec<LabelEntry>, String> {
        let mut list: Vec<LabelEntry> =
            held.iter().filter(|entry| !changes.removed.contains(&entry.address)).cloned().collect();

        for entry in &changes.added {
            let holders = list.iter().map(|held| (held.address, held.label.as_str()));

            if sdp_intents_spec::labels::label_taken(holders, &entry.address, &entry.label) {
                return Err(format!("`{}` is taken", entry.label));
            }

            list.retain(|held| held.address != entry.address);
            list.push(entry.clone());
        }

        Ok(list)
    }

    fn entry(byte: u8, label: &str) -> LabelEntry {
        LabelEntry { address: Address([byte; 32]), label: label.to_owned(), kind: "mint".to_owned() }
    }

    /// Before the removals took every changed entry, a swap of two labels between addresses that
    /// stay in the list failed at its first add.
    #[test]
    fn a_sync_swaps_two_labels() {
        let held = [entry(1, "USDC"), entry(2, "USDC.e")];
        let wanted = [entry(1, "USDC.e"), entry(2, "USDC")];

        let mut synced = apply_list(&held, &list_changes(&held, &wanted)).unwrap();
        synced.sort_by_key(|entry| entry.address.0);
        assert_eq!(synced, wanted);
    }

    proptest::proptest! {
        #[test]
        fn a_sync_reaches_any_list_from_any_list(
            held in proptest::collection::btree_map(0u8..8, 0u8..8, 0..8),
            wanted in proptest::collection::btree_map(0u8..8, 0u8..8, 0..8),
        ) {
            let unique = |list: &std::collections::BTreeMap<u8, u8>| {
                let mut seen = std::collections::BTreeSet::new();
                list.iter().filter(|(_, label)| seen.insert(**label)).map(|(address, label)| entry(*address, &label.to_string())).collect::<Vec<_>>()
            };
            let (held, wanted) = (unique(&held), unique(&wanted));

            let mut synced = apply_list(&held, &list_changes(&held, &wanted)).unwrap();
            synced.sort_by_key(|entry| entry.address.0);
            proptest::prop_assert_eq!(synced, wanted);
        }
    }

    /// Every step before the moves needs the signer to be the authority.
    #[test]
    fn moves_each_authority_last() {
        let tree = definitions();
        let mut settings = read_settings(&tree).unwrap();
        settings.organizations.push(OrganizationSettings { organization: "solana.org".into(), authority: Some(VAULT) });
        settings.indexes.iter_mut().for_each(|index| index.head = None);

        let token_transfer = settings.indexes.iter_mut().find(|index| index.id.name == "token.transfer").unwrap();
        token_transfer.approve_authority = VAULT;
        let steps = descriptions(&tree, &settings);
        let vault = base58(&VAULT);

        let [.., approve_move, organization_move] = steps.as_slice() else { panic!("the plan has no moves") };

        assert_eq!(*approve_move, format!("move the approve authority of solana.org/token.transfer to {vault}"));
        assert_eq!(*organization_move, format!("move the authority of solana.org to {vault}"));
    }
}
