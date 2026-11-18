//! One file for each builder instruction. Every change but a publish takes only the authority as an
//! account, and finds the registry's accounts from the document ids in its arguments.

pub mod build_approve_v1;
pub mod build_publish_v1;
pub mod build_remove_v1;
pub mod build_set_approval_policy_v1;
pub mod build_set_authority_v1;
pub mod build_set_deprecation_v1;
pub mod build_set_head_v1;
pub mod build_unapprove_v1;

pub use build_approve_v1::*;
pub use build_publish_v1::*;
pub use build_set_approval_policy_v1::*;
pub use build_set_authority_v1::*;
pub use build_set_deprecation_v1::*;

use anchor_lang::prelude::*;
use registry::state::wire::SemverV1;
use registry::VersionArgs;

/// The account of every change but a publish: the key that the registry checks.
#[derive(Accounts)]
pub struct BuildRegistryChangeV1 {
    pub authority: UncheckedAccount,
}

/// A change to one version, such as `solana.org/bpf-upgrade@1.1.0`.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildVersionChangeV1Args<'a> {
    pub document: &'a [u8],
    pub bumps: &'a [u8],
}

pub(crate) fn version_args(version: &SemverV1) -> VersionArgs {
    VersionArgs { major: version.major.get(), minor: version.minor.get(), patch: version.patch.get() }
}
