use alloc::format;
use alloc::vec::Vec;
use proptest::prelude::*;
use sdp_intents_spec::{Address, SpecError};

use crate::{compact, Invocation, VersionIds};

const INTERFACE: [u8; 70] = [11; 70];
const IMPLEMENTATION: [u8; 70] = [12; 70];
const DISCRIMINATOR: [u8; 8] = [4; 8];

fn check(input: &[u8], rest: &[u8]) -> Vec<u8> {
    let length = u16::try_from(input.len()).unwrap().to_le_bytes();
    let tail = [&[0, 159, 0, 1, 163, 0][..], &length, &[0, 0], &length, input].concat();
    let intent_len = 151usize.checked_add(tail.len()).unwrap();
    let [a, b] = u16::try_from(intent_len.checked_sub(11).unwrap()).unwrap().to_le_bytes();
    let header = [b'S', b'D', b'P', b'I', 1, 0, 3, a, b, 0, 0];
    let intent = [&header[..], &INTERFACE, &IMPLEMENTATION, &tail].concat();

    [&DISCRIMINATOR[..], &u32::try_from(intent.len()).unwrap().to_le_bytes(), &intent, rest].concat()
}

fn expand(invocation: &Invocation) -> Vec<u8> {
    invocation.expand(VersionIds { interface: &INTERFACE, implementation: &IMPLEMENTATION }, &DISCRIMINATOR).unwrap()
}

#[test]
fn public_keys_use_account_references_and_the_portable_ids_are_omitted() {
    let accounts = [Address([7; 32]), Address([8; 32])];
    let input = [&accounts[0].0[..], &accounts[1].0, &accounts[0].0].concat();
    let original = check(&input, &[0; 48]);
    let encoded = compact(&original, &accounts).unwrap();
    let invocation = Invocation::decode(&encoded, &accounts).unwrap();

    assert_eq!(expand(&invocation), original);
    assert_eq!(invocation.input(0).unwrap(), input);
    assert_eq!(invocation.num_inputs(), Ok(1));
    assert!(encoded.len() < 80);
    assert!(!encoded.windows(32).any(|bytes| bytes == accounts[0].0));
}

#[test]
fn bad_references_and_lengths_fail_closed() {
    assert_eq!(Invocation::decode(&[1, 32, 0, 128], &[]).err(), Some(SpecError::BadIndex));
    assert_eq!(Invocation::decode(&[1, 0, 128], &[]).err(), Some(SpecError::TooLarge));
    assert_eq!(Invocation::decode(&[2, 0, 0], &[]).err(), Some(SpecError::UnsupportedVersion));
    assert_eq!(Invocation::decode(&[1, 0, 0, 0, 9], &[]).err(), Some(SpecError::LengthMismatch));
}

#[test]
fn references_above_126_round_trip() {
    let accounts = (0..=255u8).map(|byte| Address([byte; 32])).collect::<Vec<_>>();
    let original = check(&[200; 32], &[127; 32]);
    let encoded = compact(&original, &accounts).unwrap();

    assert_eq!(expand(&Invocation::decode(&encoded, &accounts).unwrap()), original);
}

proptest! {
    #[test]
    fn valid_invocations_round_trip(input in prop::collection::vec(any::<u8>(), 0..2048), rest in prop::collection::vec(any::<u8>(), 0..512)) {
        let accounts = [Address([0; 32]), Address([255; 32])];
        let original = check(&input, &rest);
        let encoded = compact(&original, &accounts).unwrap();
        let invocation = Invocation::decode(&encoded, &accounts).unwrap();
        prop_assert_eq!(invocation.input(0).unwrap(), input.as_slice());
        prop_assert_eq!(expand(&invocation), original);
    }

    #[test]
    fn arbitrary_invocations_never_panic(bytes in prop::collection::vec(any::<u8>(), 0..4096)) {
        if let Ok(invocation) = Invocation::decode(&bytes, &[Address([0; 32])]) {
            let _ = invocation.expand(VersionIds { interface: &INTERFACE, implementation: &IMPLEMENTATION }, &DISCRIMINATOR);
            for index in 0..=255 {
                let _ = invocation.input(index);
            }
        }
    }
}
