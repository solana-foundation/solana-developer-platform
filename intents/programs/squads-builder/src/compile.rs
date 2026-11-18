//! Squads' compact message of a proposal's instructions: the counts of signers, writable signers,
//! and writable non-signers, the keys in that order, each instruction with a one-byte account count
//! and a two-byte data length, and no lookup tables. Each key takes the union of its roles, as the
//! message form does.

use alloc::vec::Vec;

use sdp_intents_engine::MessageInstruction;
use sdp_intents_spec::{AccountRole, Address};

use crate::refusal::Refusal;

/// One instruction that the engine built, held whole for the compile.
pub struct BuiltInstruction {
    pub(crate) program: Address,
    pub(crate) accounts: Vec<(Address, AccountRole)>,
    pub(crate) data: Vec<u8>,
}

impl MessageInstruction for BuiltInstruction {
    fn program(&self) -> Address {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        self.accounts.get(index).copied()
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}

/// A key of the message and the union of its roles. A program is a readonly key.
struct Key {
    address: Address,
    role: AccountRole,
}

/// The compact message of `instructions`. Every signer must be `vault`, the only account that the
/// multisig signs for.
pub fn compile(instructions: &[BuiltInstruction], vault: &Address) -> Result<Vec<u8>, Refusal> {
    let named = instructions.iter().flat_map(|instruction| {
        instruction.accounts.iter().copied().chain([(instruction.program, AccountRole::Readonly)])
    });
    let mut keys = named.fold(Vec::<Key>::new(), |mut keys, (address, role)| {
        match keys.iter_mut().find(|key| key.address == address) {
            Some(key) => {
                key.role = AccountRole::new(key.role.writable() || role.writable(), key.role.signer() || role.signer())
            }
            None => keys.push(Key { address, role }),
        }

        keys
    });

    if keys.iter().any(|key| key.role.signer() && key.address != *vault) {
        return Err(Refusal::NotVaultSigner);
    }

    keys.sort_by_key(|key| match (key.role.signer(), key.role.writable()) {
        (true, true) => 0,
        (true, false) => 1,
        (false, true) => 2,
        (false, false) => 3,
    });

    let count = |predicate: fn(&Key) -> bool| u8::try_from(keys.iter().filter(|key| predicate(key)).count());
    let header = [
        count(|key| key.role.signer()).map_err(|_| Refusal::TooLarge)?,
        count(|key| key.role.signer() && key.role.writable()).map_err(|_| Refusal::TooLarge)?,
        count(|key| !key.role.signer() && key.role.writable()).map_err(|_| Refusal::TooLarge)?,
    ];
    let index = |address: &Address| {
        keys.iter().position(|key| key.address == *address).and_then(|position| u8::try_from(position).ok())
    };

    let mut message = header.to_vec();
    message.push(u8::try_from(keys.len()).map_err(|_| Refusal::TooLarge)?);
    keys.iter().for_each(|key| message.extend_from_slice(&key.address.0));
    message.push(u8::try_from(instructions.len()).map_err(|_| Refusal::TooLarge)?);

    for instruction in instructions {
        message.push(index(&instruction.program).ok_or(Refusal::TooLarge)?);
        message.push(u8::try_from(instruction.accounts.len()).map_err(|_| Refusal::TooLarge)?);

        for (address, _) in &instruction.accounts {
            message.push(index(address).ok_or(Refusal::TooLarge)?);
        }

        let data_len = u16::try_from(instruction.data.len()).map_err(|_| Refusal::TooLarge)?;
        message.extend_from_slice(&data_len.to_le_bytes());
        message.extend_from_slice(&instruction.data);
    }

    message.push(0);

    Ok(message)
}
