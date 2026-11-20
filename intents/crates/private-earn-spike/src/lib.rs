//! The client side of the private Earn spike (`packages/sdp-intents/specs/private-earn-spike.md`):
//! the ring program's instructions, a ring spend, an inner intent planned by the SDP planner, and a
//! surfnet's RPC. The test in `tests/surfnet.rs` drives them.

pub mod bunker;
pub mod inner;
pub mod program;
pub mod ring;
pub mod surfnet;

pub use surfnet::Rpc;

pub(crate) fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
