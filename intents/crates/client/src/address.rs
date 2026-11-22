use sdp_intents_spec::Address;
use std::hash::{BuildHasher, RandomState};
/// A scratch address that others cannot predict, so that no one can create an account there
/// first. Each `RandomState` hashes with new random keys.
pub fn fresh_address() -> Address {
    let mut bytes = [0u8; 32];

    for (chunk, word) in bytes.as_chunks_mut::<8>().0.iter_mut().zip(0u64..) {
        *chunk = RandomState::new().hash_one(word).to_le_bytes();
    }

    Address(bytes)
}
