use bytemuck::{Pod, Zeroable};

use crate::code::wire_code;
use crate::region::Region;
use crate::{Address, PodU16, PoolRefV1, SpecError, TableRefV1};

pub const MAGIC: [u8; 4] = *b"SDPI";
pub const SPEC_MAJOR: u8 = 1;
/// The latest minor version that a reader knows. 1 adds the flow recipe (`DESIGN.md`, 4.19), the
/// shielded recipe's extension, and the circuit document (4.17). 2 adds an implementation's names
/// (4.5). 3 adds landed outputs, event layouts, event conditions, and a flow's outcomes (4.1, 4.19).
/// 4 adds an interface's suggestions (4.5). 5 adds whether a program recipe's build is stable (4.7.1).
pub const SPEC_MINOR: u8 = 5;

/// The minor version that adds each part of the extension area. A writer states the lowest one
/// that holds its fields, and a reader reads a part only from its version.
pub const EXTENSION_MINOR: u8 = 1;
pub const NAMES_MINOR: u8 = 2;
pub const LANDED_MINOR: u8 = 3;
pub const SUGGESTIONS_MINOR: u8 = 4;
pub const BUILD_MINOR: u8 = 5;

wire_code! {
    pub enum DocumentKind {
        Interface = 1,
        Implementation = 2,
        Intent = 3,
        /// What a shielded recipe proves with (`DESIGN.md`, 4.17). Spec 1.1 adds it.
        Circuit = 4,
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct DocumentHeaderV1 {
    pub magic: [u8; 4],
    pub spec_major: u8,
    pub spec_minor: u8,
    pub kind: u8,
    pub body_len: PodU16,
    pub extension_len: PodU16,
}

impl DocumentHeaderV1 {
    pub const LEN: usize = core::mem::size_of::<Self>();

    /// Checks the header against the document that holds it. A reader refuses a later minor
    /// version, because an ignored field can be a loosened check.
    pub fn check(&self, kind: DocumentKind, document_len: usize) -> Result<(), SpecError> {
        if self.magic != MAGIC {
            return Err(SpecError::BadMagic);
        }

        if self.spec_major != SPEC_MAJOR || self.spec_minor > SPEC_MINOR {
            return Err(SpecError::UnsupportedVersion);
        }

        if DocumentKind::try_from(self.kind)? != kind {
            return Err(SpecError::WrongKind);
        }

        let declared_len = Self::LEN
            .checked_add(usize::from(self.body_len.get()))
            .and_then(|len| len.checked_add(usize::from(self.extension_len.get())))
            .ok_or(SpecError::LengthMismatch)?;

        if declared_len != document_len {
            return Err(SpecError::LengthMismatch);
        }

        Ok(())
    }

    /// The offset where the body ends and the extension starts. The body includes the header.
    pub(crate) fn body_end(&self) -> usize {
        Self::LEN.saturating_add(usize::from(self.body_len.get()))
    }
}

/// The fixed part of one document kind. It starts with the header and names the byte pool.
pub(crate) trait FixedPart: Pod {
    const KIND: DocumentKind;

    fn header(&self) -> &DocumentHeaderV1;

    fn pool(&self) -> PoolRefV1;

    /// A check that the kind adds to [`DocumentHeaderV1::check`]. It runs before the fixed part is
    /// read.
    fn check_header(_header: &DocumentHeaderV1) -> Result<(), SpecError> {
        Ok(())
    }
}

/// A document borrowed from its bytes. It keeps the whole document and its fixed part, so that it
/// stays small enough for a program's stack frame, and finds the body from the header.
#[derive(Clone, Copy)]
pub(crate) struct DocumentView<'a, T> {
    bytes: &'a [u8],
    fixed: &'a T,
}

impl<'a, T: FixedPart> DocumentView<'a, T> {
    /// Checks the header and reads the fixed part. Each kind checks its own tables.
    pub(crate) fn parse(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let header: &DocumentHeaderV1 = Region::new(bytes).fixed(0)?;
        header.check(T::KIND, bytes.len())?;
        T::check_header(header)?;

        let body = bytes.get(..header.body_end()).ok_or(SpecError::Truncated)?;

        Ok(Self { bytes, fixed: Region::new(body).fixed(0)? })
    }

    pub(crate) fn fixed(&self) -> &'a T {
        self.fixed
    }

    fn body(&self) -> &'a [u8] {
        self.bytes.get(..self.fixed.header().body_end()).unwrap_or_default()
    }

    /// The fields of later minor versions.
    pub(crate) fn extension(&self) -> &'a [u8] {
        self.bytes.get(self.fixed.header().body_end()..).unwrap_or_default()
    }

    /// Bytes of the pool, such as a name, a template, or a literal.
    pub(crate) fn text(&self, range: PoolRefV1) -> Result<&'a [u8], SpecError> {
        Region::new(self.body()).pool(self.fixed.pool())?.get(range)
    }

    pub(crate) fn table<U: Pod>(&self, table: TableRefV1) -> Result<&'a [U], SpecError> {
        Region::new(self.body()).table(table)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Pod, Zeroable)]
pub struct SemverV1 {
    pub major: PodU16,
    pub minor: PodU16,
    pub patch: PodU16,
}

/// `1.2.3`, as JSON and a signed message write a version.
impl core::fmt::Display for SemverV1 {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "{}.{}.{}", self.major.get(), self.minor.get(), self.patch.get())
    }
}

/// Orders by the numbers. A derived order would compare the little-endian bytes.
impl Ord for SemverV1 {
    fn cmp(&self, other: &Self) -> core::cmp::Ordering {
        let parts = |version: &Self| (version.major.get(), version.minor.get(), version.patch.get());

        parts(self).cmp(&parts(other))
    }
}

impl PartialOrd for SemverV1 {
    fn partial_cmp(&self, other: &Self) -> Option<core::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl SemverV1 {
    /// Whether the caret range `^self` accepts `version`: the same major version, and no lower.
    pub fn caret_accepts(self, version: Self) -> bool {
        version.major == self.major && version >= self
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Pod, Zeroable)]
pub struct DocumentIdV1 {
    pub publisher: Address,
    /// SHA-256 of the name, such as `token.transfer`.
    pub name_hash: [u8; 32],
    pub version: SemverV1,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(kind: DocumentKind, body_len: u16) -> DocumentHeaderV1 {
        DocumentHeaderV1 {
            magic: MAGIC,
            spec_major: SPEC_MAJOR,
            spec_minor: SPEC_MINOR,
            kind: kind.into(),
            body_len: PodU16::new(body_len),
            extension_len: PodU16::new(0),
        }
    }

    #[test]
    fn layout_is_pinned() {
        assert_eq!(DocumentHeaderV1::LEN, 11);
        assert_eq!(core::mem::size_of::<DocumentIdV1>(), 70);
    }

    #[test]
    fn header_accepts_its_own_document() {
        let header = header(DocumentKind::Implementation, 100);

        assert_eq!(header.check(DocumentKind::Implementation, 111), Ok(()));
    }

    #[test]
    fn header_refuses_a_later_minor_version() {
        let header = DocumentHeaderV1 { spec_minor: SPEC_MINOR + 1, ..header(DocumentKind::Implementation, 0) };

        assert_eq!(header.check(DocumentKind::Implementation, 11), Err(SpecError::UnsupportedVersion));
    }

    #[test]
    fn header_refuses_another_kind_and_another_length() {
        let header = header(DocumentKind::Interface, 0);

        assert_eq!(header.check(DocumentKind::Implementation, 11), Err(SpecError::WrongKind));
        assert_eq!(header.check(DocumentKind::Interface, 12), Err(SpecError::LengthMismatch));
    }
}
