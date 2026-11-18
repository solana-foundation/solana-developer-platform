use anchor_lang::prelude::*;

use super::set_registry_admin::ChangeConfig;
use crate::state::wire::PodBool;

pub fn set_organizations_gated(ctx: &mut Context<ChangeConfig>, gated: bool) -> Result<()> {
    ctx.accounts.config.organizations_gated = PodBool::from(gated);

    Ok(())
}
