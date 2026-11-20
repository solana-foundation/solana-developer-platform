//! The text that a bunker's owner signs (`programs/bunker`): the intent's part of the message that
//! the registry renders, then what the bunker adds so that a text runs once and expires. The bunker
//! program, the ring program, and each client build the same text from these functions.

#![no_std]

extern crate alloc;

use alloc::format;
use alloc::string::{String, ToString};
use core::num::NonZeroU64;

use sdp_intents_render::{base58, utc_time, with_decimals};
use sdp_intents_spec::Address;

/// `CED9qi4E1YkNpozk6bLnBiVYVNtwwJfXLqD7rN2EGTfe`, the bunker program (`programs/bunker`).
pub const BUNKER_PROGRAM: Address = Address([
    166, 210, 216, 244, 146, 20, 249, 71, 123, 221, 154, 140, 95, 17, 187, 58, 101, 231, 34, 241, 185, 80, 2, 193, 241,
    41, 19, 41, 150, 198, 225, 241,
]);
/// `7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t`, the ring program with a bunker's private
/// instructions (`programs/private-earn`).
pub const PRIVATE_EARN_PROGRAM: Address = Address([
    91, 233, 221, 3, 15, 4, 180, 30, 60, 209, 35, 7, 56, 203, 215, 245, 35, 181, 198, 228, 254, 85, 78, 177, 19, 10,
    90, 144, 138, 134, 162, 219,
]);
/// The seed of a bunker's account, before the owner.
pub const BUNKER_SEED: &[u8] = b"bunker";
/// The seed of a bunker's vault, before the owner.
pub const BUNKER_VAULT_SEED: &[u8] = b"vault";
pub const BUNKER_WALLET_LOOKUP_SEED: &[u8] = b"wallet";

/// SHA-256 of `TSPP/derive/v1`, the application domain of the Privacy Rings derivation message.
const DERIVATION_DOMAIN: [u8; 32] = [
    0x1d, 0x32, 0xa8, 0x85, 0x33, 0xaf, 0x12, 0xd3, 0x5e, 0x5a, 0xc6, 0xfc, 0xe8, 0x17, 0xa4, 0xcb, 0x81, 0x0b, 0xcc,
    0x41, 0x15, 0x38, 0x6b, 0x14, 0xa7, 0x8e, 0x8b, 0x2e, 0xf0, 0x9d, 0x86, 0x4c,
];
const DERIVATION_PAYLOAD: &[u8] = b"TSPP/derive/v1";

/// The offchain message v0 that a private bunker's owner signs once to derive its keys
/// (`LocalKeys.fromDerivationSeed`): the signing domain, version 0, the application domain, format
/// 0, one signer, the signer's key, the length, and the payload.
pub fn derivation_message(owner: &Address) -> alloc::vec::Vec<u8> {
    let length = [DERIVATION_PAYLOAD.len().to_le_bytes()[0], 0];

    [&[0xff][..], b"solana offchain", &[0], &DERIVATION_DOMAIN, &[0, 1], &owner.0, &length, DERIVATION_PAYLOAD].concat()
}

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
    format!(" || bunker on {cluster} | nonce {nonce}{}", expiry_text(expires_at, recent))
}

/// An optional, exact payment from the vault to a relay. The system-program address names SOL;
/// every other asset is a token mint, and `amount` is always in base units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RelayFee {
    pub mint: Address,
    pub amount: NonZeroU64,
    pub recipient: Address,
}

/// The payment is outside the registry's intent, but inside the owner's signature. Token amounts
/// deliberately use base units and the full mint, so a relay cannot supply a false symbol or scale.
pub fn relay_fee_text(fee: &RelayFee) -> String {
    let amount = if fee.mint == Address([0; 32]) {
        format!("{} SOL", with_decimals(fee.amount.to_string(), Some(9)))
    } else {
        format!("{} base units of token {}", fee.amount, base58(&fee.mint))
    };

    format!(" | paying transaction fee of {amount} to relay {}", base58(&fee.recipient))
}

pub struct BunkerRent {
    pub payer: Address,
    pub max_lamports: u64,
}

pub fn bunker_rent_text(rent: &BunkerRent) -> String {
    format!(" | rent up to {} SOL from {}", with_decimals(rent.max_lamports.to_string(), Some(9)), base58(&rent.payer))
}

/// ` | expires <UTC time> | after slot <slot> <hash>`, which ends each bunker suffix.
fn expiry_text(expires_at: u64, recent: &RecentSlot) -> String {
    format!(" | expires {} | after slot {}", utc_time(expires_at), recent_text(recent))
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
    format!(" || bunker private on {cluster}{}", expiry_text(expires_at, recent))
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

/// What a private call through the ring program's float adds after the intent's text: the float's
/// note, then the private suffix.
pub fn bunker_execute_suffix(cluster: &str, expires_at: u64, recent: &RecentSlot) -> String {
    format!("{BUNKER_FLOAT_NOTE}{}", bunker_private_suffix(cluster, expires_at, recent))
}

/// A public deposit into a bunker owner's new note: the amount in base units, the mint's decimals,
/// the mint, and the account that pays.
pub struct ShieldValues<'a> {
    pub amount: u64,
    pub decimals: u8,
    pub mint: &'a Address,
    pub depositor: &'a Address,
}

/// The text of a bunker owner's shield: `shield <amount> of <mint> from <depositor>`, then the
/// private suffix.
pub fn bunker_shield_text(shield: &ShieldValues<'_>, cluster: &str, expires_at: u64, recent: &RecentSlot) -> String {
    format!(
        "shield {} of {} from {}{}",
        with_decimals(shield.amount.to_string(), Some(shield.decimals)),
        base58(shield.mint),
        base58(shield.depositor),
        bunker_private_suffix(cluster, expires_at, recent)
    )
}
