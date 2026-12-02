//! The `checks` output of a proposal and of a vote: what checks a vault transaction when it runs.

use alloc::string::String;

use sdp_intents_engine::NO_EXPIRY;
use sdp_intents_render::utc_time;

const CHECKED: &str = "the registry checks it again when it runs";
const NOT_CHECKED: &str = "nothing checks it when it runs";

/// The text of a transaction with stored checks. `expires_at` is the earliest expiry of its checks.
pub fn checked(expires_at: u64) -> String {
    match expires_at {
        NO_EXPIRY => String::from(CHECKED),
        expires_at => alloc::format!("{CHECKED}, and refuses it after {}", utc_time(expires_at)),
    }
}

pub fn not_checked() -> &'static str {
    NOT_CHECKED
}
