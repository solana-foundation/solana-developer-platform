use anchor_lang::prelude::*;
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};
use sdp_intents_spec::{check_minor_successor, Circuit, Implementation, Interface};

use crate::error::RegistryError;
use crate::state::buffer::{BufferAccount, MAX_DOCUMENT_LEN};
use crate::state::index::{self, Index, IndexAccount, VersionEntryV1};
use crate::state::organization::OrganizationV1;
use crate::state::version::{self, version_id, InterfaceV1};
use crate::state::wire::{PodBool, PodU64, SemverV1};
use crate::state::{spec_address, stored_version, write_fixed, ProgramHasher};

/// Publishes the document in `buffer` as a new version of `index`, and closes the buffer. The head
/// does not move. `interface_index` is the interface's index when `index` is an implementation's.
/// The version account's address derives from the document, so the handler checks it.
#[derive(Accounts)]
pub struct Publish {
    #[account(mut)]
    pub payer: Signer,
    #[account(
        constraint = organization.authorizes(&index.header()?.update_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut, constraint = names_interface(&index, interface_index.as_ref())? @ RegistryError::WrongAccount)]
    pub index: IndexAccount,
    #[account(mut, close = buffer_writer)]
    pub buffer: BufferAccount,
    /// Receives the rent of the buffer.
    #[account(mut, address = buffer.writer()? @ RegistryError::WrongBuffer)]
    pub buffer_writer: UncheckedAccount,
    #[account(mut)]
    pub version: UncheckedAccount,
    pub interface_index: Option<IndexAccount>,
    pub system_program: Program<System>,
    /// For an interface, the version accounts of its live versions on each side of the new one in
    /// its major. The handler derives their addresses from the index.
    pub lower_version: Option<UncheckedAccount>,
    pub higher_version: Option<UncheckedAccount>,
}

/// What the index says about the document that it takes.
struct Target {
    kind: DocumentKind,
    name_hash: [u8; 32],
}

/// The version that `publish` adds, whether the interface's policy approves it, and its tier.
struct Published {
    version: SemverV1,
    approved: bool,
    tier: u8,
}

pub fn publish(ctx: &mut Context<Publish>, document_hash: [u8; 32]) -> Result<()> {
    let accounts = &ctx.accounts;
    let target = Target { kind: accounts.index.kind()?, name_hash: accounts.index.header()?.name_hash };
    let document = accounts.buffer.document()?;

    require!(document.len() <= MAX_DOCUMENT_LEN, RegistryError::DocumentTooLarge);
    require!(anchor_lang::sha256(&document) == document_hash, RegistryError::WrongDocumentHash);

    let published = accounts.check_document(&target, &document)?;
    let existing = Index::parse(&accounts.index.data()?)?.entry(&published.version).copied();
    require!(!existing.is_some_and(|entry| entry.removed.get()), RegistryError::VersionRemoved);
    require!(existing.is_none(), RegistryError::AlreadyPublished);

    let publish_slot = Clock::get()?.slot;
    accounts.create_version(&target, &published.version, publish_slot, &document)?;
    drop(document);

    let entry = VersionEntryV1 {
        version: published.version,
        publish_slot: PodU64::from(publish_slot),
        approved: PodBool::from(published.approved),
        removed: PodBool::from(false),
        tier: published.tier,
    };

    let mut index_view = *accounts.index.account();

    index::insert_version(&mut index_view, accounts.payer.account(), entry)
}

/// The tier that a flow states. A flow's real tier is the worst tier of its step implementations,
/// which other documents hold, so the registry stores the claim and the policy never approves a flow
/// on it: the approve authority approves each flow version.
fn declared_flow_tier(implementation: &Implementation<'_>) -> Result<u8> {
    let declared = implementation.declared_flow_tier().map_err(|_| RegistryError::BadDocument)?;

    Ok(declared.ok_or(RegistryError::BadDocument)?.claimed())
}

/// An implementation's index needs its interface's index. Another kind needs none.
fn names_interface(index: &IndexAccount, interface_index: Option<&IndexAccount>) -> Result<bool> {
    let header = index.header()?;
    if header.kind != u8::from(DocumentKind::Implementation) {
        return Ok(true);
    }

    Ok(interface_index.is_some_and(|interface_index| *interface_index.address() == header.interface))
}

impl Publish {
    /// Validates the document with its view and the limits, and checks that its id names the index.
    /// Every message prints the document's name, and every seed uses its hash, so the name must
    /// hash to the id's name hash.
    fn check_document(&self, target: &Target, document: &[u8]) -> Result<Published> {
        let (id, approved, tier) = match target.kind {
            DocumentKind::Interface => {
                let interface = Interface::parse(document).map_err(|_| RegistryError::BadDocument)?;
                crate::limits::check_interface(&interface)?;
                interface.bound_name::<ProgramHasher>().map_err(|_| RegistryError::WrongNameHash)?;
                self.check_neighbours(target, &interface)?;

                (*interface.id(), false, 0)
            }
            DocumentKind::Implementation => {
                let implementation = Implementation::parse(document).map_err(|_| RegistryError::BadDocument)?;
                crate::limits::check_implementation(&implementation)?;
                implementation.bind_names::<ProgramHasher>().map_err(|_| RegistryError::WrongNameHash)?;
                require!(*implementation.cluster() == crate::CLUSTER, RegistryError::WrongCluster);
                let policy_approves = self.check_implements(&implementation)?;
                let (tier, approved) = match implementation.fixed_tier().map_err(|_| RegistryError::BadDocument)? {
                    Some(tier) => (tier, policy_approves && self.keeps_tier(tier)?),
                    None => (declared_flow_tier(&implementation)?, false),
                };

                (*implementation.id(), approved, tier)
            }
            DocumentKind::Circuit => {
                let circuit = Circuit::parse(document).map_err(|_| RegistryError::BadDocument)?;
                crate::limits::check_circuit(&circuit)?;
                circuit.bound_name::<ProgramHasher>().map_err(|_| RegistryError::WrongNameHash)?;

                (*circuit.id(), false, 0)
            }
            DocumentKind::Intent => return Err(RegistryError::WrongIndexKind.into()),
        };

        self.check_id(target, &id)?;

        Ok(Published { version: stored_version(&id.version), approved, tier })
    }

    /// Implementations bind an interface's inputs and outputs by position across its major, so the
    /// new version must keep the layout of the version below it, and the version above it must keep
    /// the new one's.
    fn check_neighbours(&self, target: &Target, interface: &Interface<'_>) -> Result<()> {
        let data = self.index.data()?;
        let neighbours = Index::parse(&data)?.neighbours(&stored_version(&interface.id().version));
        let lower = self.neighbour(target, neighbours.lower, self.lower_version.as_ref())?;
        let higher = self.neighbour(target, neighbours.higher, self.higher_version.as_ref())?;

        if let Some(lower) = lower {
            let lower =
                Interface::parse_published(version::document(&lower)?).map_err(|_| RegistryError::BadDocument)?;
            check_minor_successor(&lower, interface).map_err(|_| RegistryError::IncompatibleVersion)?;
        }

        if let Some(higher) = higher {
            let higher =
                Interface::parse_published(version::document(&higher)?).map_err(|_| RegistryError::BadDocument)?;
            check_minor_successor(interface, &higher).map_err(|_| RegistryError::IncompatibleVersion)?;
        }

        Ok(())
    }

    /// The data of the version account of `entry`, which must be the account at `passed`.
    fn neighbour<'a>(
        &self,
        target: &Target,
        entry: Option<&VersionEntryV1>,
        passed: Option<&'a UncheckedAccount>,
    ) -> Result<Option<pinocchio::account::Ref<'a, [u8]>>> {
        let Some(entry) = entry else { return Ok(None) };
        let passed = passed.ok_or(RegistryError::WrongAccount)?;
        let id = version_id(self.organization.address(), &target.name_hash, &entry.version);
        let seeds = sdp_intents_spec::version_seeds(target.kind, &id).ok_or(RegistryError::WrongIndexKind)?;
        let (address, _) = anchor_lang::find_program_address(&seeds, &crate::ID);
        require!(address == *passed.address(), RegistryError::WrongAccount);

        version::load(passed.account(), target.kind).map(Some)
    }

    fn check_id(&self, target: &Target, id: &DocumentIdV1) -> Result<()> {
        require!(
            id.publisher == spec_address(self.organization.address()) && id.name_hash == target.name_hash,
            RegistryError::WrongDocumentId
        );

        Ok(())
    }

    /// The interface index must list the lowest version of the range that the implementation names.
    /// The interface's policy approves the new version when the interface approves the
    /// implementation.
    fn check_implements(&self, implementation: &Implementation<'_>) -> Result<bool> {
        let interface_index = self.interface_index.as_ref().ok_or(RegistryError::WrongAccount)?;
        let data = interface_index.data()?;
        let interface = Index::parse(&data)?;
        let implements = implementation.implements();
        interface.require_kind(DocumentKind::Interface)?;

        require!(
            spec_address(&interface.header.organization) == implements.publisher
                && interface.header.name_hash == implements.name_hash,
            RegistryError::WrongDocumentId
        );

        let interface_version =
            interface.entry(&stored_version(&implements.version)).ok_or(RegistryError::InterfaceVersionNotPublished)?;
        require!(!interface_version.removed.get(), RegistryError::VersionRemoved);

        Ok(interface.header.approve_new_versions.get() && interface.approves(self.index.address()))
    }

    /// The policy carries an approval to a new version only when its tier, which its recipe kind
    /// fixes, is no worse than the tier of the highest approved version. With no approved version, a
    /// new version needs its own approval.
    fn keeps_tier(&self, tier: u8) -> Result<bool> {
        let data = self.index.data()?;
        let index = Index::parse(&data)?;
        let highest_approved = index.versions.iter().rev().find(|entry| entry.approved.get() && !entry.removed.get());

        Ok(highest_approved.is_some_and(|entry| tier <= entry.tier))
    }

    fn create_version(&self, target: &Target, version: &SemverV1, publish_slot: u64, document: &[u8]) -> Result<()> {
        let id = version_id(self.organization.address(), &target.name_hash, version);
        let address_seeds = sdp_intents_spec::version_seeds(target.kind, &id).ok_or(RegistryError::WrongIndexKind)?;

        let (address, bump) = anchor_lang::find_program_address(&address_seeds, &crate::ID);

        require!(address == *self.version.address(), RegistryError::WrongAccount);

        let [kind_seed, organization_seed, name_seed, major, minor, patch] = address_seeds;
        let signer_seeds: [&[u8]; 7] = [kind_seed, organization_seed, name_seed, major, minor, patch, &[bump]];
        let space = version::FIXED_LEN.checked_add(document.len()).ok_or(ProgramError::ArithmeticOverflow)?;
        anchor_lang::create_account_signed(
            self.payer.account(),
            self.version.account(),
            space,
            &crate::ID,
            &signer_seeds,
        )?;

        // Every kind shares the layout of `InterfaceV1`. The discriminator names the kind.
        let header = InterfaceV1 { version: *version, publish_slot: PodU64::from(publish_slot) };
        let discriminator = version::discriminator(target.kind)?;
        let mut view = *self.version.account();
        let mut data = view.try_borrow_mut()?;

        write_fixed(&mut data, discriminator, &header)?;
        data.get_mut(version::FIXED_LEN..).ok_or(RegistryError::WrongAccount)?.copy_from_slice(document);

        Ok(())
    }
}
