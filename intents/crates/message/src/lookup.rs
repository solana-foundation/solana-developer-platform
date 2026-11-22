use solana_message::v0::MessageAddressTableLookup;
use solana_message::{AddressLookupTableAccount, MessageHeader};

use sdp_intents_engine::TableLookup;
use sdp_intents_planner::json::base58;
use sdp_intents_planner::Account;
use sdp_intents_spec::{AccountRole, Address};

use crate::{solana_address, MessageError};
pub(crate) const LOOKUP_TABLE_PROGRAM: Address = Address([
    2, 119, 166, 175, 151, 51, 155, 122, 200, 141, 24, 146, 201, 4, 70, 245, 0, 2, 48, 146, 102, 246, 46, 83, 193, 24,
    36, 73, 130, 0, 0, 0,
]);
pub(crate) const LOOKUP_TABLE_HEADER_LEN: usize = 56;
pub(crate) const LOOKUP_TABLE_TAG: [u8; 4] = [1, 0, 0, 0];
/// The addresses that one lookup table holds, in order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LookupTable {
    pub address: Address,
    pub addresses: Vec<Address>,
}

impl LookupTable {
    /// The table at `address`, as `getMultipleAccounts` returned it.
    pub fn read(address: Address, account: Option<&Account>) -> Result<Self, MessageError> {
        let invalid = |reason: &str| MessageError::Decode(format!("the lookup table {} {reason}", base58(&address)));
        let account = account.ok_or_else(|| invalid("does not exist"))?;

        if account.owner != LOOKUP_TABLE_PROGRAM || account.data.get(..4) != Some(&LOOKUP_TABLE_TAG[..]) {
            return Err(invalid("is not an address lookup table"));
        }

        let stored = account.data.get(LOOKUP_TABLE_HEADER_LEN..).ok_or_else(|| invalid("is too short"))?;
        let (chunks, rest) = stored.as_chunks::<32>();

        if !rest.is_empty() {
            return Err(invalid("holds a partial address"));
        }

        Ok(Self { address, addresses: chunks.iter().copied().map(Address).collect() })
    }

    pub(crate) fn solana(&self) -> AddressLookupTableAccount {
        AddressLookupTableAccount {
            key: solana_address(self.address),
            addresses: self.addresses.iter().copied().map(solana_address).collect(),
        }
    }
}

/// The table that `lookup` names, from `tables`, with the indexes that it loads.
pub(crate) fn table_lookup<'t>(
    lookup: &'t MessageAddressTableLookup,
    tables: &'t [LookupTable],
) -> Result<TableLookup<'t>, MessageError> {
    let address = Address(lookup.account_key.to_bytes());
    let table = tables
        .iter()
        .find(|table| table.address == address)
        .ok_or_else(|| MessageError::Decode(format!("the lookup table {} was not fetched", base58(&address))))?;

    Ok(TableLookup {
        addresses: &table.addresses,
        writable: &lookup.writable_indexes,
        readonly: &lookup.readonly_indexes,
    })
}

/// The header gives each static key's role: the signers come first, writable before readonly, then
/// the other writable accounts, then the readonly ones.
pub(crate) fn static_role(header: &MessageHeader, keys: usize, index: usize) -> AccountRole {
    let signers = usize::from(header.num_required_signatures);
    let writable_signers = signers.saturating_sub(usize::from(header.num_readonly_signed_accounts));
    let writable_end = keys.saturating_sub(usize::from(header.num_readonly_unsigned_accounts));
    let writable = index < writable_signers || (index >= signers && index < writable_end);

    AccountRole::new(writable, index < signers)
}
