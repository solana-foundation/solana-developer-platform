//! The builder of `solana.org/bpf-upgrade` (`instructions/build_upgrade_v1.rs`) and
//! `solana.org/program-metadata-idl` (`instructions/build_set_idl_v1.rs`).

use anchor_lang::prelude::*;

extern crate alloc;

mod instructions;
mod loader;
mod refusal;

pub use instructions::*;
pub use refusal::Refusal;

declare_id!("Ecgr4K3WxTw2DCXZ592LjkHTS9vuU2vVqW4QNEoeMSwq");

#[program]
pub mod program_builder {
    use super::*;

    pub fn build_upgrade_v1(ctx: &mut Context<BuildUpgradeV1>, bumps: &[u8]) -> Result<()> {
        instructions::build_upgrade_v1::handler(ctx, bumps)
    }

    pub fn build_set_idl_v1(ctx: &mut Context<BuildSetIdlV1>, bumps: &[u8]) -> Result<()> {
        instructions::build_set_idl_v1::handler(ctx, bumps)
    }
}

/// A byte string output in borsh: a `u32` length, then the bytes.
pub(crate) fn borsh_bytes(bytes: &[u8]) -> core::result::Result<alloc::vec::Vec<u8>, Refusal> {
    let len = u32::try_from(bytes.len()).map_err(|_| Refusal::NotUpgradeable)?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}
