//! Squads v4's compact transaction message, which a vault transaction stores: the counts of
//! signers, writable signers, and writable non-signers, then the keys in that order, then each
//! instruction. Each list has a one-byte length, the instruction data has a two-byte length, and the
//! message ends with an empty list of lookup tables. Each key takes the union of its roles, as the
//! message form does.
//!
//! The squads builder compiles the message onchain, and `sdp-intents-squads` compiles it for the
//! transactions that SDP sends, so the two cannot write different bytes.
//!
//! A stored message can also load keys from address lookup tables, as a v0 message does.
//! [`ResolvedKeys`] is the one owner of the two orders of loaded keys. The account index order of a
//! v0 message and of a stored message is the static keys, then every table's writable keys, then
//! every table's readonly keys. Squads' `vault_transaction_execute` takes the accounts in another
//! order: each table's writable keys, then its readonly keys, table by table. The squads builder and
//! `sdp-intents-message` read loaded keys only through it.

use alloc::vec;
use alloc::vec::Vec;

use sdp_intents_spec::{AccountRole, Address};

use crate::MessageInstruction;

/// A key of the message. A program is a readonly key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MessageKey {
    pub address: Address,
    pub role: AccountRole,
}

/// The keys in the order that Squads requires, and the message bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SquadsMessage {
    pub keys: Vec<MessageKey>,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SquadsMessageError {
    /// A key other than the vault or an ephemeral signer is a signer. The multisig signs only for
    /// those.
    NotMultisigSigner,
    /// A count or an index of keys does not fit a byte.
    TooManyAccounts,
    TooManyInstructions,
    /// The data of an instruction does not fit a two-byte length.
    DataTooLong,
}

/// One address table lookup of a message: the table's addresses, and the indexes of the keys that
/// it loads writable and readonly.
#[derive(Clone, Copy, Debug)]
pub struct TableLookup<'a> {
    pub addresses: &'a [Address],
    pub writable: &'a [u8],
    pub readonly: &'a [u8],
}

/// A lookup names an index past the end of its table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MissingTableKey {
    pub lookup: usize,
    pub index: u8,
}

/// The keys of a message by account index, and how many keys each table loads. A loaded key is
/// never a signer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedKeys {
    keys: Vec<MessageKey>,
    statics: usize,
    loaded: Vec<LoadedCounts>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LoadedCounts {
    writable: usize,
    readonly: usize,
}

impl ResolvedKeys {
    pub fn resolve(
        statics: impl IntoIterator<Item = MessageKey>,
        lookups: &[TableLookup<'_>],
    ) -> Result<Self, MissingTableKey> {
        let statics: Vec<MessageKey> = statics.into_iter().collect();
        let static_count = statics.len();
        let writable = loaded(lookups, AccountRole::Writable, |lookup| lookup.writable);
        let readonly = loaded(lookups, AccountRole::Readonly, |lookup| lookup.readonly);
        let keys = statics.into_iter().map(Ok).chain(writable).chain(readonly).collect::<Result<_, _>>()?;
        let loaded = lookups
            .iter()
            .map(|lookup| LoadedCounts { writable: lookup.writable.len(), readonly: lookup.readonly.len() })
            .collect();

        Ok(Self { keys, statics: static_count, loaded })
    }

    /// The keys in the order that Squads' `vault_transaction_execute` takes them: the static keys,
    /// then each table's writable keys and its readonly keys.
    pub fn squads_execute_order(&self) -> impl Iterator<Item = MessageKey> + '_ {
        let writable_total = self.loaded.iter().fold(0, |total: usize, counts| total.saturating_add(counts.writable));
        let start = (self.statics, self.statics.saturating_add(writable_total));
        let tables = self.loaded.iter().scan(start, |(writable_at, readonly_at), counts| {
            let writable = *writable_at..writable_at.saturating_add(counts.writable);
            let readonly = *readonly_at..readonly_at.saturating_add(counts.readonly);
            *writable_at = writable.end;
            *readonly_at = readonly.end;

            Some(writable.chain(readonly))
        });

        (0..self.statics).chain(tables.flatten()).filter_map(|index| self.keys.get(index).copied())
    }

    /// The key at account index `index`.
    pub fn get(&self, index: u8) -> Option<MessageKey> {
        self.keys.get(usize::from(index)).copied()
    }

    /// Every key, in account index order.
    pub fn keys(&self) -> &[MessageKey] {
        &self.keys
    }
}

fn loaded<'l>(
    lookups: &'l [TableLookup<'l>],
    role: AccountRole,
    indexes: fn(&TableLookup<'l>) -> &'l [u8],
) -> impl Iterator<Item = Result<MessageKey, MissingTableKey>> + 'l {
    lookups.iter().enumerate().flat_map(move |(lookup_index, lookup)| {
        indexes(lookup).iter().map(move |index| {
            let address = lookup.addresses.get(usize::from(*index)).copied();

            address
                .map(|address| MessageKey { address, role })
                .ok_or(MissingTableKey { lookup: lookup_index, index: *index })
        })
    })
}

/// The compact message of `instructions`. Every signer must be one of `signers`: the vault and the
/// transaction's ephemeral signers.
pub fn squads_message<I: MessageInstruction>(
    instructions: &[I],
    signers: &[Address],
) -> Result<SquadsMessage, SquadsMessageError> {
    let keys = message_keys(instructions);

    if keys.iter().any(|key| key.role.signer() && !signers.contains(&key.address)) {
        return Err(SquadsMessageError::NotMultisigSigner);
    }

    let bytes = encode(&keys, instructions)?;

    Ok(SquadsMessage { keys, bytes })
}

/// Writable signers, readonly signers, writable non-signers, then readonly non-signers. The sort is
/// stable, so each group keeps the order in which the instructions first name its keys.
fn message_keys<I: MessageInstruction>(instructions: &[I]) -> Vec<MessageKey> {
    let named = instructions
        .iter()
        .flat_map(|instruction| accounts(instruction).chain([(instruction.program(), AccountRole::Readonly)]));
    let mut keys = named.fold(Vec::<MessageKey>::new(), |mut keys, (address, role)| {
        match keys.iter_mut().find(|key| key.address == address) {
            Some(key) => key.role = key.role.union(role),
            None => keys.push(MessageKey { address, role }),
        }

        keys
    });

    keys.sort_by_key(|key| match (key.role.signer(), key.role.writable()) {
        (true, true) => 0,
        (true, false) => 1,
        (false, true) => 2,
        (false, false) => 3,
    });

    keys
}

fn encode<I: MessageInstruction>(keys: &[MessageKey], instructions: &[I]) -> Result<Vec<u8>, SquadsMessageError> {
    let count = |predicate: fn(&MessageKey) -> bool| byte(keys.iter().filter(|key| predicate(key)).count());
    let index = |address: Address| {
        keys.iter().position(|key| key.address == address).ok_or(SquadsMessageError::TooManyAccounts).and_then(byte)
    };

    let mut message = vec![
        count(|key| key.role.signer())?,
        count(|key| key.role.signer() && key.role.writable())?,
        count(|key| !key.role.signer() && key.role.writable())?,
        byte(keys.len())?,
    ];
    keys.iter().for_each(|key| message.extend_from_slice(&key.address.0));
    message.push(u8::try_from(instructions.len()).map_err(|_| SquadsMessageError::TooManyInstructions)?);

    for instruction in instructions {
        message.push(index(instruction.program())?);
        message.push(byte(instruction.account_count())?);

        for (address, _) in accounts(instruction) {
            message.push(index(address)?);
        }

        let data_len = u16::try_from(instruction.data().len()).map_err(|_| SquadsMessageError::DataTooLong)?;
        message.extend_from_slice(&data_len.to_le_bytes());
        message.extend_from_slice(instruction.data());
    }

    message.push(0);

    Ok(message)
}

fn accounts<I: MessageInstruction>(instruction: &I) -> impl Iterator<Item = (Address, AccountRole)> + '_ {
    (0..instruction.account_count()).filter_map(|index| instruction.account(index))
}

fn byte(count: usize) -> Result<u8, SquadsMessageError> {
    u8::try_from(count).map_err(|_| SquadsMessageError::TooManyAccounts)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Call {
        program: Address,
        accounts: Vec<(Address, AccountRole)>,
        data: Vec<u8>,
    }

    impl MessageInstruction for Call {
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

    #[test]
    fn orders_the_keys_by_role_and_indexes_each_instruction() {
        let [vault, program, readonly, writable] = [1, 2, 3, 4].map(|byte| Address([byte; 32]));
        let call = Call {
            program,
            accounts: vec![
                (readonly, AccountRole::Readonly),
                (vault, AccountRole::WritableSigner),
                (writable, AccountRole::Writable),
            ],
            data: vec![7, 8],
        };

        let message = squads_message(&[call], &[vault]).unwrap();
        let addresses: Vec<Address> = message.keys.iter().map(|key| key.address).collect();
        let keys: Vec<u8> = addresses.iter().flat_map(|address| address.0).collect();
        let tail = [1, 3, 3, 2, 0, 1, 2, 0, 7, 8, 0];

        assert_eq!(addresses, [vault, writable, readonly, program]);
        assert_eq!(message.bytes, [&[1, 1, 1, 4][..], &keys, &tail].concat());
    }

    /// In account index order every table's writable keys come before any table's readonly key. A
    /// Squads execution takes them table by table.
    #[test]
    fn resolves_loaded_keys_in_index_order_and_in_squads_execute_order() {
        let [vault, first_readonly, second_writable, missing] = [1, 2, 3, 4].map(|byte| Address([byte; 32]));
        let vault_key = MessageKey { address: vault, role: AccountRole::WritableSigner };
        let first = [first_readonly];
        let second = [second_writable];
        let lookups = [
            TableLookup { addresses: &first, writable: &[], readonly: &[0] },
            TableLookup { addresses: &second, writable: &[0], readonly: &[] },
        ];

        let resolved = ResolvedKeys::resolve([vault_key], &lookups).unwrap();

        assert_eq!(
            resolved.keys(),
            [
                vault_key,
                MessageKey { address: second_writable, role: AccountRole::Writable },
                MessageKey { address: first_readonly, role: AccountRole::Readonly },
            ]
        );
        assert_eq!(resolved.get(1).map(|key| key.address), Some(second_writable));

        let execute_order: Vec<Address> = resolved.squads_execute_order().map(|key| key.address).collect();
        assert_eq!(execute_order, [vault, first_readonly, second_writable]);

        let past_end = [TableLookup { addresses: &[missing], writable: &[1], readonly: &[] }];
        assert_eq!(ResolvedKeys::resolve([vault_key], &past_end), Err(MissingTableKey { lookup: 0, index: 1 }));
    }

    #[test]
    fn refuses_a_signer_other_than_the_vault() {
        let [vault, other] = [1, 2].map(|byte| Address([byte; 32]));
        let call =
            Call { program: Address([9; 32]), accounts: vec![(other, AccountRole::ReadonlySigner)], data: Vec::new() };

        assert_eq!(squads_message(&[call], &[vault]), Err(SquadsMessageError::NotMultisigSigner));
    }
}
