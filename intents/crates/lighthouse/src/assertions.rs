//! The snapshot and assertion instructions of a segment, from its guards.
//!
//! Each guarded value takes one slot of memory. A lamport slot holds 8 bytes. A token slot holds
//! the amount, or bytes 32 to 165 of the account when its authorities are fixed: the owner, the
//! amount, the delegate, and the close authority. An authority slot holds one authority field of
//! another account kind. The snapshots write the highest slot first, so
//! the first write creates memory at its full size, and no later write charges the fee payer.

use alloc::vec::Vec;

use sdp_intents_engine::Recipe;
use sdp_intents_spec::Address;

use crate::controlled::AuthorityField;
use crate::guards::{GuardInputs, GuardedAccount, Guards, TokenGuard};
use crate::wire::{
    amount_at_least, delegate_is, delegated_at_most, system_frame, LighthouseInstruction, Memory, Source,
    TOKEN_AMOUNT_OFFSET,
};
use crate::GuardError;

const LAMPORTS_LEN: u64 = 8;
const AMOUNT_LEN: u16 = 8;
/// Bytes 32 to 165 of a token account.
const AUTHORITIES_START: u16 = 32;
const AUTHORITIES_LEN: u16 = 133;
const AMOUNT_IN_AUTHORITIES_SLOT: u64 = 32;
const OWNER: Field = Field { data_offset: 32, slot_offset: 0, len: 32 };
const DELEGATE: Field = Field { data_offset: 72, slot_offset: 40, len: 36 };
const CLOSE_AUTHORITY: Field = Field { data_offset: 129, slot_offset: 97, len: 36 };

/// A field of a token account, at `data_offset` in the account and `slot_offset` in a slot of
/// bytes 32 to 165.
#[derive(Clone, Copy)]
struct Field {
    data_offset: u16,
    slot_offset: u64,
    len: u16,
}

/// What the assertions of one segment read.
pub struct Guard<'g, 'a> {
    pub recipe: &'g Recipe<'a>,
    /// The interface's outputs, in borsh.
    pub outputs: &'g [u8],
    pub accounts: &'g [GuardedAccount<'g>],
    /// The most that the rent payer spends on new accounts in the segment.
    pub rent_cap: u64,
    pub memory: Memory,
    /// The accounts that sign in the span, from [`crate::span_signers`].
    pub signers: &'g [Address],
}

/// The instructions before the built instructions, and the ones after them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Assertions {
    pub snapshots: Vec<LighthouseInstruction>,
    pub checks: Vec<LighthouseInstruction>,
}

/// One snapshot in memory.
struct Slot {
    address: Address,
    offset: u64,
    source: Source,
}

impl Guard<'_, '_> {
    pub fn assertions(&self) -> Result<Assertions, GuardError> {
        let guards = self.inputs()?.guards()?;
        let slots = layout(&guards)?;
        let payer = self.recipe.payers().fee;

        let snapshots =
            slots.iter().rev().map(|slot| self.memory.write(payer, &slot.address, slot.offset, slot.source)).collect();

        let lamport_checks = guards
            .lamports
            .iter()
            .zip(&slots)
            .map(|(guard, slot)| self.memory.lamports_change(&guard.address, slot.offset, guard.min_change));
        let token_checks = guards
            .tokens
            .iter()
            .zip(slots.iter().skip(guards.lamports.len()))
            .flat_map(|(guard, slot)| self.token_checks(guard, slot.offset));
        let new_account_checks = guards.new_accounts.iter().map(|guard| amount_at_least(&guard.address, guard.min));
        let frame_checks = guards.frames.iter().map(|guard| system_frame(&guard.address, guard.data_len));
        let authority_slots = slots.iter().skip(guards.lamports.len().saturating_add(guards.tokens.len()));
        let authority_checks = authority_fields(&guards).zip(authority_slots).map(|((address, field), slot)| {
            self.memory.bytes_unchanged(address, slot.offset, field.bytes.start, field_len(field))
        });
        let close = (!slots.is_empty()).then(|| self.memory.close(payer));

        let checks = lamport_checks
            .chain(token_checks)
            .chain(authority_checks)
            .chain(new_account_checks)
            .chain(frame_checks)
            .chain(close)
            .collect();

        Ok(Assertions { snapshots, checks })
    }

    /// The resolved postconditions and the guarded accounts as they are before the span. A
    /// postcondition that reads a private input is the spender's wallet's to check, because it
    /// never goes onchain.
    pub(crate) fn inputs(&self) -> Result<GuardInputs<'_>, GuardError> {
        let conditions = self.recipe.onchain_conditions(self.outputs)?.collect::<Result<Vec<_>, _>>()?;
        let named_atas: Vec<_> = self.recipe.associated_token_accounts().collect();

        Ok(GuardInputs {
            conditions,
            accounts: self.accounts,
            named_atas,
            payers: self.recipe.payers(),
            rent_cap: self.rent_cap,
            signers: self.signers,
        })
    }

    fn token_checks(&self, guard: &TokenGuard, slot_offset: u64) -> Vec<LighthouseInstruction> {
        let amount_offset =
            if guard.authorities_fixed { slot_offset.saturating_add(AMOUNT_IN_AUTHORITIES_SLOT) } else { slot_offset };
        let amount = guard.min_change.map(|min| self.memory.amount_change(&guard.address, amount_offset, min));
        let fields: &[Field] = match (guard.authorities_fixed, guard.delegation) {
            (false, _) => &[],
            (true, None) => &[OWNER, DELEGATE, CLOSE_AUTHORITY],
            (true, Some(_)) => &[OWNER, CLOSE_AUTHORITY],
        };
        let authorities = fields.iter().map(|field| {
            let offset = slot_offset.saturating_add(field.slot_offset);

            self.memory.bytes_unchanged(&guard.address, offset, field.data_offset, field.len)
        });
        let delegation = guard.delegation.into_iter().flat_map(|delegation| {
            [delegate_is(&guard.address, delegation.to.as_ref()), delegated_at_most(&guard.address, delegation.max)]
        });

        amount.into_iter().chain(authorities).chain(delegation).collect()
    }
}

/// Each authority field of each authority guard, in order.
fn authority_fields(guards: &Guards) -> impl Iterator<Item = (&Address, &AuthorityField)> {
    guards.authorities.iter().flat_map(|guard| guard.fields.iter().map(move |field| (&guard.address, field)))
}

fn field_len(field: &AuthorityField) -> u16 {
    field.bytes.end.saturating_sub(field.bytes.start)
}

/// The lamport slots, then the token slots, then the authority slots, in the order of the guards.
fn layout(guards: &Guards) -> Result<Vec<Slot>, GuardError> {
    let lamports = guards.lamports.iter().map(|guard| (guard.address, Source::Lamports));
    let tokens = guards.tokens.iter().map(|guard| (guard.address, token_source(guard)));
    let authorities = authority_fields(guards)
        .map(|(address, field)| (*address, Source::AccountData { offset: field.bytes.start, len: field_len(field) }));
    let mut next = 0u64;

    lamports
        .chain(tokens)
        .chain(authorities)
        .map(|(address, source)| {
            let offset = next;
            next = offset.checked_add(source_len(source)).ok_or(GuardError::Overflow)?;

            Ok(Slot { address, offset, source })
        })
        .collect()
}

fn token_source(guard: &TokenGuard) -> Source {
    if guard.authorities_fixed {
        return Source::AccountData { offset: AUTHORITIES_START, len: AUTHORITIES_LEN };
    }

    Source::AccountData { offset: TOKEN_AMOUNT_OFFSET, len: AMOUNT_LEN }
}

fn source_len(source: Source) -> u64 {
    match source {
        Source::Lamports => LAMPORTS_LEN,
        Source::AccountData { len, .. } => u64::from(len),
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_compiler::Catalog;
    use sdp_intents_engine::Payers;

    use super::*;
    use crate::{GuardError, LIGHTHOUSE_PROGRAM};

    const FROM: [u8; 32] = [1; 32];
    const PAYER: [u8; 32] = [2; 32];
    const MINT: [u8; 32] = [3; 32];
    const TO: [u8; 32] = [6; 32];
    const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

    struct Documents {
        interface: Vec<u8>,
        implementation: Vec<u8>,
        intent: Vec<u8>,
    }

    fn base58(bytes: [u8; 32]) -> alloc::string::String {
        bs58::encode(bytes).into_string()
    }

    fn spl_transfer() -> Documents {
        let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
        let interface = catalog
            .compile_interface(include_str!("../../../definitions/solana.org/interfaces/token/transfer.json"))
            .unwrap()
            .bytes
            .clone();
        let implementation = catalog
            .compile_implementation(include_str!(
                "../../../definitions/solana.org/implementations/splToken/transfer.json"
            ))
            .unwrap()
            .bytes
            .clone();
        let intent = include_str!("../../../fixtures/intents/spl-token-transfer.json")
            .replace("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", &base58(FROM))
            .replace("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", &base58(MINT))
            .replace("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", &base58(TO));

        Documents { interface, implementation, intent: catalog.compile_intent(&intent).unwrap().bytes }
    }

    fn token_account(authority: [u8; 32], amount: u64) -> Vec<u8> {
        [&MINT[..], &authority, &amount.to_le_bytes(), &[0; 165 - 72]].concat()
    }

    fn token_program() -> Address {
        Address(solana_address::Address::from_str_const(TOKEN_PROGRAM).to_bytes())
    }

    fn assertions(accounts: &[GuardedAccount<'_>], rent_payer: &Address) -> Result<Assertions, GuardError> {
        let documents = spl_transfer();
        let payers = Payers { fee: &Address(PAYER), rent: rent_payer };
        let recipe = Recipe::parse(&documents.interface, &documents.implementation, &documents.intent, payers).unwrap();
        let memory = Memory { address: Address([9; 32]), id: 0, bump: 255 };
        let signers = [Address(PAYER), Address(FROM)];

        Guard { recipe: &recipe, outputs: &[], accounts, rent_cap: 2_039_280, memory, signers: &signers }.assertions()
    }

    #[test]
    fn guards_the_sender_token_account_with_the_amount() {
        let source = token_account(FROM, 500);
        let destination = token_account(TO, 7);
        let accounts = [
            GuardedAccount { address: Address([4; 32]), owner: token_program(), lamports: 1, data: &source },
            GuardedAccount { address: Address([8; 32]), owner: token_program(), lamports: 1, data: &destination },
            GuardedAccount { address: Address(PAYER), owner: Address::default(), lamports: 10, data: &[] },
        ];

        let built = assertions(&accounts, &Address(PAYER)).unwrap();

        assert_eq!(built.snapshots.len(), 2);
        // The outflow, three checks of rule 3 on the owner, the delegate, and the close authority,
        // the inflow to the recipient's token account, the payer's lamports, and the payer's frame.
        assert_eq!(built.checks.len(), 7);
        let frame = [&[6u8, 0, 2, 3, 0, 0, 1][..], &0u64.to_le_bytes(), &[0]].concat();
        assert!(built
            .checks
            .iter()
            .any(|check| check.data() == frame && check.accounts()[0].address == Address(PAYER)));
        // The source's snapshot reads the owner through the close authority, bytes 32 to 165.
        assert!(built.snapshots.iter().any(|snapshot| snapshot.data() == [0, 0, 255, 0, 0, 32, 0, 133, 0]));
        assert_eq!(
            built.checks[0].data(),
            [&[4u8, 0, 1, 32, 64, 6][..], &(-100_000_000i128).to_le_bytes(), &[4]].concat()
        );
        assert!(built.checks.iter().any(|check| check.data() == [1, 0, 255]));
        let gains_the_amount = |check: &LighthouseInstruction| {
            check.data().windows(16).any(|bytes| bytes == 100_000_000i128.to_le_bytes())
        };
        assert!(built.checks.iter().any(gains_the_amount), "a check bounds the recipient's gain from below");
        assert!(built.checks.iter().all(|check| !check.accounts().is_empty()));
        assert_eq!(LIGHTHOUSE_PROGRAM, built.snapshots[0].accounts()[0].address);
    }

    /// The sender pays the rent, so its lamports may fall by the rent cap and no more.
    #[test]
    fn a_sender_that_pays_the_rent_may_spend_the_rent_cap() {
        let source = token_account(FROM, 500);
        let destination = token_account(TO, 7);
        let accounts = [
            GuardedAccount { address: Address(FROM), owner: Address::default(), lamports: 10, data: &[] },
            GuardedAccount { address: Address([4; 32]), owner: token_program(), lamports: 1, data: &source },
            GuardedAccount { address: Address([8; 32]), owner: token_program(), lamports: 1, data: &destination },
        ];

        let built = assertions(&accounts, &Address(FROM)).unwrap();

        assert_eq!(built.snapshots.len(), 3);
        assert_eq!(built.checks[0].data(), [&[4u8, 0, 0, 0, 0][..], &(-2_039_280i128).to_le_bytes(), &[4]].concat());
    }

    #[test]
    fn refuses_an_outflow_from_two_token_accounts() {
        let first = token_account(FROM, 500);
        let second = token_account(FROM, 7);
        let accounts = [
            GuardedAccount { address: Address([4; 32]), owner: token_program(), lamports: 1, data: &first },
            GuardedAccount { address: Address([5; 32]), owner: token_program(), lamports: 1, data: &second },
        ];

        assert_eq!(assertions(&accounts, &Address(PAYER)), Err(GuardError::SeveralAccounts));
    }

    fn holds(before: &[GuardedAccount<'_>], after: &[GuardedAccount<'_>]) -> Result<(), GuardError> {
        let documents = spl_transfer();
        let payers = Payers { fee: &Address(PAYER), rent: &Address(PAYER) };
        let recipe = Recipe::parse(&documents.interface, &documents.implementation, &documents.intent, payers).unwrap();
        let memory = Memory { address: Address([0; 32]), id: 0, bump: 0 };
        let signers = [Address(PAYER)];

        Guard { recipe: &recipe, outputs: &[], accounts: before, rent_cap: 2_039_280, memory, signers: &signers }
            .holds(after)
    }

    /// The payer signs, so the span can neither assign it to another program nor allocate it (F3).
    #[test]
    fn a_signer_keeps_its_owner_and_its_data_length() {
        let source = token_account(FROM, 300_000_000);
        let source_after = token_account(FROM, 200_000_000);
        let destination = token_account(TO, 7);
        let destination_after = token_account(TO, 100_000_007);
        let token = |address: [u8; 32], data| GuardedAccount {
            address: Address(address),
            owner: token_program(),
            lamports: 1,
            data,
        };
        let payer = |owner: Address, data| GuardedAccount { address: Address(PAYER), owner, lamports: 10, data };
        let before = [token([4; 32], &source), token([8; 32], &destination), payer(Address::default(), &[])];
        let after = |payer_after| [token([4; 32], &source_after), token([8; 32], &destination_after), payer_after];

        assert_eq!(holds(&before, &after(payer(Address::default(), &[]))), Ok(()));
        assert_eq!(holds(&before, &after(payer(Address([5; 32]), &[]))), Err(GuardError::Violated));
        assert_eq!(holds(&before, &after(payer(Address::default(), &[0; 8]))), Err(GuardError::Violated));
    }

    /// The sender is a signer input, so rule 3 keeps the authority of the mint that it controls,
    /// while the supply may change (F3).
    #[test]
    fn a_signers_mint_authority_does_not_change() {
        let source = token_account(FROM, 300_000_000);
        let source_after = token_account(FROM, 200_000_000);
        let destination = token_account(TO, 7);
        let destination_after = token_account(TO, 100_000_007);
        let mint = |authority: [u8; 32], supply: u64| {
            [&[1u8, 0, 0, 0][..], &authority, &supply.to_le_bytes(), &[6, 1], &[0; 36]].concat()
        };
        let (held, minted, taken) = (mint(FROM, 5), mint(FROM, 9), mint([5; 32], 5));
        let token = |address: [u8; 32], data| GuardedAccount {
            address: Address(address),
            owner: token_program(),
            lamports: 1,
            data,
        };
        let payer = GuardedAccount { address: Address(PAYER), owner: Address::default(), lamports: 10, data: &[] };
        let before = [token([4; 32], &source), token([8; 32], &destination), token([3; 32], &held), payer];
        let after = |mint_after| {
            [token([4; 32], &source_after), token([8; 32], &destination_after), token([3; 32], mint_after), payer]
        };

        assert_eq!(holds(&before, &after(&minted)), Ok(()));
        assert_eq!(holds(&before, &after(&taken)), Err(GuardError::Violated));

        let built = assertions(&before, &Address(PAYER)).unwrap();
        let keeps_the_authority = |check: &LighthouseInstruction| {
            check.accounts().get(1).is_some_and(|meta| meta.address == Address([3; 32]))
        };
        assert_eq!(built.checks.iter().filter(|check| keeps_the_authority(check)).count(), 2);
    }

    fn transfer(source_after: u64, destination_after: u64, source_owner_after: [u8; 32]) -> Result<(), GuardError> {
        let source = token_account(FROM, 300_000_000);
        let destination = token_account(TO, 7);
        let source_after = [&MINT[..], &source_owner_after, &source_after.to_le_bytes(), &[0; 165 - 72]].concat();
        let destination_after = token_account(TO, destination_after);
        let account = |address: [u8; 32], data| GuardedAccount {
            address: Address(address),
            owner: token_program(),
            lamports: 1,
            data,
        };
        let payer =
            |lamports| GuardedAccount { address: Address(PAYER), owner: Address::default(), lamports, data: &[] };

        holds(
            &[account([4; 32], &source), account([8; 32], &destination), payer(10)],
            &[account([4; 32], &source_after), account([8; 32], &destination_after), payer(10)],
        )
    }

    #[test]
    fn the_guards_hold_for_the_transfer_that_the_intent_states() {
        assert_eq!(transfer(200_000_000, 100_000_007, FROM), Ok(()));
    }

    #[test]
    fn the_guards_refuse_a_larger_outflow_a_smaller_inflow_and_a_new_owner() {
        assert_eq!(transfer(199_999_999, 100_000_008, FROM), Err(GuardError::Violated));
        assert_eq!(transfer(200_000_000, 100_000_006, FROM), Err(GuardError::Violated));
        assert_eq!(transfer(200_000_000, 100_000_007, TO), Err(GuardError::Violated));
    }
}
