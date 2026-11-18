//! Private spends of bunker owners (`DESIGN.md`, 4.17), behind the `private` feature. One shared
//! PDA owns the notes of every owner, so a spend shows only that a bunker owner spent. Each owner
//! registers once, with a proof that a user tree leaf holds the owner's key and the nullifier key of
//! the owner's own wallet signature. Then each spend carries a proof that a registered owner signed
//! the text that the program renders, and owns every note that the spend consumes and creates.
//!
//! The owner's wallet signs text only, and a page proves for it, so a page that lies cannot take or
//! lock the owner's notes: the circuit binds each note to the owner's registered keys, the program
//! binds each public leg to what the text says, and a transfer's note holds what the text names.

mod proof;
mod register;
mod shield;
mod spend;
mod transfer;
mod users;

pub use register::*;
pub use shield::*;
pub use spend::*;
pub use transfer::*;
pub use users::*;

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::slot_hash;
use sdp_intents_render::RecentSlot;

use crate::error::PrivateEarnError;

/// The seed of the PDA that owns every bunker owner's notes.
pub const OWNER_SEED: &[u8] = b"owner";

#[cfg(feature = "devnet")]
pub const CLUSTER: &str = "devnet";
#[cfg(all(feature = "testnet", not(feature = "devnet")))]
pub const CLUSTER: &str = "testnet";
#[cfg(not(any(feature = "devnet", feature = "testnet")))]
pub const CLUSTER: &str = "mainnet";

/// The slot that a spend's text names, which the SlotHashes sysvar must still hold
/// (`sdp_intents_inner_intent::slot_hash`).
pub(crate) fn recent_slot(sysvar: &AccountView, slot: u64) -> Result<RecentSlot> {
    let hash = slot_hash(sysvar, slot).map_err(ProgramError::from)?.ok_or(PrivateEarnError::StaleText)?;

    Ok(RecentSlot { slot, hash })
}
