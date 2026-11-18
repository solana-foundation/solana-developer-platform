use anchor_lang::prelude::*;

use super::set_update_authority::UpdateAuthorityChange;
use super::VersionArgs;
use crate::state::index::{self, Index};
use crate::state::wire::PodBool;

/// The head moves only to a version that is published and not removed.
pub fn set_head(ctx: &mut Context<UpdateAuthorityChange>, args: VersionArgs) -> Result<()> {
    let version = args.semver();
    let mut view = *ctx.accounts.index.account();
    Index::parse(&index::load(&view)?)?.live_entry(&version)?;

    let mut header = index::header_mut(&mut view)?;
    header.has_head = PodBool::from(true);
    header.head = version;

    Ok(())
}
