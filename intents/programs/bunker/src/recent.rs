//! The recent slot that a signed text names (`sdp_intents_inner_intent::slot_hash`).

use anchor_lang::prelude::*;
use sdp_intents_bunker_text::RecentSlot;
use sdp_intents_inner_intent::slot_hash;

use crate::error::BunkerError;

pub(crate) fn recent_slot(sysvar: &AccountView, slot: u64) -> Result<RecentSlot> {
    let hash = slot_hash(sysvar, slot).map_err(ProgramError::from)?.ok_or(BunkerError::StaleText)?;

    Ok(RecentSlot { slot, hash })
}
