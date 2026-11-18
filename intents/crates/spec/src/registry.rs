//! Where the registry program keeps each published version, so a program that reads a version
//! account can check that the registry wrote it at the address of its document's id.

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

/// The seeds of the version account of `id`, before the bump. An intent has no version account.
pub fn version_seeds(kind: DocumentKind, id: &DocumentIdV1) -> Option<[&[u8]; 6]> {
    let seed: &[u8] = match kind {
        DocumentKind::Interface => b"interface",
        DocumentKind::Implementation => b"implementation",
        DocumentKind::Circuit => b"circuit",
        DocumentKind::Intent => return None,
    };

    Some([seed, &id.publisher.0, &id.name_hash, &id.version.major.0, &id.version.minor.0, &id.version.patch.0])
}
