//! The accounts that a deposit and a withdrawal share.

use anchor_lang::prelude::*;

use crate::kamino::KVAULT;
use crate::vault::VaultAccounts;

/// The accounts of both implementations, in their order. The implementations name `token_program` and `share_mint`
/// to derive the owner's token accounts. The builder reads both from the vault.
#[derive(Accounts)]
pub struct BuildVaultV1 {
    #[account(owner = KVAULT)]
    pub vault: UncheckedAccount,
    pub owner: UncheckedAccount,
    pub asset: UncheckedAccount,
    pub token_program: UncheckedAccount,
    pub share_mint: UncheckedAccount,
    pub owner_asset_account: UncheckedAccount,
    pub owner_share_account: UncheckedAccount,
}

impl BuildVaultV1 {
    pub(crate) fn views(&self) -> VaultAccounts<'_> {
        VaultAccounts {
            vault: self.vault.account(),
            owner: self.owner.address(),
            asset: self.asset.address(),
            owner_asset_account: self.owner_asset_account.account(),
            owner_share_account: self.owner_share_account.account(),
        }
    }
}
