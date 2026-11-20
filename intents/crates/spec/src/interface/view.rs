use super::wire::{
    InputKindV1, InputV1, InterfaceDocV1, InterfaceExtensionV1, InterfaceLandedV1, InterfaceSuggestionsV1,
    LandedOutputV1, OutputV1,
};
use crate::document::{DocumentView, FixedPart};
use crate::name::{DocumentName, NameHasher};
use crate::region::Region;
use crate::template::{Template, TemplateScope};
use crate::{
    Address, DocumentHeaderV1, DocumentIdV1, DocumentKind, LiteralV1, PoolRefV1, PostConditionV1, SpecError,
    TableRefV1, ValueRef, ValueRefV1, ValueSource, LANDED_MINOR, SUGGESTIONS_MINOR,
};

/// An interface document that `parse` validated, borrowed from its bytes. Each accessor returns
/// entries in place.
#[derive(Clone, Copy)]
pub struct Interface<'a> {
    document: DocumentView<'a, InterfaceDocV1>,
}

impl FixedPart for InterfaceDocV1 {
    const KIND: DocumentKind = DocumentKind::Interface;

    fn header(&self) -> &DocumentHeaderV1 {
        &self.header
    }

    fn pool(&self) -> PoolRefV1 {
        self.pool
    }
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
        Ok(Self { document: DocumentView::parse(bytes)? })
    }

    /// The fields of later minor versions: the output displays (spec 1.1).
    fn extension(&self) -> &'a [u8] {
        self.document.extension()
    }

    pub(crate) fn extension_fields(&self) -> Result<Option<&'a InterfaceExtensionV1>, SpecError> {
        match self.extension() {
            [] => Ok(None),
            extension => Region::new(extension).fixed(0).map(Some),
        }
    }

    /// The landed outputs' fixed part, after the output displays (spec 1.3).
    pub(crate) fn landed_fields(&self) -> Result<Option<&'a InterfaceLandedV1>, SpecError> {
        if self.fixed().header.spec_minor < LANDED_MINOR {
            return Ok(None);
        }

        Region::new(self.extension()).fixed(core::mem::size_of::<InterfaceExtensionV1>()).map(Some)
    }

    /// The suggestions' fixed part, after the landed outputs (spec 1.4).
    pub fn suggestions(&self) -> Result<Option<&'a InterfaceSuggestionsV1>, SpecError> {
        if self.fixed().header.spec_minor < SUGGESTIONS_MINOR {
            return Ok(None);
        }

        let offset =
            core::mem::size_of::<InterfaceExtensionV1>().saturating_add(core::mem::size_of::<InterfaceLandedV1>());

        Region::new(self.extension()).fixed(offset).map(Some)
    }

    /// The kind of the suggestions for each input that names one.
    pub fn input_kinds(&self) -> Result<&'a [InputKindV1], SpecError> {
        match self.suggestions()? {
            Some(suggestions) => self.table(suggestions.input_kinds),
            None => Ok(&[]),
        }
    }

    /// The kind of the suggestions for input `input`, such as `mint`.
    pub fn input_kind(&self, input: u8) -> Result<Option<&'a str>, SpecError> {
        let Some(entry) = self.input_kinds()?.iter().find(|entry| entry.input == input) else { return Ok(None) };

        core::str::from_utf8(self.text(entry.kind)?).map(Some).map_err(|_| SpecError::BadCode)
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

    pub(crate) fn fixed(&self) -> &'a InterfaceDocV1 {
        self.document.fixed()
    }

    pub fn id(&self) -> &'a DocumentIdV1 {
        &self.fixed().id
    }

    pub fn text(&self, range: PoolRefV1) -> Result<&'a [u8], SpecError> {
        self.document.text(range)
    }

    /// The name's bytes. Text that names the document uses [`Self::bound_name`].
    pub fn name(&self) -> Result<&'a [u8], SpecError> {
        self.text(self.fixed().name)
    }

    /// The name, checked against the id's name hash.
    pub fn bound_name<H: NameHasher>(&self) -> Result<DocumentName<'a>, SpecError> {
        DocumentName::bind::<H>(self.name()?, self.id())
    }

    /// The template for people, such as `Send {i3} {i2} to {i1}`.
    pub fn display(&self) -> Result<Template<'a>, SpecError> {
        Ok(Template::unchecked(self.text(self.fixed().display)?, TemplateScope::VALUES))
    }

    /// The message of a postcondition of this interface.
    pub fn post_condition_message(&self, condition: &PostConditionV1) -> Result<Template<'a>, SpecError> {
        Ok(Template::unchecked(self.text(condition.message)?, TemplateScope::VALUES))
    }

    /// Whether the provider settles the operation after the transaction.
    pub fn settles_later(&self) -> bool {
        self.fixed().flags & super::wire::INTERFACE_SETTLES_LATER != 0
    }

    /// Whether the interface reads chain state and builds no instructions.
    pub fn is_read(&self) -> bool {
        self.fixed().flags & super::wire::INTERFACE_READ != 0
    }

    pub fn inputs(&self) -> Result<&'a [InputV1], SpecError> {
        self.table(self.fixed().inputs)
    }

    pub fn outputs(&self) -> Result<&'a [OutputV1], SpecError> {
        self.table(self.fixed().outputs)
    }

    pub fn post_conditions(&self) -> Result<&'a [PostConditionV1], SpecError> {
        self.table(self.fixed().post_conditions)
    }

    pub fn addresses(&self) -> Result<&'a [Address], SpecError> {
        self.table(self.fixed().addresses)
    }

    pub fn literals(&self) -> Result<&'a [LiteralV1], SpecError> {
        self.table(self.fixed().literals)
    }

    fn table<T: bytemuck::Pod>(&self, table: TableRefV1) -> Result<&'a [T], SpecError> {
        self.document.table(table)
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
