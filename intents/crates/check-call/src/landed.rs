//! Reads portable intents from the first argument of registry instructions.

use sdp_intents_planner::REGISTRY_PROGRAM;
use sdp_intents_spec::Address;

use sdp_intents_registry_client::instruction_discriminator;

const REGISTRY_CALLS: [&str; 5] =
    ["verify_intent", "check_intent", "check_intent_message", "check_intent_digest", "authorize_intent"];

/// One top-level instruction: the program that it calls, and its data.
#[derive(Clone, Copy, Debug)]
pub struct ProgramCall<'a> {
    pub program: Address,
    pub data: &'a [u8],
}

/// The portable intent of each registry call, in instruction order.
pub fn called_intents<'a>(calls: &[ProgramCall<'a>]) -> Vec<&'a [u8]> {
    calls
        .iter()
        .filter_map(|call| match call.program {
            REGISTRY_PROGRAM => registry_intent(call.data),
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
    fn reads_top_level_registry_calls() {
        let verify = call("verify_intent", b"first");
        let digest = call("check_intent_digest", b"second");
        let other = call("remember_guards", b"no");
        let calls = [
            ProgramCall { program: REGISTRY_PROGRAM, data: &verify },
            ProgramCall { program: REGISTRY_PROGRAM, data: &other },
            ProgramCall { program: REGISTRY_PROGRAM, data: &digest },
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
    fn reads_a_registry_authorization() {
        let data = call("authorize_intent", b"authorized intent");
        assert_eq!(
            called_intents(&[ProgramCall { program: REGISTRY_PROGRAM, data: &data }]),
            [b"authorized intent".as_slice()]
        );
    }
}
