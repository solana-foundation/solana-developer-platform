use anchor_lang::prelude::*;

use crate::error::RegistryError;
use crate::state::config::RegistryConfigV1;
use crate::state::CONFIG_SEED;

/// A change to the config by its admin.
#[derive(Accounts)]
pub struct ChangeConfig {
    #[account(mut, seeds = [CONFIG_SEED], bump)]
    pub config: Account<RegistryConfigV1>,
    #[account(address = config.admin @ RegistryError::WrongAuthority)]
    pub admin: Signer,
}

pub fn set_registry_admin(ctx: &mut Context<ChangeConfig>, new_admin: Address) -> Result<()> {
    ctx.accounts.config.admin = new_admin;

    Ok(())
}
