//! A document's name and its id. Every seed and address uses the name's hash, and every message
//! prints the name, so a reader takes the name only as a [`DocumentName`], which is bound to the
//! hash.

use core::fmt;

use crate::registry::is_id_part;
use crate::wire::DocumentIdV1;
use crate::SpecError;

/// SHA-256. The spec has no hash of its own, so that it stays free of dependencies: a program
/// passes the syscall, and offchain code passes `sha2`.
pub trait NameHasher {
    fn sha256(bytes: &[u8]) -> [u8; 32];
}

/// A name that is an id part and hashes to its document's `name_hash`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DocumentName<'a>(&'a str);

impl<'a> DocumentName<'a> {
    pub fn bind<H: NameHasher>(name: &'a [u8], id: &DocumentIdV1) -> Result<Self, SpecError> {
        let name = check_id_part(name)?;

        match H::sha256(name.as_bytes()) == id.name_hash {
            true => Ok(Self(name)),
            false => Err(SpecError::NameMismatch),
        }
    }

    pub fn as_str(&self) -> &'a str {
        self.0
    }
}

impl fmt::Display for DocumentName<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

/// A name that can be part of an id. `parse` checks it for every document, and
/// [`DocumentName::bind`] also checks its hash.
pub(crate) fn check_id_part(name: &[u8]) -> Result<&str, SpecError> {
    if !is_id_part(name) {
        return Err(SpecError::NameMismatch);
    }

    core::str::from_utf8(name).map_err(|_| SpecError::NameMismatch)
}
