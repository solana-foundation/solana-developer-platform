//! The registry's builders of its own administration: approvals, heads, removals, deprecations,
//! authorities, the approval policy, and publishing. Each change names its documents by id, such as
//! `solana.org/bpf.program.upgrade@1.1.0`. A builder derives each account from the SHA-256 of that text, so
//! the id in the message is the document that the change touches.
//!
//! Every change but a publish takes only the authority as an account.

pub mod accounts;
pub mod document_id;
pub mod refusal;
pub mod text;

use crate::state::wire::SemverV1;
use crate::VersionArgs;

pub(crate) fn version_args(version: &SemverV1) -> VersionArgs {
    VersionArgs { major: version.major.get(), minor: version.minor.get(), patch: version.patch.get() }
}
