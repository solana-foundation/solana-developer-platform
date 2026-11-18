//! The intent's part of a message: what it does, then how it is built and checked.

use alloc::borrow::ToOwned;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use sdp_intents_engine::Chain;
use sdp_intents_spec::{Address, Implementation, IntentOptions, RecipeKind};

use crate::template::{base58, with_decimals, Column};
use crate::time::utc_time;
use crate::values::Values;
use crate::RenderError;

/// One intent's part of a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MessagePart {
    pub outcome: String,
    pub details: String,
}

impl MessagePart {
    /// The most that the rent payer spends, in SOL. A segment that creates no account states none.
    pub fn with_rent_cap(self, rent_cap: u64) -> Self {
        match rent_cap {
            0 => self,
            _ => Self { details: format!("{} | rent up to {} SOL", self.details, sol(rent_cap)), ..self },
        }
    }

    /// `<outcome> || <details>`: the part that a program checks against a signed message.
    pub fn text(&self) -> String {
        format!("{} || {}", self.outcome, self.details)
    }
}

/// A slot that the SlotHashes sysvar holds, and its hash. A bunker's text names one, and the
/// bunker runs the text only while the sysvar still holds that slot, about 512 slots. Nobody knows
/// a slot's hash before the slot, so a signed text cannot outlive that window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecentSlot {
    pub slot: u64,
    pub hash: [u8; 32],
}

impl RecentSlot {
    /// The newest slot that the SlotHashes sysvar's data holds: the entries come newest first,
    /// after a `u64` count. A text that names it stays valid for the longest time.
    pub fn newest(slot_hashes_data: &[u8]) -> Option<Self> {
        let (slot, hash) = slot_hashes_data.get(8..48)?.split_first_chunk::<8>()?;

        Some(Self { slot: u64::from_le_bytes(*slot), hash: *hash.first_chunk::<32>()? })
    }
}

/// The base58 characters of a recent slot's hash that a bunker's text names.
pub const RECENT_HASH_CHARS: usize = 12;

/// What a bunker adds after the intent's part of the text that its owner signs:
/// ` || bunker on <cluster> | nonce <nonce> | expires <UTC time> | after slot <slot> <hash>`.
pub fn bunker_suffix(cluster: &str, nonce: u64, expires_at: u64, recent: &RecentSlot) -> String {
    format!(
        " || bunker on {cluster} | nonce {nonce} | expires {} | after slot {}",
        utc_time(expires_at),
        recent_text(recent)
    )
}

/// `<slot> <the first characters of its hash>`.
fn recent_text(recent: &RecentSlot) -> String {
    let hash = base58(&Address(recent.hash));

    format!("{} {}", recent.slot, hash.get(..RECENT_HASH_CHARS).unwrap_or(&hash))
}

/// What a private spend of a bunker adds after its text: ` || bunker private on <cluster> |
/// expires <UTC time> | after slot <slot> <hash>`. The spend's nullifiers make it run once, so it
/// names no nonce.
pub fn bunker_private_suffix(cluster: &str, expires_at: u64, recent: &RecentSlot) -> String {
    format!(" || bunker private on {cluster} | expires {} | after slot {}", utc_time(expires_at), recent_text(recent))
}

/// A transfer's private values: the amount in base units, and the mint.
pub struct TransferValues<'a> {
    pub amount: u64,
    pub mint: &'a Address,
}

/// The text of a bunker owner's private transfer: `send <amount> base units of <mint> to
/// <recipient> privately`, then the private suffix. The amount takes 20 characters and the mint 44,
/// each right-aligned with spaces, so that the text's first 88 bytes have one layout. The ring
/// program cannot see the values, and renders each one as `*`. The circuit proves that the owner
/// signed the values that the recipient's note holds.
pub fn bunker_transfer_text(
    values: Option<TransferValues<'_>>,
    recipient: &Address,
    cluster: &str,
    expires_at: u64,
    recent: &RecentSlot,
) -> String {
    let (amount, mint) = match values {
        Some(values) => (format!("{:>20}", values.amount), format!("{:>44}", base58(values.mint))),
        None => ("*".repeat(20), "*".repeat(44)),
    };

    format!(
        "send {amount} base units of {mint} to {} privately{}",
        base58(recipient),
        bunker_private_suffix(cluster, expires_at, recent)
    )
}

/// What a private call of a bunker owner through the ring program's float adds after the intent's
/// text. The float keeps what the wallet's rounding leaves, at most one grid step of each token.
pub const BUNKER_FLOAT_NOTE: &str = " || rounding leaves at most 0.01 of each token to the float";

/// The text of a nested intent: its outcome, then the guarantees that its stored transaction holds,
/// such as `transfer 1 SOL from A to B, guaranteed onchain: B receives at least 1 of SOL`.
pub fn nested_text(outcome: &str, guarantees: &[String]) -> String {
    match guarantees.is_empty() {
        true => outcome.to_owned(),
        false => format!("{outcome}, guaranteed onchain: {}", guarantees.join("; ")),
    }
}

/// A nested intent's outcome, and the guarantees that its stored transaction holds.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NestedText {
    pub outcome: String,
    pub guarantees: Vec<String>,
}

impl NestedText {
    pub fn text(&self) -> String {
        nested_text(&self.outcome, &self.guarantees)
    }
}

/// The text of a flow whose steps one stored transaction holds: `<the flow's outcome>: 1: <a>, then
/// 2: <b>, guaranteed onchain: <each guarantee of the steps, once>`. The guarantees hold for the
/// stored transaction as a whole.
pub fn flow_text(outcome: &str, steps: &[NestedText]) -> String {
    let outcomes: Vec<String> =
        (1usize..).zip(steps).map(|(number, step)| format!("{number}: {}", step.outcome)).collect();
    let guarantees = steps.iter().flat_map(|step| step.guarantees.iter()).fold(Vec::new(), |mut once, guarantee| {
        if !once.contains(guarantee) {
            once.push(guarantee.clone());
        }

        once
    });

    nested_text(&format!("{outcome}: {}", outcomes.join(", then ")), &guarantees)
}

/// Lamports as SOL, such as `0.00148844`.
pub fn sol(lamports: u64) -> String {
    with_decimals(lamports.to_string(), Some(9))
}

/// Who built the instructions, when the registry did not, and what the chain checks, in words a
/// signer reads without knowing the system: `checked onchain: instructions and guarantees` when
/// `verify_intent` rebuilds the instructions and the assertions hold the guarantees. When a
/// builder outside the registry builds them, `verify_intent` limits them to their programs.
pub fn checks_text(implementation: Implementation<'_>, options: IntentOptions) -> Result<String, RenderError> {
    let url = || printable(implementation.url()?);
    let (built_by, rebuilt) = match implementation.recipe()? {
        RecipeKind::Static | RecipeKind::Program => (String::new(), true),
        RecipeKind::Remote => (format!("built by {}, ", url()?), false),
        RecipeKind::RemoteTransaction => (format!("built and signed by {}, ", url()?), false),
        RecipeKind::Shielded => ("a private spend, ".to_owned(), false),
        RecipeKind::Flow => return Err(RenderError::FlowRecipe),
    };
    let instructions = if rebuilt { "instructions" } else { "programs" };
    let checked = match (options.verify_intent, options.assertions) {
        (true, true) => format!("checked onchain: {instructions} and guarantees"),
        (true, false) => format!("checked onchain: {instructions}"),
        (false, true) => "checked onchain: guarantees".to_owned(),
        (false, false) => "not checked onchain, only simulated".to_owned(),
    };

    Ok(format!("{built_by}{checked}"))
}

/// Text that the message can hold: printable ASCII only, so that no character looks like another.
pub fn printable(bytes: &[u8]) -> Result<&str, RenderError> {
    let text = core::str::from_utf8(bytes).map_err(|_| RenderError::UnsafeText)?;

    match text.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
        true => Ok(text),
        false => Err(RenderError::UnsafeText),
    }
}

impl<C: Chain> Values<'_, '_, C> {
    /// The message of each postcondition, the interface's first, in the order that verification
    /// checks them.
    pub fn guarantees(&self) -> Result<Vec<String>, RenderError> {
        let interface = self.recipe.interface();
        let implementation = self.recipe.implementation();
        let interface_messages = interface.post_conditions()?.iter().map(|condition| interface.text(condition.message));
        let implementation_messages =
            implementation.post_conditions()?.iter().map(|condition| implementation.text(condition.message));

        interface_messages
            .chain(implementation_messages)
            .map(|template| self.render(template?, Column::Message))
            .collect()
    }

    /// The intent's part of the message. The outcome is the implementation's message. The details
    /// are `<implementation id> | <who built it, and what the chain checks>`. An id is the
    /// organization, the name, and the version, such as `solana.org/spl-token-transfer@1.0.0`. The
    /// implementation names its one interface and that interface's major version, and a later
    /// minor version only tightens the guarantees, so the message leaves the interface out. The
    /// caller reads `organization`, the publisher's name, from the publisher's account.
    pub fn message(&self, organization: &str) -> Result<MessagePart, RenderError> {
        let interface = self.recipe.interface();
        let implementation = self.recipe.implementation();
        let rendered = self.render(implementation.message()?, Column::Message)?;
        let id = implementation.id();
        let version = format!("{}.{}.{}", id.version.major.get(), id.version.minor.get(), id.version.patch.get());

        let checks = checks_text(*implementation, self.recipe.intent().options()?)?;
        let settlement = if interface.settles_later() { " | settles later" } else { "" };

        Ok(MessagePart {
            outcome: format!("{rendered}{settlement}"),
            details: format!("{organization}/{}@{version} | {checks}", printable(implementation.name()?)?),
        })
    }
}
