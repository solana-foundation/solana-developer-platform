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
mod call;
mod cpi;
mod error;
mod instructions;
mod pool;
#[cfg(feature = "private")]
mod private;
mod reader;
#[cfg(feature = "private")]
mod state;

pub use buffer::BUFFER_SEED;
pub use call::{execute_hash, EXECUTE_ACTION};
pub use error::PrivateEarnError;
pub use instructions::*;
#[cfg(feature = "private")]
pub use private::{CLUSTER, OWNER_SEED};
#[cfg(feature = "private")]
pub use state::*;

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
        InitRing::handler(ctx)
    }

    pub fn execute(ctx: &mut Context<Execute>, args: ExecuteArgs<'_>) -> Result<()> {
        Execute::handler(ctx, &args)
    }
}

#[cfg(feature = "private")]
#[program]
pub mod private_earn {
    use super::*;

    pub fn init_ring(ctx: &mut Context<InitRing>) -> Result<()> {
        InitRing::handler(ctx)
    }

    pub fn execute(ctx: &mut Context<Execute>, args: ExecuteArgs<'_>) -> Result<()> {
        Execute::handler(ctx, &args)
    }

    pub fn init_users(ctx: &mut Context<InitUsers>) -> Result<()> {
        InitUsers::handler(ctx)
    }

    pub fn register(ctx: &mut Context<Register>, args: RegisterArgs<'_>) -> Result<()> {
        Register::handler(ctx, &args)
    }

    pub fn shield_private(ctx: &mut Context<ShieldPrivate>, args: ShieldPrivateArgs<'_>) -> Result<()> {
        ShieldPrivate::handler(ctx, &args)
    }

    pub fn transfer_private(ctx: &mut Context<TransferPrivate>, args: TransferPrivateArgs<'_>) -> Result<()> {
        TransferPrivate::handler(ctx, &args)
    }

    pub fn execute_private(ctx: &mut Context<ExecutePrivate>, args: ExecutePrivateArgs<'_>) -> Result<()> {
        ExecutePrivate::handler(ctx, &args)
    }
}
