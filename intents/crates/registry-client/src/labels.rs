//! A labels list of the registry (`DESIGN.md`, 4.5): the address of a list, and the instructions that
//! change it. A user's book is the list of the empty name.

use sdp_intents_spec::labels::LABELS_SEED;
use sdp_intents_spec::Address;

use crate::addresses::find_program_address;
use crate::instructions::{borsh_bytes, instruction, readonly, signer, writable, writable_signer, SYSTEM_PROGRAM};
use crate::{name_hash, RegistryError, RegistryInstruction, REGISTRY_PROGRAM};

/// One entry of a list, as the instructions take it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelEntry {
    pub address: Address,
    pub label: String,
    pub kind: String,
}

/// The list `name` of `owner`: an organization account, or a user for the book of the empty name.
pub fn labels_address(owner: &Address, name: &str) -> Result<Address, RegistryError> {
    find_program_address(&[LABELS_SEED, &owner.0, &name_hash(name)], &REGISTRY_PROGRAM)
}

/// Adds `entries` to the list, or changes their labels, and creates the list first when it is
/// missing. `authority` is the owner, or the authority of the organization that owns the list.
pub fn add_labels(
    payer: &Address,
    authority: &Address,
    owner: &Address,
    name: &str,
    entries: &[LabelEntry],
) -> Result<RegistryInstruction, RegistryError> {
    let addresses: Vec<u8> = entries.iter().flat_map(|entry| entry.address.0).collect();
    let labels = strings(entries.iter().map(|entry| entry.label.as_str()))?;
    let kinds = strings(entries.iter().map(|entry| entry.kind.as_str()))?;
    let count = u32::try_from(entries.len()).map_err(|_| RegistryError::DocumentTooLarge)?.to_le_bytes();
    let accounts = vec![
        writable_signer(payer),
        signer(authority),
        readonly(owner),
        writable(&labels_address(owner, name)?),
        readonly(&SYSTEM_PROGRAM),
    ];

    Ok(instruction("add_labels", &[&name_hash(name), &count, &addresses, &labels, &kinds], accounts))
}

/// Takes `addresses` out of the list. Their rent goes to `recipient`.
pub fn remove_labels(
    recipient: &Address,
    authority: &Address,
    owner: &Address,
    name: &str,
    addresses: &[Address],
) -> Result<RegistryInstruction, RegistryError> {
    let count = u32::try_from(addresses.len()).map_err(|_| RegistryError::DocumentTooLarge)?.to_le_bytes();
    let bytes: Vec<u8> = addresses.iter().flat_map(|address| address.0).collect();
    let accounts =
        vec![writable(recipient), signer(authority), readonly(owner), writable(&labels_address(owner, name)?)];

    Ok(instruction("remove_labels", &[&name_hash(name), &count, &bytes], accounts))
}

/// A borsh `Vec<String>`: a `u32` count, then each string with its `u32` length.
fn strings<'a>(texts: impl ExactSizeIterator<Item = &'a str>) -> Result<Vec<u8>, RegistryError> {
    let count = u32::try_from(texts.len()).map_err(|_| RegistryError::DocumentTooLarge)?.to_le_bytes();
    let items = texts
        .map(|text| borsh_bytes(text.as_bytes()).ok_or(RegistryError::DocumentTooLarge))
        .collect::<Result<Vec<_>, _>>()?;

    Ok([vec![count.to_vec()], items].concat().concat())
}
