//! SDP's ring program for Privacy Rings, as a spike (`DESIGN.md`, 4.17, and
//! `packages/sdp-intents/specs/private-earn-spike.md`). It runs any registry implementation for a
//! shielded owner, as one buffer PDA that holds the program's float.
//!
//! `execute` passes the owner's spend to the pool's `ring_transact`, then runs an inner intent as
//! the buffer. The spend's withdrawal pays the buffer, and its deposit pays a new note of the
//! owner from the buffer, such as a note of the vault's shares. The registry's `check_intent` and
//! `check_intent_after` check the inner intent, and no token account of the buffer may end the call
//! lower. A user's position is a note, so the program keeps no state for any owner.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

use anchor_lang::prelude::*;

mod buffer;
mod cpi;
mod error;
mod execute;
mod pool;
#[cfg(feature = "private")]
mod private;
mod reader;
mod ring;

pub use buffer::BUFFER_SEED;
pub use error::PrivateEarnError;
pub use execute::*;
#[cfg(feature = "private")]
pub use private::*;
pub use ring::*;

declare_id!("7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t");

/// The seed of the ring's config, which the pool fixes for every ring program.
pub const RING_AUTH_SEED: &[u8] = b"ring_auth";

// Anchor's `#[program]` reads no `#[cfg]` on one handler, so each build has its own module, and the
// public handlers appear in both.
#[cfg(not(feature = "private"))]
#[program]
pub mod private_earn {
    use super::*;

    pub fn init_ring(ctx: &mut Context<InitRing>) -> Result<()> {
        let bump = ctx.bumps.ring_config;

        ctx.accounts.create(bump)
    }

    /// `check` is the data of the registry's `check_intent` for the inner intent.
    pub fn execute(ctx: &mut Context<Execute>, pool_accounts: u8, spend: &[u8], check: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let args = ExecuteArgs { pool_accounts, spend, check };

        ctx.accounts.execute(&args, &remaining, &ctx.bumps)
    }
}

#[cfg(feature = "private")]
#[program]
pub mod private_earn {
    use super::*;

    pub fn init_ring(ctx: &mut Context<InitRing>) -> Result<()> {
        let bump = ctx.bumps.ring_config;

        ctx.accounts.create(bump)
    }

    /// `check` is the data of the registry's `check_intent` for the inner intent.
    pub fn execute(ctx: &mut Context<Execute>, pool_accounts: u8, spend: &[u8], check: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let args = ExecuteArgs { pool_accounts, spend, check };

        ctx.accounts.execute(&args, &remaining, &ctx.bumps)
    }

    pub fn init_users(ctx: &mut Context<InitUsers>) -> Result<()> {
        ctx.accounts.init()
    }

    /// Adds a bunker owner to the user tree. `proof` is the registration's proof of `leaf`.
    pub fn register(ctx: &mut Context<Register>, leaf: [u8; 32], proof: &[u8]) -> Result<()> {
        ctx.accounts.register(leaf, proof)
    }

    /// `private` is the spend's proof, the user tree's root, and the recovery records. `recent` is
    /// the slot that the text names.
    pub fn shield_private(ctx: &mut Context<ShieldPrivate>, spend: &[u8], private: &[u8], recent: u64) -> Result<()> {
        let remaining = ctx.remaining_accounts();

        ctx.accounts.shield(spend, private, recent, &remaining, &ctx.bumps)
    }

    /// A transfer to another owner of the pool. `private` is the spend's proof, the user tree's
    /// root, and the recovery records. `recent` is the slot that the text names.
    pub fn transfer_private(
        ctx: &mut Context<TransferPrivate>,
        spend: &[u8],
        private: &[u8],
        recent: u64,
    ) -> Result<()> {
        let remaining = ctx.remaining_accounts();

        ctx.accounts.transfer(spend, private, recent, &remaining, &ctx.bumps)
    }

    /// `check` is the data of the registry's `check_intent_message`, and `private` is the spend's
    /// proof, the user tree's root, and the recovery records. `recent` is the slot that the text names.
    pub fn execute_private(
        ctx: &mut Context<ExecutePrivate>,
        pool_accounts: u8,
        spend: &[u8],
        check: &[u8],
        private: &[u8],
        recent: u64,
    ) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let args = ExecutePrivateArgs { pool_accounts, spend, check, private, recent };

        ctx.accounts.execute_private(&args, &remaining, &ctx.bumps)
    }
}
