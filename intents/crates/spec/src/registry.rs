//! The seeds of the registry program's accounts, and the names that it accepts. A program that
//! reads a version account checks with `version_seeds` that the registry wrote it at the address
//! of its document's id.

use crate::wire::{DocumentIdV1, DocumentKind};
use crate::Address;

/// `9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp`.
pub const REGISTRY_PROGRAM: Address = Address([
    131, 217, 165, 14, 242, 154, 37, 232, 205, 185, 77, 119, 196, 52, 155, 177, 116, 173, 206, 209, 58, 232, 41, 103,
    187, 187, 37, 64, 150, 138, 246, 201,
]);

/// A version account holds an 8-byte discriminator, the version, and the publish slot, then the
/// document.
pub const VERSION_HEADER_LEN: usize = 8 + 6 + 8;

pub const CONFIG_SEED: &[u8] = b"config";
pub const ORGANIZATION_SEED: &[u8] = b"org";
pub const INDEX_SEED: &[u8] = b"index";
pub const BUFFER_SEED: &[u8] = b"buffer";
pub const INTERFACE_SEED: &[u8] = b"interface";
pub const IMPLEMENTATION_SEED: &[u8] = b"implementation";
pub const CIRCUIT_SEED: &[u8] = b"circuit";

/// The seeds of the version account of `id`, before the bump. An intent has no version account.
pub fn version_seeds(kind: DocumentKind, id: &DocumentIdV1) -> Option<[&[u8]; 6]> {
    let seed = match kind {
        DocumentKind::Interface => INTERFACE_SEED,
        DocumentKind::Implementation => IMPLEMENTATION_SEED,
        DocumentKind::Circuit => CIRCUIT_SEED,
        DocumentKind::Intent => return None,
    };

    Some([seed, &id.publisher.0, &id.name_hash, &id.version.major.0, &id.version.minor.0, &id.version.patch.0])
}

/// Whether `part` can be the organization or the name of an id: not empty, and only letters,
/// digits, `.`, `-`, and `_`.
pub fn is_id_part(part: &[u8]) -> bool {
    !part.is_empty() && part.iter().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}
