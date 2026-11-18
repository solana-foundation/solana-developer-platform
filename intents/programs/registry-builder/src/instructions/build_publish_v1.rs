//! `solana.org/registry-publish`: the update authority publishes the document in a buffer as a new
//! version. A writer fills the buffer first, over several transactions, and the registry checks no
//! authority there, so only the publish is an intent. The builder reads the document from the buffer,
//! so the message names its id and its SHA-256. A change to the buffer after the plan changes the
//! outputs, and `verify_intent` then refuses.
//!
//! When the document has no index, the build creates one whose authorities are the organization
//! authority, which must then sign. The head does not move, and the message says which version stays
//! the head.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use anchor_lang::{Discriminator, InstructionData};
use pinocchio::account::AccountView;
use registry::state::buffer::{self, BufferV1, MAX_DOCUMENT_LEN};
use registry::state::stored_version;
use registry::state::version::{self as version_account, InterfaceV1};
use registry::state::wire::SemverV1;
use registry::{CreateCircuitArgs, CreateImplementationArgs, CreateInterfaceArgs};
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, RENT_PAYER};
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{Circuit, Implementation, Interface};

use crate::refusal::{finish, Refusal, Stop};
use crate::state::{
    index_address, owned_data, push_instruction, require_authority, version_address, IndexAccount, Organization,
};
use crate::text::{id_text, kind_text, output_bytes, output_text, version_text};

#[derive(Accounts)]
pub struct BuildPublishV1 {
    pub authority: UncheckedAccount,
    pub buffer: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildPublishV1Args<'a> {
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildPublishV1>, args: BuildPublishV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildPublishV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;

    finish(publish(&mut build, &ctx.accounts), build)
}

fn publish(build: &mut Build<'_>, accounts: &BuildPublishV1) -> core::result::Result<(), Stop> {
    let buffer_view = accounts.buffer.account();
    let buffer_data = owned_data(buffer_view, BufferV1::DISCRIMINATOR).ok_or(Refusal::NotABuffer)?;
    let writer = buffer::fixed(&buffer_data).map_err(|_| Refusal::NotABuffer)?.authority;
    let bytes = buffer_data.get(buffer::FIXED_LEN..).ok_or(Refusal::NotABuffer)?;
    let document = Document::parse(bytes)?;

    let Some(target) = Target::find(build, &document)? else { return Ok(()) };
    let authority = accounts.authority.address();
    target.require_publishable(authority, &document.version())?;

    let document_hash = anchor_lang::sha256(bytes);
    output_text(build, kind_text(document.kind))?;
    output_text(build, &id_text(target.organization.name()?, document.name, Some(&document.version())))?;
    output_bytes(build, &document_hash)?;
    output_text(build, &target.effects(&document)?)?;

    if target.index.is_none() {
        target.push_create(build, &document, authority)?;
    }

    let publication = registry::accounts::Publish {
        payer: RENT_PAYER,
        authority: *authority,
        organization: *target.organization.address(),
        index: target.index_address,
        buffer: *buffer_view.address(),
        buffer_writer: writer,
        version: target.version_address,
        interface_index: target.interface.as_ref().map(|interface| *interface.index.address()),
        system_program: SYSTEM,
    };

    push_instruction(build, &publication, &registry::instruction::Publish { document_hash }.data())
}

/// The document in a buffer, read in place.
struct Document<'a> {
    kind: DocumentKind,
    id: &'a DocumentIdV1,
    name: &'a [u8],
    /// The interface that an implementation names, and the implementation's trust tier.
    implements: Option<(&'a DocumentIdV1, u8)>,
}

impl<'a> Document<'a> {
    fn parse(bytes: &'a [u8]) -> core::result::Result<Self, Stop> {
        if bytes.len() > MAX_DOCUMENT_LEN {
            return Err(Refusal::BadDocument.into());
        }

        let bad = |_| Stop::from(Refusal::BadDocument);

        if let Ok(interface) = Interface::parse(bytes) {
            let name = interface.name().map_err(bad)?;
            return Ok(Self { kind: DocumentKind::Interface, id: interface.id(), name, implements: None });
        }

        if let Ok(implementation) = Implementation::parse(bytes) {
            let implements = Some((implementation.implements(), implementation.tier().map_err(bad)?));
            let name = implementation.name().map_err(bad)?;
            return Ok(Self { kind: DocumentKind::Implementation, id: implementation.id(), name, implements });
        }

        let circuit = Circuit::parse(bytes).map_err(bad)?;

        Ok(Self { kind: DocumentKind::Circuit, id: circuit.id(), name: circuit.name().map_err(bad)?, implements: None })
    }

    fn version(&self) -> SemverV1 {
        stored_version(&self.id.version)
    }

    fn publisher(&self) -> Address {
        Address::new_from_array(self.id.publisher.0)
    }
}

/// The interface that an implementation implements: its index, and its id as the message names it.
struct InterfaceTarget<'a> {
    index: IndexAccount<'a>,
    id: String,
}

/// Where the document goes, and what is there already.
struct Target<'a> {
    organization: Organization<'a>,
    index_address: Address,
    index: Option<IndexAccount<'a>>,
    version_address: Address,
    interface: Option<InterfaceTarget<'a>>,
}

impl<'a> Target<'a> {
    /// `None` when the round asks for the accounts.
    fn find(build: &mut Build<'a>, document: &Document<'_>) -> core::result::Result<Option<Self>, Stop> {
        let publisher = document.publisher();
        let name_hash = document.id.name_hash;
        let document_index = index_address(build, document.kind, &publisher, &name_hash)?;
        let document_version = version_address(build, document.kind, &publisher, &name_hash, &document.version())?;
        let mut wanted = Vec::from([publisher, document_index]);

        // The interface's organization is asked for only when it is another organization, because a
        // builder round names each account once.
        if let Some((implements, _)) = document.implements {
            let organization = Address::new_from_array(implements.publisher.0);
            let lowest = stored_version(&implements.version);
            wanted.push(index_address(build, DocumentKind::Interface, &organization, &implements.name_hash)?);
            wanted.push(version_address(
                build,
                DocumentKind::Interface,
                &organization,
                &implements.name_hash,
                &lowest,
            )?);
            wanted.extend((organization != publisher).then_some(organization));
        }

        let Some(views) = build.require_accounts(&wanted)? else { return Ok(None) };
        let [organization, index, rest @ ..] = views else { return Err(Refusal::NoOrganization.into()) };
        let interface = match (document.implements, rest) {
            (Some((implements, _)), [interface_index, version]) => {
                Some(InterfaceTarget::read(implements, interface_index, version, organization)?)
            }
            (Some((implements, _)), [interface_index, version, interface_organization]) => {
                Some(InterfaceTarget::read(implements, interface_index, version, interface_organization)?)
            }
            _ => None,
        };

        Ok(Some(Self {
            organization: Organization::read(organization)?,
            index_address: document_index,
            index: IndexAccount::read(index),
            version_address: document_version,
            interface,
        }))
    }

    /// The update authority publishes a new version to an index. Only the organization authority
    /// creates an index. An entry stays when its version is removed, so a removed version is refused
    /// too.
    fn require_publishable(&self, signer: &Address, version: &SemverV1) -> core::result::Result<(), Stop> {
        let Some(index) = &self.index else {
            return require_authority(self.organization.authority()? == *signer);
        };
        let index = index.index()?;
        require_authority(self.organization.authorizes(&index.header.update_authority, signer)?)?;

        match index.entry(version) {
            Some(_) => Err(Refusal::AlreadyPublished.into()),
            None => Ok(()),
        }
    }

    /// What the publish does besides adding the version, in words.
    fn effects(&self, document: &Document<'_>) -> core::result::Result<String, Stop> {
        let mut effects = Vec::new();

        if let Some(interface) = &self.interface {
            effects.push(format!("it implements {}", interface.id));
        }

        let head = match &self.index {
            Some(index) => {
                let index = index.index()?;
                index.header.has_head.get().then(|| version_text(&index.header.head))
            }
            None => {
                effects.push("it creates the index, whose authorities are the organization authority".into());
                None
            }
        };

        if let Some((_, tier)) = document.implements {
            effects.push(self.approval_text(tier)?.into());
        }

        effects.push(match head {
            Some(head) => format!("the head stays {head}"),
            None => "no version is the head".into(),
        });

        Ok(effects.join("; "))
    }

    /// The registry's rule: the interface's policy approves a new version when the interface approves
    /// the implementation, and the version's tier is no worse than the highest approved version's.
    fn approval_text(&self, tier: u8) -> core::result::Result<&'static str, Stop> {
        let (Some(interface), Some(index)) = (&self.interface, &self.index) else {
            return Ok("it is not approved until the interface's approve authority approves it");
        };
        let interface_index = interface.index.index()?;
        let implementation = index.index()?;
        let highest_approved =
            implementation.versions.iter().rev().find(|entry| entry.approved.get() && !entry.removed.get());
        let approved = interface_index.header.approve_new_versions.get()
            && interface_index.approves(&self.index_address)
            && highest_approved.is_some_and(|entry| tier <= entry.tier);

        Ok(match approved {
            true => "the interface's approval policy approves it",
            false => "it is not approved until the interface's approve authority approves it",
        })
    }

    fn push_create(
        &self,
        build: &mut Build<'_>,
        document: &Document<'_>,
        authority: &Address,
    ) -> core::result::Result<(), Stop> {
        let name_hash = document.id.name_hash;
        let organization = *self.organization.address();
        let organization_authority = Address::default();

        match (document.kind, &self.interface) {
            (DocumentKind::Interface, _) => {
                let accounts = registry::accounts::CreateInterface {
                    payer: RENT_PAYER,
                    organization,
                    authority: *authority,
                    index: self.index_address,
                    system_program: SYSTEM,
                };
                let args = CreateInterfaceArgs {
                    name_hash,
                    update_authority: organization_authority,
                    approve_authority: organization_authority,
                };
                push_instruction(build, &accounts, &registry::instruction::CreateInterface { args }.data())
            }
            (DocumentKind::Implementation, Some(interface)) => {
                let accounts = registry::accounts::CreateImplementation {
                    payer: RENT_PAYER,
                    organization,
                    authority: *authority,
                    interface_index: *interface.index.address(),
                    index: self.index_address,
                    system_program: SYSTEM,
                };
                let args = CreateImplementationArgs { name_hash, update_authority: organization_authority };
                push_instruction(build, &accounts, &registry::instruction::CreateImplementation { args }.data())
            }
            (DocumentKind::Circuit, _) => {
                let accounts = registry::accounts::CreateCircuit {
                    payer: RENT_PAYER,
                    organization,
                    authority: *authority,
                    index: self.index_address,
                    system_program: SYSTEM,
                };
                let args = CreateCircuitArgs { name_hash, update_authority: organization_authority };
                push_instruction(build, &accounts, &registry::instruction::CreateCircuit { args }.data())
            }
            _ => Err(Refusal::BadDocument.into()),
        }
    }
}

impl<'a> InterfaceTarget<'a> {
    /// The interface index must list the version that the implementation names, as `publish` requires.
    fn read(
        implements: &DocumentIdV1,
        index: &'a AccountView,
        version: &'a AccountView,
        organization: &'a AccountView,
    ) -> core::result::Result<Self, Stop> {
        let index = IndexAccount::read(index).ok_or(Refusal::NoInterfaceVersion)?;
        let lowest = stored_version(&implements.version);
        index.index()?.live_entry(&lowest).map_err(|_| Refusal::NoInterfaceVersion)?;

        let version_data = owned_data(version, InterfaceV1::DISCRIMINATOR).ok_or(Refusal::NoInterfaceVersion)?;
        let interface_document = version_account::document(&version_data).map_err(|_| Refusal::NoInterfaceVersion)?;
        let name = Interface::parse(interface_document).and_then(|interface| interface.name());
        let name = name.map_err(|_| Refusal::NoInterfaceVersion)?;
        let organization = Organization::read(organization)?;
        let id = format!("{}@^{}", id_text(organization.name()?, name, None), version_text(&lowest));

        Ok(Self { index, id })
    }
}
