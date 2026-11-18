use anchor_lang::prelude::*;

use super::set_approve_authority::ApproveAuthorityChange;
use crate::state::index;
use crate::state::wire::PodBool;

/// The policy applies to versions that `publish` adds later. It does not change a version that is
/// published already.
pub fn set_approval_policy(ctx: &mut Context<ApproveAuthorityChange>, approve_new_versions: bool) -> Result<()> {
    let mut view = *ctx.accounts.index.account();
    index::header_mut(&mut view)?.approve_new_versions = PodBool::from(approve_new_versions);

    Ok(())
}
