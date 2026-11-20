//! Reads the intents back out of a landed transaction's top-level instructions. A registry call
//! (`verify_intent`, `check_intent`, `check_intent_message`, or `check_intent_digest`) holds its
//! intent as its first argument, and a bunker's `execute` holds a check's data as its first argument.

use sdp_intents_planner::REGISTRY_PROGRAM;
use sdp_intents_spec::Address;

use sdp_intents_registry_client::instruction_discriminator;

use crate::bunker::BUNKER_PROGRAM;

const REGISTRY_CALLS: [&str; 4] = ["verify_intent", "check_intent", "check_intent_message", "check_intent_digest"];

/// One top-level instruction: the program that it calls, and its data.
#[derive(Clone, Copy, Debug)]
pub struct ProgramCall<'a> {
    pub program: Address,
    pub data: &'a [u8],
}

/// The intent of each registry call, directly or in a bunker's `execute`, in the order of the calls.
pub fn called_intents<'a>(calls: &[ProgramCall<'a>]) -> Vec<&'a [u8]> {
    calls
        .iter()
        .filter_map(|call| match call.program {
            REGISTRY_PROGRAM => registry_intent(call.data),
            BUNKER_PROGRAM if call.data.starts_with(&instruction_discriminator("execute")) => {
                first_argument(call.data).and_then(registry_intent)
            }
            BUNKER_PROGRAM if call.data.starts_with(&instruction_discriminator("execute_with_fee")) => {
                // The fee is u64 amount, 32-byte mint, 32-byte recipient, before ExecuteArgs.
                call.data.get(72..).and_then(first_argument).and_then(registry_intent)
            }
            _ => None,
        })
        .collect()
}

fn registry_intent(data: &[u8]) -> Option<&[u8]> {
    let named = REGISTRY_CALLS.iter().any(|name| data.starts_with(&instruction_discriminator(name)));

    named.then(|| first_argument(data)).flatten()
}

/// The `Vec<u8>` after the 8-byte discriminator.
fn first_argument(data: &[u8]) -> Option<&[u8]> {
    let (len, rest) = data.get(8..)?.split_first_chunk::<4>()?;
    let len = usize::try_from(u32::from_le_bytes(*len)).ok()?;

    rest.get(..len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bunker::vec_bytes;

    fn call(name: &str, argument: &[u8]) -> Vec<u8> {
        [&instruction_discriminator(name)[..], &vec_bytes(argument).unwrap(), &[9, 9]].concat()
    }

    #[test]
    fn reads_a_top_level_call_and_a_bunker_execute() {
        let verify = call("verify_intent", b"first");
        let digest = call("check_intent_digest", b"second");
        let execute = call("execute", &digest);
        let other = call("remember_guards", b"no");
        let calls = [
            ProgramCall { program: REGISTRY_PROGRAM, data: &verify },
            ProgramCall { program: REGISTRY_PROGRAM, data: &other },
            ProgramCall { program: BUNKER_PROGRAM, data: &execute },
            ProgramCall { program: Address([3; 32]), data: &verify },
        ];

        assert_eq!(called_intents(&calls), [&b"first"[..], &b"second"[..]]);
    }

    #[test]
    fn skips_a_call_whose_argument_is_short() {
        let mut verify = call("verify_intent", b"first");
        verify.truncate(14);

        assert!(called_intents(&[ProgramCall { program: REGISTRY_PROGRAM, data: &verify }]).is_empty());
    }

    #[test]
    fn reads_a_paid_bunker_execute() {
        let digest = call("check_intent_digest", b"paid intent");
        let execute = call("execute", &digest);
        let paid = [&instruction_discriminator("execute_with_fee")[..], &[0; 72], &execute[8..]].concat();

        assert_eq!(
            called_intents(&[ProgramCall { program: BUNKER_PROGRAM, data: &paid }]),
            [b"paid intent".as_slice()]
        );
    }
}
