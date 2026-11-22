use solana_transaction::versioned::VersionedTransaction;

use crate::error::decode;
use crate::{MessageError, MessageVersion, WireMessage};
pub(crate) const SIGNATURE_SIZE: usize = 64;
/// A transaction in wire form: its message, and a signature for each signer. An empty signature is
/// all zeros.
#[derive(Clone, Debug)]
pub struct SignedMessage {
    pub message: WireMessage,
    pub signatures: Vec<[u8; 64]>,
}

pub fn read_transaction(bytes: &[u8]) -> Result<SignedMessage, MessageError> {
    let transaction: VersionedTransaction = wincode::deserialize(bytes).map_err(decode)?;
    let signatures: Vec<[u8; 64]> =
        transaction.signatures.iter().map(|signature| <[u8; 64]>::from(*signature)).collect();
    let message = WireMessage::new(transaction.message)?;

    if signatures.len() != message.signers().len() {
        return Err(MessageError::Decode("the transaction holds another count of signatures than its signers".into()));
    }

    let signature_bytes = signatures.len().saturating_mul(SIGNATURE_SIZE);
    let prefix = if message.version() == MessageVersion::V1 { 0 } else { compact_len(signatures.len()) };

    if prefix.saturating_add(signature_bytes).saturating_add(message.bytes.len()) != bytes.len() {
        return Err(MessageError::Decode("the transaction is not in its canonical form".into()));
    }

    Ok(SignedMessage { message, signatures })
}
/// The length of a compact `u16` that holds `value`: 7 bits a byte.
pub(crate) fn compact_len(value: usize) -> usize {
    match value {
        0..0x80 => 1,
        0x80..0x4000 => 2,
        _ => 3,
    }
}
