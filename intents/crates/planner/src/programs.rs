//! The programs and sysvars that the planner names by address.

pub use sdp_intents_engine::token::{TOKEN_2022_PROGRAM, TOKEN_PROGRAM};
pub use sdp_intents_engine::ASSOCIATED_TOKEN_PROGRAM;
use sdp_intents_spec::Address;

/// `SysvarC1ock11111111111111111111111111111111`.
pub(crate) const CLOCK_SYSVAR: Address = Address([
    6, 167, 213, 23, 24, 199, 116, 201, 40, 86, 99, 152, 105, 29, 94, 182, 139, 94, 184, 163, 155, 75, 109, 92, 115,
    85, 91, 33, 0, 0, 0, 0,
]);
/// The offset of `unix_timestamp` in the Clock sysvar's data, after the slot, the epoch start
/// timestamp, the epoch, and the leader schedule epoch.
pub(crate) const CLOCK_UNIX_TIMESTAMP: usize = 32;
