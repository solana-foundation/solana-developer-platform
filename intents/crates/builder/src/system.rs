//! The System program's creates, funded by the rent payer with the rent-exempt minimum of the new
//! account. They are the only System instructions that name the rent payer.

use alloc::vec::Vec;

use pinocchio::address::Address;
use pinocchio::sysvars::rent::Rent;
use pinocchio::sysvars::Sysvar;

use crate::programs::SYSTEM;
use crate::{Build, BuildError, Meta};

const CREATE_ACCOUNT: u32 = 0;
const CREATE_ACCOUNT_WITH_SEED: u32 = 3;
/// A seed of `CreateAccountWithSeed` is at most 32 bytes.
const MAX_SEED_LEN: usize = 32;

/// A new account at a keypair's address, which signs.
pub struct CreateAccount<'a> {
    pub account: &'a Address,
    pub space: u64,
    pub owner: &'a Address,
}

/// A new account at the address of `base`, `seed`, and `owner`. `base` signs.
pub struct CreateAccountWithSeed<'a> {
    pub base: &'a Address,
    pub seed: &'a str,
    pub space: u64,
    pub owner: &'a Address,
}

impl CreateAccountWithSeed<'_> {
    /// The SHA-256 of the base, the seed, and the owner, as the System program derives it.
    pub fn address(&self) -> Result<Address, BuildError> {
        if self.seed.len() > MAX_SEED_LEN {
            return Err(BuildError::TooLarge);
        }

        let hash = solana_sha256_hasher::hashv(&[self.base.as_ref(), self.seed.as_bytes(), self.owner.as_ref()]);

        Ok(Address::new_from_array(hash.to_bytes()))
    }
}

impl Build<'_> {
    pub fn create_account_funded_by_payer(&mut self, create: &CreateAccount<'_>) -> Result<(), BuildError> {
        let lamports = rent_exempt_minimum(create.space)?;
        let data = [
            &CREATE_ACCOUNT.to_le_bytes()[..],
            &lamports.to_le_bytes(),
            &create.space.to_le_bytes(),
            create.owner.as_ref(),
        ]
        .concat();

        self.instruction(&SYSTEM, &[Meta::create_funder(), Meta::writable_signer(create.account)], &data)
    }

    /// Returns the new account's address.
    pub fn create_account_with_seed_funded_by_payer(
        &mut self,
        create: &CreateAccountWithSeed<'_>,
    ) -> Result<Address, BuildError> {
        let account = create.address()?;
        let lamports = rent_exempt_minimum(create.space)?;
        let seed_len = u64::try_from(create.seed.len()).map_err(|_| BuildError::TooLarge)?;
        let data: Vec<u8> = [
            &CREATE_ACCOUNT_WITH_SEED.to_le_bytes()[..],
            create.base.as_ref(),
            &seed_len.to_le_bytes(),
            create.seed.as_bytes(),
            &lamports.to_le_bytes(),
            &create.space.to_le_bytes(),
            create.owner.as_ref(),
        ]
        .concat();
        let accounts = [Meta::create_funder(), Meta::writable(&account), Meta::signer(create.base)];

        self.instruction(&SYSTEM, &accounts, &data)?;

        Ok(account)
    }
}

/// The payer funds rent and nothing more, so a builder cannot move the payer's lamports through a
/// create.
fn rent_exempt_minimum(space: u64) -> Result<u64, BuildError> {
    let space = usize::try_from(space).map_err(|_| BuildError::TooLarge)?;
    let rent = Rent::get().map_err(|_| BuildError::NoRentSysvar)?;

    rent.try_minimum_balance(space).map_err(|_| BuildError::TooLarge)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_the_address_that_the_system_program_derives() {
        let base = Address::from_str_const("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
        let create = CreateAccountWithSeed { base: &base, seed: "sdp-rent", space: 0, owner: &SYSTEM };

        assert_eq!(create.address().ok(), Address::create_with_seed(&base, "sdp-rent", &SYSTEM).ok());

        let long = CreateAccountWithSeed { seed: "a seed of more than thirty-two bytes", ..create };
        assert_eq!(long.address(), Err(BuildError::TooLarge));
    }
}
