//! The text that a bunker's owner signs (`programs/bunker`): the intent's part of the message that
//! the registry renders, then what the bunker adds so that a text runs once and expires. The bunker
//! program, the ring program, and each client build the same text from these functions.

#![no_std]

extern crate alloc;

use alloc::format;
use alloc::string::String;

use sdp_intents_render::{base58, utc_time};
use sdp_intents_spec::Address;

/// `CED9qi4E1YkNpozk6bLnBiVYVNtwwJfXLqD7rN2EGTfe`, the bunker program (`programs/bunker`).
pub const BUNKER_PROGRAM: Address = Address([
    166, 210, 216, 244, 146, 20, 249, 71, 123, 221, 154, 140, 95, 17, 187, 58, 101, 231, 34, 241, 185, 80, 2, 193, 241,
    41, 19, 41, 150, 198, 225, 241,
]);
/// The seed of a bunker's vault, before the owner.
pub const BUNKER_VAULT_SEED: &[u8] = b"vault";

/// A slot that the SlotHashes sysvar holds, and its hash. A bunker's text names one, and the
/// bunker runs the text only while the sysvar still holds that slot, about 512 slots. Nobody knows
/// a slot's hash before the slot, so a signed text cannot outlive that window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecentSlot {
    pub slot: u64,
    pub hash: [u8; 32],
}

impl RecentSlot {
    /// The newest slot that the SlotHashes sysvar's data holds: the entries come newest first,
    /// after a `u64` count. A text that names it stays valid for the longest time.
    pub fn newest(slot_hashes_data: &[u8]) -> Option<Self> {
        let (slot, hash) = slot_hashes_data.get(8..48)?.split_first_chunk::<8>()?;

        Some(Self { slot: u64::from_le_bytes(*slot), hash: *hash.first_chunk::<32>()? })
    }
}

/// The base58 characters of a recent slot's hash that a bunker's text names.
pub const RECENT_HASH_CHARS: usize = 12;

/// What a bunker adds after the intent's part of the text that its owner signs:
/// ` || bunker on <cluster> | nonce <nonce> | expires <UTC time> | after slot <slot> <hash>`.
pub fn bunker_suffix(cluster: &str, nonce: u64, expires_at: u64, recent: &RecentSlot) -> String {
    format!(
        " || bunker on {cluster} | nonce {nonce} | expires {} | after slot {}",
        utc_time(expires_at),
        recent_text(recent)
    )
}

/// `<slot> <the first characters of its hash>`.
fn recent_text(recent: &RecentSlot) -> String {
    let hash = base58(&Address(recent.hash));

    format!("{} {}", recent.slot, hash.get(..RECENT_HASH_CHARS).unwrap_or(&hash))
}

/// What a private spend of a bunker adds after its text: ` || bunker private on <cluster> |
/// expires <UTC time> | after slot <slot> <hash>`. The spend's nullifiers make it run once, so it
/// names no nonce.
pub fn bunker_private_suffix(cluster: &str, expires_at: u64, recent: &RecentSlot) -> String {
    format!(" || bunker private on {cluster} | expires {} | after slot {}", utc_time(expires_at), recent_text(recent))
}

/// A transfer's private values: the amount in base units, and the mint.
pub struct TransferValues<'a> {
    pub amount: u64,
    pub mint: &'a Address,
}

/// The text of a bunker owner's private transfer: `send <amount> base units of <mint> to
/// <recipient> privately`, then the private suffix. The amount takes 20 characters and the mint 44,
/// each right-aligned with spaces, so that the text's first 88 bytes have one layout. The ring
/// program cannot see the values, and renders each one as `*`. The circuit proves that the owner
/// signed the values that the recipient's note holds.
pub fn bunker_transfer_text(
    values: Option<TransferValues<'_>>,
    recipient: &Address,
    cluster: &str,
    expires_at: u64,
    recent: &RecentSlot,
) -> String {
    let (amount, mint) = match values {
        Some(values) => (format!("{:>20}", values.amount), format!("{:>44}", base58(values.mint))),
        None => ("*".repeat(20), "*".repeat(44)),
    };

    format!(
        "send {amount} base units of {mint} to {} privately{}",
        base58(recipient),
        bunker_private_suffix(cluster, expires_at, recent)
    )
}

/// What a private call of a bunker owner through the ring program's float adds after the intent's
/// text. The float keeps what the wallet's rounding leaves, at most one grid step of each token.
pub const BUNKER_FLOAT_NOTE: &str = " || rounding leaves at most 0.01 of each token to the float";
