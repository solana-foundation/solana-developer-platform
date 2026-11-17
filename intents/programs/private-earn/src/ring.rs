//! `init_ring`: registers the program's ring with the pool. The pool takes the ring config's
//! authority from the creator and lets that authority pause the ring. Only the program's upgrade
//! authority creates it, so nobody else can take that role first.

use anchor_lang::find_and_verify_program_address;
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
    pub program_data: UncheckedAccount,
    pub protocol_config: UncheckedAccount,
    #[account(mut, seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    pub system_program: Program<System>,
    pub pool: UncheckedAccount,
}

impl InitRing {
    pub fn create(&mut self, ring_config_bump: u8) -> Result<()> {
        require!(self.upgrade_authority()? == *self.authority.address(), PrivateEarnError::WrongUpgradeAuthority);
        require!(*self.pool.address() == POOL, PrivateEarnError::WrongAccount);

        let data = [&[CREATE_RING_CONFIG][..], crate::ID.as_ref(), self.authority.address().as_ref()].concat();
        let accounts = [
            *self.authority.account(),
            *self.protocol_config.account(),
            *self.ring_config.account(),
            *self.system_program.account(),
        ];

        crate::cpi::invoke_signed(&POOL, &accounts, &data, &[&[RING_AUTH_SEED, &[ring_config_bump]]])
    }

    fn upgrade_authority(&self) -> Result<Address> {
        let program_data = self.program_data.account();
        find_and_verify_program_address(&[crate::ID.as_ref()], &UPGRADEABLE_LOADER, program_data.address())?;
        require!(program_data.owned_by(&UPGRADEABLE_LOADER), PrivateEarnError::WrongAccount);

        let data = program_data.try_borrow()?;
        require!(
            data.get(..4) == Some(&PROGRAM_DATA_HEADER[..]) && data.get(12) == Some(&1),
            PrivateEarnError::WrongAccount
        );

        let authority: [u8; 32] =
            data.get(AUTHORITY).and_then(|bytes| bytes.try_into().ok()).ok_or(PrivateEarnError::WrongAccount)?;

        Ok(Address::new_from_array(authority))
    }
}
