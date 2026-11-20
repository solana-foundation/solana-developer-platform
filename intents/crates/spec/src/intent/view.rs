use super::wire::{IntentDocV1, IntentOptions};
use crate::document::{DocumentView, FixedPart};
use crate::{DocumentHeaderV1, DocumentIdV1, DocumentKind, PoolRefV1, SpecError};

/// An intent document that `parse` validated, borrowed from its bytes. `parse` checks only the
/// layout. The input values are checked against the interface by the code that binds the two.
#[derive(Clone, Copy)]
pub struct Intent<'a> {
    document: DocumentView<'a, IntentDocV1>,
}

impl FixedPart for IntentDocV1 {
    const KIND: DocumentKind = DocumentKind::Intent;

    fn header(&self) -> &DocumentHeaderV1 {
        &self.header
    }

    fn pool(&self) -> PoolRefV1 {
        self.pool
    }
}

impl<'a> Intent<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let intent = Self { document: DocumentView::parse(bytes)? };
        IntentOptions::from_flags(intent.fixed().flags)?;
        intent.inputs()?.iter().try_for_each(|input| intent.text(*input).map(|_| ()))?;

        Ok(intent)
    }

    fn fixed(&self) -> &'a IntentDocV1 {
        self.document.fixed()
    }

    pub fn interface(&self) -> &'a DocumentIdV1 {
        &self.fixed().interface
    }

    pub fn implementation(&self) -> &'a DocumentIdV1 {
        &self.fixed().implementation
    }

    pub fn options(&self) -> Result<IntentOptions, SpecError> {
        IntentOptions::from_flags(self.fixed().flags)
    }

    pub fn inputs(&self) -> Result<&'a [PoolRefV1], SpecError> {
        self.document.table(self.fixed().inputs)
    }

    /// The borsh bytes of input `index`.
    pub fn input(&self, index: u8) -> Result<&'a [u8], SpecError> {
        let range = self.inputs()?.get(usize::from(index)).ok_or(SpecError::BadIndex)?;

        self.text(*range)
    }

    /// Where input `index` sits in the intent's bytes, for a caller that blanks it in place.
    pub fn input_range(&self, index: u8) -> Result<core::ops::Range<usize>, SpecError> {
        let range = self.inputs()?.get(usize::from(index)).ok_or(SpecError::BadIndex)?;
        let start = usize::from(self.fixed().pool.offset.get())
            .checked_add(usize::from(range.offset.get()))
            .ok_or(SpecError::OutOfBounds)?;
        let end = start.checked_add(usize::from(range.len.get())).ok_or(SpecError::OutOfBounds)?;

        Ok(start..end)
    }

    fn text(&self, range: PoolRefV1) -> Result<&'a [u8], SpecError> {
        self.document.text(range)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::IntentFixture;

    #[test]
    fn reads_each_input_in_place() {
        let bytes = IntentFixture::token_transfer().build();
        let intent = Intent::parse(&bytes).unwrap();

        assert_eq!(intent.inputs().unwrap().len(), 5);
        assert_eq!(intent.input(3).unwrap(), 100_000_000u64.to_le_bytes());
        assert_eq!(intent.input(4).unwrap(), [0]);
        assert_eq!(intent.options(), Ok(IntentOptions::default()));
    }

    #[test]
    fn refuses_an_input_outside_the_pool() {
        let mut fixture = IntentFixture::token_transfer();
        fixture.inputs.last_mut().unwrap().len = 50.into();

        assert_eq!(Intent::parse(&fixture.build()).err(), Some(SpecError::OutOfBounds));
    }

    #[test]
    fn refuses_an_unknown_option() {
        let mut fixture = IntentFixture::token_transfer();
        fixture.flags = 0x10;

        assert_eq!(Intent::parse(&fixture.build()).err(), Some(SpecError::BadCode));
    }

    #[test]
    fn the_view_is_two_references() {
        assert_eq!(core::mem::size_of::<Intent>(), 3 * core::mem::size_of::<usize>());
    }
}
