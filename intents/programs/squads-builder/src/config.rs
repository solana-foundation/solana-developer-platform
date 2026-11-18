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

/// A config transaction's multisig, its index, and its actions in words.
pub struct ConfigTransaction<'d> {
    pub multisig: &'d [u8; 32],
    pub index: u64,
    pub change: String,
}

impl<'d> ConfigTransaction<'d> {
    /// The multisig, the creator, the index, and the bump come before the actions.
    pub fn read(data: &'d [u8]) -> Result<Self, Refusal> {
        let mut reader = Reader::account(data, CONFIG_TRANSACTION_DISCRIMINATOR)?;
        let multisig = reader.address()?;
        reader.address()?;
        let index = reader.u64()?;
        reader.byte()?;

        let count = u32::from_le_bytes(*reader.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);
        let actions = (0..count).map(|_| action(&mut reader)).collect::<Result<Vec<_>, _>>()?;

        Ok(Self { multisig, index, change: actions.join("; ") })
    }
}

/// One `ConfigAction`, in the order that Squads declares them.
fn action(reader: &mut Reader<'_>) -> Result<String, Refusal> {
    let key = |reader: &mut Reader<'_>| reader.address().map(|address| base58(&Address(*address)));

    match reader.byte()? {
        0 => {
            let member = key(reader)?;

            Ok(format!("add {member} with permissions {}", permissions(reader.byte()?)))
        }
        1 => Ok(format!("remove {}", key(reader)?)),
        2 => {
            let threshold = u16::from_le_bytes(*reader.take(2)?.first_chunk::<2>().ok_or(Refusal::BadAccount)?);

            Ok(format!("set the threshold to {threshold}"))
        }
        3 => {
            let seconds = u32::from_le_bytes(*reader.take(4)?.first_chunk::<4>().ok_or(Refusal::BadAccount)?);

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

/// A string output in borsh: a `u32` length, then the bytes.
pub fn string_output(text: &str) -> Result<Vec<u8>, Refusal> {
    let len = u32::try_from(text.len()).map_err(|_| Refusal::TooLarge)?;

    Ok([&len.to_le_bytes()[..], text.as_bytes()].concat())
}
