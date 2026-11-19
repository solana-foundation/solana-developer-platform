use super::wire::{InputV1, InterfaceDocV1, InterfaceExtensionV1, InterfaceLandedV1, LandedOutputV1, OutputV1};
use crate::region::Region;
use crate::{
    Address, DocumentHeaderV1, DocumentIdV1, DocumentKind, LiteralV1, PoolRefV1, PostConditionV1, SpecError,
    TableRefV1, ValueRef, ValueRefV1, ValueSource,
};

/// The spec minor version that adds landed outputs.
pub(super) const LANDED_MINOR: u8 = 3;

/// An interface document that `parse` validated, borrowed from its bytes. It holds two references,
/// and each accessor returns entries in place.
#[derive(Clone, Copy)]
pub struct Interface<'a> {
    bytes: &'a [u8],
    fixed: &'a InterfaceDocV1,
}

impl<'a> Interface<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let interface = Self::parse_published(bytes)?;
        interface.validate()?;

        Ok(interface)
    }

    /// Reads the header and the fixed part, and skips the checks of [`Self::parse`]. Only for a
    /// document that the registry published: `publish` writes a version account once, after
    /// `parse` passes, and the account never changes. An accessor still fails on an index out
    /// of bounds.
    pub fn parse_published(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let header: &DocumentHeaderV1 = Region::new(bytes).fixed(0)?;
        header.check(DocumentKind::Interface, bytes.len())?;

        let body_end =
            DocumentHeaderV1::LEN.checked_add(usize::from(header.body_len.get())).ok_or(SpecError::LengthMismatch)?;
        let body = bytes.get(..body_end).ok_or(SpecError::Truncated)?;

        Ok(Self { bytes, fixed: Region::new(body).fixed(0)? })
    }

    /// The header and the body. The view keeps the whole document, and finds the body from the
    /// header.
    fn body(&self) -> &'a [u8] {
        let end = DocumentHeaderV1::LEN.saturating_add(usize::from(self.fixed.header.body_len.get()));

        self.bytes.get(..end).unwrap_or_default()
    }

    /// The fields of later minor versions: the output displays (spec 1.1).
    fn extension(&self) -> &'a [u8] {
        let end = DocumentHeaderV1::LEN.saturating_add(usize::from(self.fixed.header.body_len.get()));

        self.bytes.get(end..).unwrap_or_default()
    }

    pub(super) fn extension_fields(&self) -> Result<Option<&'a InterfaceExtensionV1>, SpecError> {
        match self.extension() {
            [] => Ok(None),
            extension => Region::new(extension).fixed(0).map(Some),
        }
    }

    /// The landed outputs' fixed part, after the output displays (spec 1.3).
    pub(super) fn landed_fields(&self) -> Result<Option<&'a InterfaceLandedV1>, SpecError> {
        if self.fixed.header.spec_minor < LANDED_MINOR {
            return Ok(None);
        }

        Region::new(self.extension()).fixed(core::mem::size_of::<InterfaceExtensionV1>()).map(Some)
    }

    /// The values that the intent reports after it lands, or none before spec 1.3.
    pub fn landed_outputs(&self) -> Result<&'a [LandedOutputV1], SpecError> {
        match self.landed_fields()? {
            Some(landed) => self.table(landed.landed_outputs),
            None => Ok(&[]),
        }
    }

    /// The mint of output `index`'s `amount` display, or source `None` when it has none.
    pub fn output_amount_mint(&self, index: u8) -> Result<ValueRef, SpecError> {
        let Some(extension) = self.extension_fields()? else {
            return Ok(ValueRef { source: ValueSource::None, index: 0 });
        };
        let mints: &[ValueRefV1] = self.table(extension.output_amount_mints)?;

        ValueRef::try_from(*mints.get(usize::from(index)).ok_or(SpecError::BadIndex)?)
    }

    pub(super) fn fixed(&self) -> &'a InterfaceDocV1 {
        self.fixed
    }

    pub fn id(&self) -> &'a DocumentIdV1 {
        &self.fixed.id
    }

    pub fn text(&self, range: PoolRefV1) -> Result<&'a [u8], SpecError> {
        Region::new(self.body()).pool(self.fixed.pool)?.get(range)
    }

    pub fn name(&self) -> Result<&'a [u8], SpecError> {
        self.text(self.fixed.name)
    }

    /// The template for people, such as `Send {i3} {i2} to {i1}`.
    pub fn display(&self) -> Result<&'a [u8], SpecError> {
        self.text(self.fixed.display)
    }

    /// Whether the provider settles the operation after the transaction.
    pub fn settles_later(&self) -> bool {
        self.fixed.flags & super::wire::INTERFACE_SETTLES_LATER != 0
    }

    /// Whether the interface reads chain state and builds no instructions.
    pub fn is_read(&self) -> bool {
        self.fixed.flags & super::wire::INTERFACE_READ != 0
    }

    pub fn inputs(&self) -> Result<&'a [InputV1], SpecError> {
        self.table(self.fixed.inputs)
    }

    pub fn outputs(&self) -> Result<&'a [OutputV1], SpecError> {
        self.table(self.fixed.outputs)
    }

    pub fn post_conditions(&self) -> Result<&'a [PostConditionV1], SpecError> {
        self.table(self.fixed.post_conditions)
    }

    pub fn addresses(&self) -> Result<&'a [Address], SpecError> {
        self.table(self.fixed.addresses)
    }

    pub fn literals(&self) -> Result<&'a [LiteralV1], SpecError> {
        self.table(self.fixed.literals)
    }

    fn table<T: bytemuck::Pod>(&self, table: TableRefV1) -> Result<&'a [T], SpecError> {
        Region::new(self.body()).table(table)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::InterfaceFixture;
    use crate::{BaseType, ValueRef, ValueSource};

    #[test]
    fn reads_the_token_transfer_interface() {
        let bytes = InterfaceFixture::token_transfer().build();
        let interface = Interface::parse(&bytes).unwrap();

        assert_eq!(interface.name().unwrap(), b"token.transfer");
        assert_eq!(interface.inputs().unwrap().len(), 5);

        let amount = interface.inputs().unwrap().get(3).unwrap();
        assert_eq!(interface.text(amount.name).unwrap(), b"amount");
        assert_eq!(amount.value_type().unwrap().base, BaseType::U64);
        assert_eq!(amount.amount_mint(), Ok(ValueRef { source: ValueSource::Input, index: 2 }));
        assert!(interface.inputs().unwrap().get(4).unwrap().optional());
    }

    #[test]
    fn the_view_is_two_references() {
        assert_eq!(core::mem::size_of::<Interface>(), 3 * core::mem::size_of::<usize>());
    }
}
