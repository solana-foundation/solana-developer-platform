//! `init_ring`: registers the program's ring with the pool. The pool takes the ring config's
//! authority from the creator and lets that authority pause the ring. Only the program's upgrade
//! authority creates it, so nobody else can take that role first.

use anchor_lang::prelude::*;

use crate::error::PrivateEarnError;
use crate::pool::{CREATE_RING_CONFIG, POOL};
use crate::RING_AUTH_SEED;

const UPGRADEABLE_LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

/// The `ProgramData` tag, the deploy slot, then `Some` and the upgrade authority.
const PROGRAM_DATA_HEADER: [u8; 4] = [3, 0, 0, 0];
const AUTHORITY: core::ops::Range<usize> = 13..45;

#[derive(Accounts)]
pub struct InitRing {
    #[account(mut)]
    pub authority: Signer,
    #[account(
        seeds = [crate::ID.as_ref()],
        seeds::program = UPGRADEABLE_LOADER,
        bump,
        owner = UPGRADEABLE_LOADER @ PrivateEarnError::WrongAccount,
        constraint = upgrade_authority(&program_data)? == *authority.address()
            @ PrivateEarnError::WrongUpgradeAuthority,
    )]
    pub program_data: UncheckedAccount,
    pub protocol_config: UncheckedAccount,
    #[account(mut, seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    pub system_program: Program<System>,
    #[account(address = POOL @ PrivateEarnError::WrongAccount)]
    pub pool: UncheckedAccount,
}

impl InitRing {
    pub fn handler(ctx: &mut Context<Self>) -> Result<()> {
        let accounts = &ctx.accounts;
        let data = [&[CREATE_RING_CONFIG][..], crate::ID.as_ref(), accounts.authority.address().as_ref()].concat();
        let pool_accounts = [
            *accounts.authority.account(),
            *accounts.protocol_config.account(),
            *accounts.ring_config.account(),
            *accounts.system_program.account(),
        ];

        crate::cpi::invoke_signed(&POOL, &pool_accounts, &data, &[&[RING_AUTH_SEED, &[ctx.bumps.ring_config]]])
    }
}

/// The upgrade authority that a `ProgramData` account names. A program without one fails.
fn upgrade_authority(program_data: &UncheckedAccount) -> Result<Address> {
    let data = program_data.try_borrow()?;
    require!(
        data.get(..4) == Some(&PROGRAM_DATA_HEADER[..]) && data.get(12) == Some(&1),
        PrivateEarnError::WrongAccount
    );

    let authority: [u8; 32] =
        data.get(AUTHORITY).and_then(|bytes| bytes.try_into().ok()).ok_or(PrivateEarnError::WrongAccount)?;

    Ok(Address::new_from_array(authority))
}
