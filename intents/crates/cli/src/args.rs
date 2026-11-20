//! The values that commands read from their arguments: a base58 address and a keypair file.

use std::path::Path;

use sdp_intents_client::json::from_base58;
use sdp_intents_client::{read_keypair_file, Keypair};
use sdp_intents_spec::Address;

pub fn address(text: &str) -> Result<Address, String> {
    from_base58(text).ok_or_else(|| format!("`{text}` is not an address"))
}

pub fn keypair(path: &Path) -> Result<Keypair, String> {
    read_keypair_file(path).map_err(|error| format!("cannot read the keypair `{}`: {error}", path.display()))
}
