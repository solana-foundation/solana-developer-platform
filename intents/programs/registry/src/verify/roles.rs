//! The instructions sysvar holds each account's role in the whole transaction, not its role in one
//! instruction. An account is writable or a signer in every instruction when one instruction, or
//! the fee payer slot, makes it so. So a role that another instruction raises is a role that the
//! span holds too.
//!
//! A raised write lets the span change the account, so the account is guarded as if the span named
//! it writable. A raised signature lets the span use a key's authority that its stated roles never
//! show, and that no postcondition of this intent bounds, so it fails. Only [`CheckedRoles::check`]
//! builds the roles that the assertions guard, so no guarded set comes from roles that the sysvar
//! did not confirm.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_engine::payers::is_funder_slot;
use sdp_intents_lighthouse::Meta;
use sdp_intents_spec::{AccountRole, Address};

use crate::error::RegistryError;
use crate::state::spec_address;
use crate::verify::position::BuiltSpan;

/// The fee payer, and the payers that may sit only in a funder slot. The approved implementation
/// or the builder library writes the instructions of a static or a program recipe, and the library
/// refuses a payer outside a funder slot. The planner chooses the instructions of a remote or a
/// shielded recipe, so `verify_intent` checks its payers itself. A payer that is a signer input is
/// never guarded: the interface requires that signer, and the postconditions guard it.
#[derive(Clone, Copy)]
pub struct SpanPayers<'p> {
    fee: &'p Address,
    guarded: &'p [Address],
}

impl<'p> SpanPayers<'p> {
    pub fn of_written_recipe(fee: &'p Address) -> Self {
        Self { fee, guarded: &[] }
    }

    pub fn of_planned_span(fee: &'p Address, guarded: &'p [Address]) -> Self {
        Self { fee, guarded }
    }
}

/// Each account of a built span with the role that the span holds: its stated role, made writable
/// when the sysvar shows a write that another instruction raised.
pub struct CheckedRoles {
    named: Vec<Meta>,
}

impl CheckedRoles {
    /// Fails unless the sysvar gives each account of `built` the signer flag of the union of its
    /// roles in `named` and, for the fee payer, a writable signer, and a write at least where the
    /// union has one. Each guarded payer sits only in a funder slot, so no built instruction can
    /// take a payer's lamports for anything but rent (F33).
    pub fn check(
        sysvar: &SysvarInstructions,
        built: &BuiltSpan,
        payers: SpanPayers<'_>,
        named: Vec<Meta>,
    ) -> Result<Self> {
        let roles = TransactionRoles::of(payers.fee, &named);
        let mut raised_writes: Vec<Address> = Vec::new();

        for position in built.range().clone() {
            let actual = sysvar.load_instruction_at(position)?;
            let program = spec_address(actual.get_program_id());

            for index in 0..actual.num_account_metas() {
                let meta = actual.get_instruction_account_at(index)?;
                let address = spec_address(&meta.key);
                let funder = is_funder_slot(&program, actual.get_instruction_data(), index);
                require!(funder || !payers.guarded.contains(&address), RegistryError::PayerOutsideFunderSlot);
                let stated = roles.role(&address);
                require!(stated.signer() == meta.is_signer(), RegistryError::WrongRole);
                require!(meta.is_writable() || !stated.writable(), RegistryError::WrongRole);

                if meta.is_writable() && !stated.writable() && !raised_writes.contains(&address) {
                    raised_writes.push(address);
                }
            }
        }

        let raise = |meta: Meta| match raised_writes.contains(&meta.address) {
            true => Meta { address: meta.address, role: meta.role.union(AccountRole::Writable) },
            false => meta,
        };

        Ok(Self { named: named.into_iter().map(raise).collect() })
    }

    pub fn named(&self) -> &[Meta] {
        &self.named
    }
}

struct TransactionRoles {
    entries: Vec<RoleEntry>,
}

struct RoleEntry {
    address: Address,
    role: AccountRole,
}

impl TransactionRoles {
    fn of(fee_payer: &Address, named: &[Meta]) -> Self {
        let fee_payer = RoleEntry { address: *fee_payer, role: AccountRole::WritableSigner };

        named.iter().fold(Self { entries: alloc::vec![fee_payer] }, |mut roles, meta| {
            roles.add(&meta.address, meta.role);
            roles
        })
    }

    fn add(&mut self, address: &Address, role: AccountRole) {
        match self.entries.iter_mut().find(|entry| entry.address == *address) {
            Some(entry) => entry.role = entry.role.union(role),
            None => self.entries.push(RoleEntry { address: *address, role }),
        }
    }

    /// The role that the sysvar must show for `address`.
    fn role(&self, address: &Address) -> AccountRole {
        self.entries.iter().find(|entry| entry.address == *address).map_or(AccountRole::Readonly, |entry| entry.role)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_role_is_the_union_of_the_instructions_and_the_fee_payer() {
        let fee_payer = Address([1; 32]);
        let account = Address([2; 32]);
        let named = [
            Meta { address: account, role: AccountRole::ReadonlySigner },
            Meta { address: account, role: AccountRole::Writable },
            Meta { address: fee_payer, role: AccountRole::Readonly },
        ];
        let roles = TransactionRoles::of(&fee_payer, &named);

        assert_eq!(roles.role(&account), AccountRole::WritableSigner);
        assert_eq!(roles.role(&fee_payer), AccountRole::WritableSigner);
        assert_eq!(roles.role(&Address([3; 32])), AccountRole::Readonly);
    }
}
