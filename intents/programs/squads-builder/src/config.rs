//! A config transaction: a change to the multisig itself, such as a new member. Its actions are not
//! instructions, so a vote's output is the change in words, which the message shows. The builder
//! refuses a spending limit, because its execution needs the limit's accounts.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use sdp_intents_render::base58;
use sdp_intents_spec::Address;

use crate::refusal::Refusal;
use crate::squads::{Reader, EXECUTE, INITIATE, VOTE};

const CONFIG_TRANSACTION_DISCRIMINATOR: [u8; 8] = [0x5e, 0x08, 0x04, 0x23, 0x71, 0x8b, 0x8b, 0x70];

/// A config transaction's multisig, its index, its actions in words, and the count of members after
/// them.
pub struct ConfigTransaction<'d> {
    pub multisig: &'d [u8; 32],
    pub index: u64,
    pub change: String,
    pub members_change: MembersChange,
}

/// The members that the actions add and remove.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MembersChange {
    pub added: usize,
    pub removed: usize,
}

impl MembersChange {
    fn with(self, action: &Action) -> Self {
        match action.kind {
            ADD_MEMBER => Self { added: self.added.saturating_add(1), ..self },
            REMOVE_MEMBER => Self { removed: self.removed.saturating_add(1), ..self },
            _ => self,
        }
    }

    pub fn members_after(self, members: usize) -> usize {
        members.saturating_add(self.added).saturating_sub(self.removed)
    }
}

const ADD_MEMBER: u8 = 0;
const REMOVE_MEMBER: u8 = 1;

/// One action: its `ConfigAction` variant, and its words.
struct Action {
    kind: u8,
    words: String,
}

impl<'d> ConfigTransaction<'d> {
    /// The multisig, the creator, the index, and the bump come before the actions.
    pub fn read(data: &'d [u8]) -> Result<Self, Refusal> {
        let mut reader = Reader::account(data, CONFIG_TRANSACTION_DISCRIMINATOR)?;
        let multisig = reader.address()?;
        reader.address()?;
        let index = reader.u64()?;
        reader.byte()?;

        let count = reader.u32()?;
        let actions = (0..count).map(|_| action(&mut reader)).collect::<Result<Vec<_>, _>>()?;
        let members_change = actions.iter().fold(MembersChange::default(), MembersChange::with);
        let words: Vec<&str> = actions.iter().map(|action| action.words.as_str()).collect();

        Ok(Self { multisig, index, change: words.join("; "), members_change })
    }
}

fn action(reader: &mut Reader<'_>) -> Result<Action, Refusal> {
    let kind = reader.byte()?;

    Ok(Action { kind, words: action_words(kind, reader)? })
}

/// One `ConfigAction` after its variant, in the order that Squads declares them.
fn action_words(kind: u8, reader: &mut Reader<'_>) -> Result<String, Refusal> {
    let key = |reader: &mut Reader<'_>| reader.address().map(|address| base58(&Address(*address)));

    match kind {
        ADD_MEMBER => {
            let member = key(reader)?;

            Ok(format!("add {member} with permissions {}", permissions(reader.byte()?)))
        }
        REMOVE_MEMBER => Ok(format!("remove {}", key(reader)?)),
        2 => {
            let threshold = u16::from_le_bytes(*reader.array()?);

            Ok(format!("set the threshold to {threshold}"))
        }
        3 => {
            let seconds = reader.u32()?;

            Ok(format!("set the time lock to {seconds} seconds"))
        }
        6 => match reader.byte()? {
            0 => Ok("clear the rent collector".to_string()),
            _ => Ok(format!("set the rent collector to {}", key(reader)?)),
        },
        _ => Err(Refusal::UnsupportedAction),
    }
}

fn permissions(mask: u8) -> String {
    let names: Vec<&str> = [(INITIATE, "initiate"), (VOTE, "vote"), (EXECUTE, "execute")]
        .into_iter()
        .filter(|(bit, _)| mask & bit != 0)
        .map(|(_, name)| name)
        .collect();

    match names.is_empty() {
        true => "none".to_string(),
        false => names.join(", "),
    }
}
