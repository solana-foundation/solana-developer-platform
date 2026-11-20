//! The limits of DESIGN.md 4.9 that `publish` checks, beyond what `parse` checks.
//! `sdp_intents_spec::limits` owns them, so the compiler checks the same ones. The 10,000-byte
//! document limit bounds the seed, segment, and pool tables, which the views do not expose whole.

use anchor_lang::prelude::*;
use sdp_intents_spec::limits::LimitError;
use sdp_intents_spec::{Circuit, Implementation, Interface};

use crate::error::RegistryError;

pub fn check_interface(interface: &Interface<'_>) -> Result<()> {
    within(sdp_intents_spec::limits::check_interface(interface))
}

pub fn check_implementation(implementation: &Implementation<'_>) -> Result<()> {
    within(sdp_intents_spec::limits::check_implementation(implementation))
}

pub fn check_circuit(circuit: &Circuit<'_>) -> Result<()> {
    within(sdp_intents_spec::limits::check_circuit(circuit))
}

fn within(checked: core::result::Result<(), LimitError>) -> Result<()> {
    require!(checked.is_ok(), RegistryError::BadDocument);

    Ok(())
}
