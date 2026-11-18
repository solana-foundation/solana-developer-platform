//! The registry's accounts as a builder reads them: the address that each id derives, and views of
//! the organization and the index at those addresses. The planner passes an empty account where none
//! exists, so an account that the registry does not own reads as absent.

use alloc::vec::Vec;

use crate::state::index::{Index, VersionIndexV1};
use crate::state::organization::OrganizationV1;
use crate::state::wire::SemverV1;
use crate::state::{spec_address, INDEX_SEED, ORGANIZATION_SEED};
use anchor_lang::prelude::Address;
use anchor_lang::{Discriminator, ToAccountMetas};
use pinocchio::account::{AccountView, Ref};
use sdp_intents_builder::{Build, Meta};
use sdp_intents_spec::wire::{DocumentIdV1, DocumentKind};

use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{Refusal, Stop};

pub const REGISTRY: Address = crate::ID;

/// The kinds of document that an organization can hold under one name.
const KINDS: [DocumentKind; 3] = [DocumentKind::Interface, DocumentKind::Implementation, DocumentKind::Circuit];

pub fn organization_address(build: &mut Build<'_>, name: &[u8]) -> Result<Address, Stop> {
    Ok(build.program_address(&[ORGANIZATION_SEED, &anchor_lang::sha256(name)], &REGISTRY)?)
}

pub fn index_address(
    build: &mut Build<'_>,
    kind: DocumentKind,
    organization: &Address,
    name_hash: &[u8; 32],
) -> Result<Address, Stop> {
    Ok(build.program_address(&[INDEX_SEED, &[u8::from(kind)], organization.as_ref(), name_hash], &REGISTRY)?)
}

pub fn version_address(
    build: &mut Build<'_>,
    kind: DocumentKind,
    organization: &Address,
    name_hash: &[u8; 32],
    version: &SemverV1,
) -> Result<Address, Stop> {
    let id = DocumentIdV1 { publisher: spec_address(organization), name_hash: *name_hash, version: *version };
    let seeds = sdp_intents_spec::version_seeds(kind, &id).ok_or(Refusal::WrongKind)?;

    Ok(build.program_address(&seeds, &REGISTRY)?)
}

/// Adds a registry instruction with the accounts and the data that the registry's own Anchor types
/// give, so a change to a registry instruction fails this builder's compile.
pub fn push_instruction(build: &mut Build<'_>, accounts: &impl ToAccountMetas, data: &[u8]) -> Result<(), Stop> {
    let metas: Vec<Meta> = accounts
        .to_account_metas(None)
        .iter()
        .map(|meta| Meta::new(&meta.pubkey, meta.is_signer, meta.is_writable))
        .collect();

    Ok(build.instruction(&REGISTRY, &metas, data)?)
}

pub struct Organization<'a> {
    pub view: &'a AccountView,
    data: Ref<'a, [u8]>,
}

impl<'a> Organization<'a> {
    pub fn read(view: &'a AccountView) -> Result<Self, Stop> {
        let data = owned_data(view, OrganizationV1::DISCRIMINATOR).ok_or(Refusal::NoOrganization)?;
        let organization = Self { view, data };
        organization.fixed()?;

        Ok(organization)
    }

    pub fn address(&self) -> &'a Address {
        self.view.address()
    }

    pub fn authority(&self) -> Result<Address, Stop> {
        Ok(self.fixed()?.authority)
    }

    pub fn name(&self) -> Result<&[u8], Stop> {
        let fixed = self.fixed()?;

        Ok(fixed.name.get(..usize::from(fixed.name_len)).ok_or(Refusal::NoOrganization)?)
    }

    /// The registry's rule: a stored authority of `Address::default()` names the organization authority.
    pub fn authorizes(&self, stored: &Address, signer: &Address) -> Result<bool, Stop> {
        Ok(self.fixed()?.authorizes(stored, signer))
    }

    fn fixed(&self) -> Result<&OrganizationV1, Stop> {
        let end = 8usize.saturating_add(core::mem::size_of::<OrganizationV1>());
        let bytes = self.data.get(8..end).ok_or(Refusal::NoOrganization)?;

        Ok(bytemuck::try_from_bytes(bytes).map_err(|_| Refusal::NoOrganization)?)
    }
}

pub struct IndexAccount<'a> {
    pub view: &'a AccountView,
    data: Ref<'a, [u8]>,
}

impl<'a> IndexAccount<'a> {
    /// `None` when no index is at the address.
    pub fn read(view: &'a AccountView) -> Option<Self> {
        let data = owned_data(view, VersionIndexV1::DISCRIMINATOR)?;
        Index::parse(&data).ok()?;

        Some(Self { view, data })
    }

    pub fn address(&self) -> &'a Address {
        self.view.address()
    }

    pub fn index(&self) -> Result<Index<'_>, Stop> {
        Index::parse(&self.data).map_err(|_| Refusal::NoDocument.into())
    }
}

/// The one index that an organization holds under a name, whatever its kind.
pub struct Located<'a> {
    pub kind: DocumentKind,
    pub organization: Organization<'a>,
    pub index: IndexAccount<'a>,
}

impl<'a> Located<'a> {
    /// `None` when the round asks for the accounts. An organization can hold an interface and an
    /// implementation of one name, and the id cannot say which, so that name is refused.
    pub fn find(build: &mut Build<'a>, id: &DocumentId<'_>) -> Result<Option<Self>, Stop> {
        let organization = organization_address(build, id.organization)?;
        let name_hash = id.name_hash();
        let [interface, implementation, circuit] =
            KINDS.map(|kind| index_address(build, kind, &organization, &name_hash));
        let Some(views) = build.require_accounts(&[organization, interface?, implementation?, circuit?])? else {
            return Ok(None);
        };
        let [organization, indexes @ ..] = views else { return Err(Refusal::NoOrganization.into()) };
        let mut found = KINDS
            .into_iter()
            .zip(indexes)
            .filter_map(|(kind, view)| IndexAccount::read(view).map(|index| (kind, index)));

        match (found.next(), found.next()) {
            (Some((kind, index)), None) => {
                Ok(Some(Self { kind, organization: Organization::read(organization)?, index }))
            }
            (None, _) => Err(Refusal::NoDocument.into()),
            (Some(_), Some(_)) => Err(Refusal::AmbiguousName.into()),
        }
    }

    /// Refuses unless `signer` is the index's update authority.
    pub fn require_update_authority(&self, signer: &Address) -> Result<(), Stop> {
        let stored = self.index.index()?.header.update_authority;

        require_authority(self.organization.authorizes(&stored, signer)?)
    }
}

pub fn require_authority(authorized: bool) -> Result<(), Stop> {
    match authorized {
        true => Ok(()),
        false => Err(Refusal::NotTheAuthority.into()),
    }
}

pub(crate) fn owned_data<'a>(view: &'a AccountView, discriminator: &[u8]) -> Option<Ref<'a, [u8]>> {
    let data = view.owned_by(&REGISTRY).then(|| view.try_borrow().ok()).flatten()?;

    (data.get(..discriminator.len()) == Some(discriminator)).then_some(data)
}
