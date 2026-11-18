use anchor_lang::prelude::*;

use super::approve_version::{set_version_approval, SetVersionApproval};
use super::VersionArgs;

pub fn unapprove_version(ctx: &mut Context<SetVersionApproval>, args: VersionArgs) -> Result<()> {
    set_version_approval(ctx, &args, false)
}
