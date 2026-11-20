//! A labels account of the registry (`DESIGN.md`, 4.5): a list of addresses, each with a label and a
//! kind. A user's book is the only source of labels in a signed message. An organization's lists only
//! suggest values to UIs, because a publisher that relabels an address could mislead a signer.
//!
//! allow-verbose: the registry program, the planner, and the CLI write and read this layout.
//! After the 8-byte discriminator come the fixed part, the kinds, then the entries. An entry names
//! its kind by its index in the kinds. A new kind moves the entries by `KIND_LEN`, but no entry
//! index changes, so a hint stays valid.

use bytemuck::{Pod, Zeroable};

use crate::pod::PodU32;
use crate::region::Region;
use crate::{Address, SpecError};

pub const LABELS_SEED: &[u8] = b"labels";
/// The first 8 bytes of the SHA-256 of `account:LabelsV1`, as Anchor writes it.
pub const LABELS_DISCRIMINATOR: [u8; 8] = [87, 209, 80, 56, 189, 153, 126, 248];
pub const MAX_LABEL_LEN: usize = 30;
pub const MAX_KIND_LEN: usize = 31;
pub const MAX_KINDS: usize = 255;

/// The fixed part. `owner` and `name_hash` are the seeds after `LABELS_SEED`. A user's book has
/// the user as both owner and authority, and the SHA-256 of the empty name.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct LabelsHeaderV1 {
    pub authority: Address,
    pub owner: Address,
    pub name_hash: [u8; 32],
    pub kind_count: u8,
    pub count: PodU32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct KindV1 {
    pub len: u8,
    pub text: [u8; MAX_KIND_LEN],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct LabelV1 {
    pub address: Address,
    /// The index of the entry's kind.
    pub kind: u8,
    pub label_len: u8,
    pub label: [u8; MAX_LABEL_LEN],
}

pub const HEADER_LEN: usize = 8 + core::mem::size_of::<LabelsHeaderV1>();
pub const KIND_LEN: usize = core::mem::size_of::<KindV1>();
pub const ENTRY_LEN: usize = core::mem::size_of::<LabelV1>();

impl KindV1 {
    pub fn new(text: &str) -> Result<Self, LabelError> {
        check_kind(text)?;
        let mut stored = [0; MAX_KIND_LEN];
        stored.get_mut(..text.len()).ok_or(LabelError::KindLength)?.copy_from_slice(text.as_bytes());

        Ok(Self { len: u8::try_from(text.len()).map_err(|_| LabelError::KindLength)?, text: stored })
    }

    pub fn text(&self) -> Result<&str, SpecError> {
        let bytes = self.text.get(..usize::from(self.len)).ok_or(SpecError::OutOfBounds)?;

        core::str::from_utf8(bytes).map_err(|_| SpecError::BadCode)
    }
}

impl LabelV1 {
    pub fn new(address: Address, kind: u8, label: &str) -> Result<Self, LabelError> {
        check_label(label)?;
        let mut stored = [0; MAX_LABEL_LEN];
        stored.get_mut(..label.len()).ok_or(LabelError::LabelLength)?.copy_from_slice(label.as_bytes());
        let label_len = u8::try_from(label.len()).map_err(|_| LabelError::LabelLength)?;

        Ok(Self { address, kind, label_len, label: stored })
    }

    pub fn label(&self) -> Result<&str, SpecError> {
        let bytes = self.label.get(..usize::from(self.label_len)).ok_or(SpecError::OutOfBounds)?;

        core::str::from_utf8(bytes).map_err(|_| SpecError::BadCode)
    }
}

/// A labels account read in place, discriminator included.
#[derive(Clone, Copy)]
pub struct Labels<'a> {
    pub header: &'a LabelsHeaderV1,
    pub kinds: &'a [KindV1],
    pub entries: &'a [LabelV1],
}

impl<'a> Labels<'a> {
    pub fn parse(data: &'a [u8]) -> Result<Self, SpecError> {
        let region = Region::new(data);
        if region.slice(0, 8)? != LABELS_DISCRIMINATOR {
            return Err(SpecError::WrongKind);
        }

        let header: &LabelsHeaderV1 = region.fixed(8)?;
        let kinds_len = KIND_LEN.checked_mul(usize::from(header.kind_count)).ok_or(SpecError::OutOfBounds)?;
        let entries_len = ENTRY_LEN
            .checked_mul(usize::try_from(header.count.get()).map_err(|_| SpecError::OutOfBounds)?)
            .ok_or(SpecError::OutOfBounds)?;
        let entries_start = HEADER_LEN.checked_add(kinds_len).ok_or(SpecError::OutOfBounds)?;

        if entries_start.checked_add(entries_len) != Some(data.len()) {
            return Err(SpecError::LengthMismatch);
        }

        let kinds =
            bytemuck::try_cast_slice(region.slice(HEADER_LEN, kinds_len)?).map_err(|_| SpecError::OutOfBounds)?;
        let entries =
            bytemuck::try_cast_slice(region.slice(entries_start, entries_len)?).map_err(|_| SpecError::OutOfBounds)?;

        Ok(Self { header, kinds, entries })
    }

    /// The entry at `index` when it labels `address`. A hint that names another entry finds nothing.
    pub fn hinted(&self, index: u16, address: &Address) -> Option<&'a LabelV1> {
        self.entries.get(usize::from(index)).filter(|entry| entry.address == *address)
    }

    pub fn find(&self, address: &Address) -> Option<(u16, &'a LabelV1)> {
        let position = self.entries.iter().position(|entry| entry.address == *address)?;

        Some((u16::try_from(position).ok()?, self.entries.get(position)?))
    }

    pub fn kind(&self, entry: &LabelV1) -> Result<&'a str, SpecError> {
        self.kinds.get(usize::from(entry.kind)).ok_or(SpecError::BadIndex)?.text()
    }

    pub fn kind_index(&self, text: &str) -> Option<u8> {
        let position = self.kinds.iter().position(|kind| kind.text() == Ok(text))?;

        u8::try_from(position).ok()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LabelError {
    LabelLength,
    LabelText,
    KindLength,
    KindText,
}

impl core::fmt::Display for LabelError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(match self {
            Self::LabelLength => "a label holds 1 to 30 characters",
            Self::LabelText => {
                "a label is printable ASCII without `|`, `{`, or `}`, and does not start or end with a space"
            }
            Self::KindLength => "a kind holds 1 to 31 characters",
            Self::KindText => "a kind holds lowercase letters, digits, and `.`, such as `kamino.vault`",
        })
    }
}

/// Whether another address of `holders` holds `label`. A list holds each label once, so that two
/// addresses never read the same, and an add of a taken label fails. The registry checks it at each
/// add, and a planner of adds checks its order with it.
pub fn label_taken<'h>(holders: impl IntoIterator<Item = (Address, &'h str)>, address: &Address, label: &str) -> bool {
    holders.into_iter().any(|(holder, held)| holder != *address && held == label)
}

/// A label is printable ASCII, so that no character looks like another, and holds no `|`, which
/// separates the parts of a message. At 30 characters it is shorter than any address.
pub fn check_label(label: &str) -> Result<(), LabelError> {
    if label.is_empty() || label.len() > MAX_LABEL_LEN {
        return Err(LabelError::LabelLength);
    }

    let printable = crate::text::signable_literal(label.as_bytes());
    let trimmed = !label.starts_with(' ') && !label.ends_with(' ');

    match printable && trimmed {
        true => Ok(()),
        false => Err(LabelError::LabelText),
    }
}

pub fn check_kind(kind: &str) -> Result<(), LabelError> {
    if kind.is_empty() || kind.len() > MAX_KIND_LEN {
        return Err(LabelError::KindLength);
    }

    match kind.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.') {
        true => Ok(()),
        false => Err(LabelError::KindText),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<LabelsHeaderV1>(), 101);
        assert_eq!(KIND_LEN, 32);
        assert_eq!(ENTRY_LEN, 64);
    }

    fn account(kinds: &[KindV1], entries: &[LabelV1]) -> Vec<u8> {
        let header = LabelsHeaderV1 {
            kind_count: u8::try_from(kinds.len()).unwrap(),
            count: PodU32::new(u32::try_from(entries.len()).unwrap()),
            ..LabelsHeaderV1::default()
        };

        [
            &LABELS_DISCRIMINATOR[..],
            bytemuck::bytes_of(&header),
            bytemuck::cast_slice(kinds),
            bytemuck::cast_slice(entries),
        ]
        .concat()
    }

    #[test]
    fn reads_an_entry_by_its_hint() {
        let usdc = Address([1; 32]);
        let data = account(&[KindV1::new("mint").unwrap()], &[LabelV1::new(usdc, 0, "USDC").unwrap()]);
        let labels = Labels::parse(&data).unwrap();
        let entry = labels.hinted(0, &usdc).unwrap();

        assert_eq!(entry.label(), Ok("USDC"));
        assert_eq!(labels.kind(entry), Ok("mint"));
        assert!(labels.hinted(0, &Address([2; 32])).is_none());
        assert!(labels.hinted(1, &usdc).is_none());
    }

    #[test]
    fn refuses_a_length_that_does_not_fit_the_counts() {
        let mut data = account(&[], &[LabelV1::new(Address([1; 32]), 0, "USDC").unwrap()]);
        data.push(0);

        assert!(Labels::parse(&data).is_err());
    }

    #[test]
    fn a_label_is_short_printable_ascii_without_separators() {
        assert_eq!(check_label("USDC"), Ok(()));
        assert_eq!(check_label("Kamino USDC vault"), Ok(()));
        assert_eq!(check_label(""), Err(LabelError::LabelLength));
        assert_eq!(check_label(&"A".repeat(31)), Err(LabelError::LabelLength));
        assert_eq!(check_label("USDC | real"), Err(LabelError::LabelText));
        assert_eq!(check_label("{inputs.x}"), Err(LabelError::LabelText));
        assert_eq!(check_label(" USDC"), Err(LabelError::LabelText));
        assert_eq!(check_label("USDС"), Err(LabelError::LabelText));
        assert_eq!(check_kind("kamino.vault"), Ok(()));
        assert_eq!(check_kind("Mint"), Err(LabelError::KindText));
    }
}
