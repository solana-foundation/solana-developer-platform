//! `solana.org/sdp.registry.approve`: the interface's approve authority approves one version of an
//! implementation. A version is approved when the interface lists the implementation and the
//! version's entry is approved, so the build adds the implementation to the list when it is missing.
//! Adding it to the list approves its other approved entries again, so the message names every
//! version that is approved after the change.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::payer::{payer_for, Registry};
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::Build;
use sdp_intents_spec::wire::DocumentKind;

use crate::builder::accounts::{
    index_address, organization_address, push_instruction, require_authority, IndexAccount, Organization,
};
use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::{approved_text, later_versions_text};
use crate::builder::version_args;

/// The account of every change but a publish: the key that the registry checks.
#[derive(Accounts)]
pub struct BuildRegistryChangeV1 {
    pub authority: UncheckedAccount,
}

/// An implementation, such as `solana.org/bpf.program.upgrade@1.1.0`, and the interface that approves it,
/// such as `solana.org/program.upgrade`.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildApprovalV1Args<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub bumps: &'a [u8],
}

pub fn build_approve_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildApprovalV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(approve(&mut build, ctx.accounts.authority.address(), &args), build)
}

fn approve(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildApprovalV1Args<'_>,
) -> core::result::Result<(), Stop> {
    let (implementation_id, version) = DocumentId::versioned(args.implementation)?;
    let Some(approval) = Approval::find(build, args.interface, &implementation_id)? else { return Ok(()) };
    approval.require_approve_authority(authority)?;

    let implementation = approval.implementation.index()?;
    let entry = implementation.live_entry(&version).map_err(|_| Refusal::VersionNotLive)?;
    let listed = approval.listed()?;

    if listed && entry.approved.get() {
        return Err(Refusal::AlreadyApproved.into());
    }

    let approved =
        approved_text(&implementation, true, |entry_version, approved| approved || *entry_version == version);
    build.output_bytes(approved.as_bytes())?;
    build
        .output_bytes(later_versions_text(approval.interface.index()?.header.approve_new_versions.get()).as_bytes())?;

    if !listed {
        let accounts = crate::accounts::ApproveImplementation {
            payer: payer_for::<Registry>(),
            authority: *authority,
            organization: *approval.organization.address(),
            interface_index: *approval.interface.address(),
            implementation_index: *approval.implementation.address(),
            system_program: SYSTEM,
        };
        push_instruction(build, &accounts, &crate::instruction::ApproveImplementation {}.data())?;
    }

    if entry.approved.get() {
        return Ok(());
    }

    let data = crate::instruction::ApproveVersion { args: version_args(&version) }.data();

    push_instruction(build, &approval.version_accounts(authority), &data)
}

/// The interface's organization, which resolves its approve authority, and the two indexes.
pub(crate) struct Approval<'a> {
    pub organization: Organization<'a>,
    pub interface: IndexAccount<'a>,
    pub implementation: IndexAccount<'a>,
}

impl<'a> Approval<'a> {
    /// `None` when the round asks for the accounts.
    pub fn find(
        build: &mut Build<'a>,
        interface: &[u8],
        implementation: &DocumentId<'_>,
    ) -> core::result::Result<Option<Self>, Stop> {
        let interface_id = DocumentId::unversioned(interface)?;
        let organization = organization_address(build, interface_id.organization)?;
        let interface_index = index_address(build, DocumentKind::Interface, &organization, &interface_id.name_hash())?;
        let implementation_organization = organization_address(build, implementation.organization)?;
        let implementation_index = index_address(
            build,
            DocumentKind::Implementation,
            &implementation_organization,
            &implementation.name_hash(),
        )?;

        let Some(views) = build.require_accounts(&[organization, interface_index, implementation_index])? else {
            return Ok(None);
        };
        let [organization, interface, implementation] = views else { return Err(Refusal::NoDocument.into()) };
        let interface = IndexAccount::read(interface).ok_or(Refusal::NoDocument)?;
        let implementation = IndexAccount::read(implementation).ok_or(Refusal::NoDocument)?;

        if implementation.index()?.header.interface != *interface.address() {
            return Err(Refusal::NotImplemented.into());
        }

        Ok(Some(Self { organization: Organization::read(organization)?, interface, implementation }))
    }

    pub fn require_approve_authority(&self, signer: &Address) -> core::result::Result<(), Stop> {
        let stored = self.interface.index()?.header.approve_authority;

        require_authority(self.organization.authorizes(&stored, signer)?)
    }

    /// The interface lists the implementation.
    pub fn listed(&self) -> core::result::Result<bool, Stop> {
        Ok(self.interface.index()?.approves(self.implementation.address()))
    }

    pub fn version_accounts(&self, authority: &Address) -> crate::accounts::SetVersionApproval {
        crate::accounts::SetVersionApproval {
            authority: *authority,
            organization: *self.organization.address(),
            interface_index: *self.interface.address(),
            implementation_index: *self.implementation.address(),
        }
    }
}
