//! A document id as the signer reads it in the message: `solana.org/bpf-upgrade`, and
//! `solana.org/bpf-upgrade@1.1.0` when it names one version. The parser accepts only the canonical
//! form. The SHA-256 of these exact bytes derives each account, so the text that the signer reads is
//! the document that the change touches.

use registry::state::semver;
use registry::state::wire::SemverV1;

use crate::refusal::Refusal;

/// `registry::state::organization::MAX_ORGANIZATION_NAME`.
const MAX_ORGANIZATION_NAME: usize = 64;
const MAX_NAME: usize = 128;

#[derive(Clone, Copy)]
pub struct DocumentId<'a> {
    pub organization: &'a [u8],
    pub name: &'a [u8],
    pub version: Option<SemverV1>,
}

impl<'a> DocumentId<'a> {
    pub fn parse(text: &'a [u8]) -> Result<Self, Refusal> {
        let text = core::str::from_utf8(text).map_err(|_| Refusal::BadId)?;
        let (id, version) = match text.split_once('@') {
            Some((id, version)) => (id, Some(parse_version(version)?)),
            None => (text, None),
        };
        let (organization, name) = id.split_once('/').ok_or(Refusal::BadId)?;

        if !is_name(organization, MAX_ORGANIZATION_NAME) || !is_name(name, MAX_NAME) {
            return Err(Refusal::BadId);
        }

        Ok(Self { organization: organization.as_bytes(), name: name.as_bytes(), version })
    }

    /// An id of one version.
    pub fn versioned(text: &'a [u8]) -> Result<(Self, SemverV1), Refusal> {
        let id = Self::parse(text)?;

        id.version.map(|version| (id, version)).ok_or(Refusal::NoVersion)
    }

    /// An id of a whole document, with no version.
    pub fn unversioned(text: &'a [u8]) -> Result<Self, Refusal> {
        let id = Self::parse(text)?;

        match id.version {
            Some(_) => Err(Refusal::ExtraVersion),
            None => Ok(id),
        }
    }

    pub fn name_hash(&self) -> [u8; 32] {
        anchor_lang::sha256(self.name)
    }
}

/// An organization name alone, such as `solana.org`.
pub fn organization_name(text: &[u8]) -> Result<&str, Refusal> {
    let name = core::str::from_utf8(text).map_err(|_| Refusal::BadId)?;

    match is_name(name, MAX_ORGANIZATION_NAME) {
        true => Ok(name),
        false => Err(Refusal::BadId),
    }
}

/// The compiler's id rule: 1 or more letters, digits, `.`, `-`, and `_`.
fn is_name(part: &str, max_len: usize) -> bool {
    let valid = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_');

    !part.is_empty() && part.len() <= max_len && part.bytes().all(valid)
}

fn parse_version(text: &str) -> Result<SemverV1, Refusal> {
    let mut parts = text.split('.').map(parse_number);
    let (Some(major), Some(minor), Some(patch), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(Refusal::BadId);
    };

    Ok(semver(major?, minor?, patch?))
}

/// A decimal `u16` with no sign and no leading zero, so that each version has one spelling.
fn parse_number(text: &str) -> Result<u16, Refusal> {
    let canonical = text.bytes().all(|byte| byte.is_ascii_digit()) && (text == "0" || !text.starts_with('0'));

    match canonical {
        true => text.parse().map_err(|_| Refusal::BadId),
        false => Err(Refusal::BadId),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_the_canonical_form() {
        let id = DocumentId::parse(b"solana.org/bpf-upgrade@1.10.0").unwrap();
        assert_eq!(id.organization, b"solana.org");
        assert_eq!(id.name, b"bpf-upgrade");
        assert!(id.version == Some(semver(1, 10, 0)));

        for bad in
            ["solana.org", "/a", "a/", "a/b@1.0", "a/b@01.0.0", "a/b@1.0.0.0", "a/b@+1.0.0", "a/b c", "a/b@1.0.0@1"]
        {
            assert!(DocumentId::parse(bad.as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_change_states_whether_it_names_a_version() {
        assert_eq!(DocumentId::versioned(b"a/b").err(), Some(Refusal::NoVersion));
        assert_eq!(DocumentId::unversioned(b"a/b@1.0.0").err(), Some(Refusal::ExtraVersion));
    }
}
