//! Lays out a document: the fixed part, then each table in the order that the caller adds it, then
//! the pool.
//!
//! An offset, a count, or an index that does not fit its field marks the writer as overflowed, and
//! [`Writer::finish`] then returns [`Overflow`] in place of the bytes. A value that does not fit
//! therefore never reaches a document, whichever limit the compiler forgets to check.

use bytemuck::{bytes_of, cast_slice, Pod};

use sdp_intents_spec::wire::{
    DocumentHeaderV1, DocumentKind, PodU16, PoolRefV1, RangeV1, TableRefV1, BUILD_MINOR, EXTENSION_MINOR, LANDED_MINOR,
    MAGIC, NAMES_MINOR, SPEC_MAJOR, SPEC_MINOR, SUGGESTIONS_MINOR,
};
use sdp_intents_spec::Address;

/// A field that a value did not fit, such as `a table's count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Overflow(pub &'static str);

/// The first overflow, which [`Writer::finish`] reports.
#[derive(Clone, Copy, Debug, Default)]
struct Overflowed(Option<Overflow>);

impl Overflowed {
    fn u8(&mut self, value: usize, field: &'static str) -> u8 {
        u8::try_from(value).unwrap_or_else(|_| {
            self.0 = self.0.or(Some(Overflow(field)));
            0
        })
    }

    fn u16(&mut self, value: usize, field: &'static str) -> PodU16 {
        PodU16::new(u16::try_from(value).unwrap_or_else(|_| {
            self.0 = self.0.or(Some(Overflow(field)));
            0
        }))
    }
}

#[derive(Debug, Default)]
pub struct Pool {
    bytes: Vec<u8>,
    overflowed: Overflowed,
}

impl Pool {
    pub fn add(&mut self, bytes: &[u8]) -> PoolRefV1 {
        let range = PoolRefV1 {
            offset: self.overflowed.u16(self.bytes.len(), "a pool offset"),
            len: self.overflowed.u16(bytes.len(), "a pool length"),
        };
        self.bytes.extend_from_slice(bytes);

        range
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }
}

/// The addresses table. An address that is already in the table keeps its index.
#[derive(Debug, Default)]
pub struct AddressTable {
    addresses: Vec<Address>,
    overflowed: Overflowed,
}

impl AddressTable {
    pub fn index(&mut self, address: Address) -> u8 {
        let index = self.addresses.iter().position(|known| *known == address).unwrap_or_else(|| {
            self.addresses.push(address);
            self.addresses.len().saturating_sub(1)
        });

        self.overflowed.u8(index, "an address index")
    }

    /// Appends `addresses` as one run, even when some are already in the table, and returns the run.
    /// `invokesOnly` names its programs as a range, so its addresses must be consecutive.
    pub fn push_run(&mut self, addresses: &[Address]) -> RangeV1 {
        let first = self.overflowed.u8(self.addresses.len(), "an address index");
        self.addresses.extend_from_slice(addresses);

        RangeV1 { first, count: self.overflowed.u8(addresses.len(), "a run of addresses") }
    }

    pub fn as_slice(&self) -> &[Address] {
        &self.addresses
    }
}

pub struct Writer {
    bytes: Vec<u8>,
    fixed_len: usize,
    extension: Vec<u8>,
    /// The lowest spec minor version that holds the fields written so far.
    spec_minor: u8,
    overflowed: Overflowed,
}

impl Writer {
    pub fn new<Fixed: Pod>() -> Self {
        let fixed_len = core::mem::size_of::<Fixed>();

        Self {
            bytes: vec![0; fixed_len],
            fixed_len,
            extension: Vec::new(),
            spec_minor: 0,
            overflowed: Overflowed::default(),
        }
    }

    pub fn table<T: Pod>(&mut self, entries: &[T]) -> TableRefV1 {
        let table = TableRefV1 {
            offset: self.overflowed.u16(self.bytes.len(), "a table offset"),
            count: self.overflowed.u8(entries.len(), "a table's count"),
        };
        self.bytes.extend_from_slice(cast_slice(entries));

        table
    }

    /// The addresses table, and any index of it that did not fit.
    pub fn addresses(&mut self, addresses: &AddressTable) -> TableRefV1 {
        self.overflowed.0 = self.overflowed.0.or(addresses.overflowed.0);

        self.table(&addresses.addresses)
    }

    /// The pool, and any offset into it that did not fit.
    pub fn pool(&mut self, pool: &Pool) -> PoolRefV1 {
        self.overflowed.0 = self.overflowed.0.or(pool.overflowed.0);
        let range = PoolRefV1 {
            offset: self.overflowed.u16(self.bytes.len(), "the pool's offset"),
            len: self.overflowed.u16(pool.bytes.len(), "the pool's length"),
        };
        self.bytes.extend_from_slice(&pool.bytes);

        range
    }

    /// The fixed part of the extension area, which only fields of a later minor version use.
    pub fn extension<Fixed: Pod>(&mut self, fixed: &Fixed) {
        self.extension = bytes_of(fixed).to_vec();
        self.spec_minor = self.spec_minor.max(EXTENSION_MINOR);
    }

    /// The names' fixed part, after the recipe's in the extension area (spec 1.2).
    pub fn names<Fixed: Pod>(&mut self, fixed: &Fixed) {
        self.extension.extend_from_slice(bytes_of(fixed));
        self.spec_minor = self.spec_minor.max(NAMES_MINOR);
    }

    /// The landed part's fixed part, after the names' in an implementation and after the output
    /// displays in an interface (spec 1.3). The caller writes each earlier part first.
    pub fn landed<Fixed: Pod>(&mut self, fixed: &Fixed) {
        self.extension.extend_from_slice(bytes_of(fixed));
        self.spec_minor = LANDED_MINOR;
    }

    /// An implementation's build, after its landed part (spec 1.5).
    pub fn build<Fixed: Pod>(&mut self, fixed: &Fixed) {
        self.extension.extend_from_slice(bytes_of(fixed));
        self.spec_minor = BUILD_MINOR;
    }

    /// An interface's suggestions, after its landed part (spec 1.4).
    pub fn suggestions<Fixed: Pod>(&mut self, fixed: &Fixed) {
        self.extension.extend_from_slice(bytes_of(fixed));
        self.spec_minor = SUGGESTIONS_MINOR;
    }

    /// A document states the lowest minor version that holds its fields, so the bytes of a document
    /// that uses no later field do not change.
    pub fn header(&mut self, kind: DocumentKind) -> DocumentHeaderV1 {
        DocumentHeaderV1 {
            magic: MAGIC,
            spec_major: SPEC_MAJOR,
            spec_minor: self.spec_minor.min(SPEC_MINOR),
            kind: kind.into(),
            body_len: self.overflowed.u16(self.bytes.len().saturating_sub(DocumentHeaderV1::LEN), "the body's length"),
            extension_len: self.overflowed.u16(self.extension.len(), "the extension's length"),
        }
    }

    /// Writes the fixed part over the zeros at the start, and returns the document, or the first
    /// field that a value did not fit.
    pub fn finish<Fixed: Pod>(mut self, fixed: &Fixed) -> Result<Vec<u8>, Overflow> {
        if let Some(overflow) = self.overflowed.0 {
            return Err(overflow);
        }

        if let Some(start) = self.bytes.get_mut(..self.fixed_len) {
            start.copy_from_slice(bytes_of(fixed));
        }

        self.bytes.extend_from_slice(&self.extension);
        Ok(self.bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_keeps_its_first_index() {
        let mut table = AddressTable::default();

        assert_eq!(table.index(Address([1; 32])), 0);
        assert_eq!(table.index(Address([2; 32])), 1);
        assert_eq!(table.index(Address([1; 32])), 0);
    }

    #[test]
    fn a_count_that_does_not_fit_fails_the_document() {
        let mut writer = Writer::new::<[u8; 4]>();
        writer.table(&[0u8; 256]);

        assert_eq!(writer.finish(&[0u8; 4]), Err(Overflow("a table's count")));

        let mut addresses = AddressTable::default();
        (0..=255u8).for_each(|byte| assert_eq!(addresses.index(Address([byte; 32])), byte));
        let mut writer = Writer::new::<[u8; 4]>();
        writer.addresses(&addresses);

        assert_eq!(writer.finish(&[0u8; 4]), Err(Overflow("a table's count")));
    }
}
