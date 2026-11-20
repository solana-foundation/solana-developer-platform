//! The interface document as it is stored, and the decoders of its entries.

use bytemuck::{Pod, Zeroable};

use crate::{DocumentHeaderV1, DocumentIdV1, PoolRefV1, SpecError, TableRefV1, ValueRef, ValueRefV1, ValueType};

pub(crate) const INPUT_SIGNER: u8 = 1;
pub(crate) const INPUT_OPTIONAL: u8 = 2;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InterfaceDocV1 {
    pub header: DocumentHeaderV1,
    pub id: DocumentIdV1,
    pub name: PoolRefV1,
    pub display: PoolRefV1,
    pub inputs: TableRefV1,
    pub outputs: TableRefV1,
    pub post_conditions: TableRefV1,
    pub addresses: TableRefV1,
    pub literals: TableRefV1,
    pub pool: PoolRefV1,
    /// [`INTERFACE_SETTLES_LATER`], [`INTERFACE_READ`], or zero.
    pub flags: u8,
}

/// The interface is a request: the transaction moves the money in, and the provider settles the
/// rest later, outside the transaction (`DESIGN.md`, 4.15).
pub const INTERFACE_SETTLES_LATER: u8 = 1;

/// The interface reads chain state and builds no instructions (`DESIGN.md`, 4.20).
pub const INTERFACE_READ: u8 = 2;

/// Spec 1.1 adds it in the extension area, for an interface with an output that has an `amount`
/// display.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InterfaceExtensionV1 {
    /// One `ValueRefV1` for each output, in order: the mint of its `amount` display, or source
    /// `None`.
    pub output_amount_mints: TableRefV1,
}

/// Spec 1.3 adds it after `InterfaceExtensionV1`, which then names a display for every output.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InterfaceLandedV1 {
    pub landed_outputs: TableRefV1,
}

/// A value that the intent reports after its transaction lands, such as the shares that a deposit
/// minted. It is an accounting value: no check bounds it, so no postcondition or plan message names it.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct LandedOutputV1 {
    pub name: PoolRefV1,
    pub value_type: u8,
    /// The mint for an `amount` display, or source `None`.
    pub amount_mint: ValueRefV1,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InputV1 {
    pub name: PoolRefV1,
    pub value_type: u8,
    pub flags: u8,
    /// The mint for an `amount` display, or source `None`.
    pub amount_mint: ValueRefV1,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct OutputV1 {
    pub name: PoolRefV1,
    pub value_type: u8,
}

impl InputV1 {
    pub fn new(name: PoolRefV1, value_type: ValueType, signer: bool, optional: bool, amount_mint: ValueRefV1) -> Self {
        let flags = if signer { INPUT_SIGNER } else { 0 } | if optional { INPUT_OPTIONAL } else { 0 };

        Self { name, value_type: value_type.into(), flags, amount_mint }
    }

    pub fn signer(&self) -> bool {
        self.flags & INPUT_SIGNER != 0
    }

    pub fn optional(&self) -> bool {
        self.flags & INPUT_OPTIONAL != 0
    }

    pub fn value_type(&self) -> Result<ValueType, SpecError> {
        ValueType::try_from(self.value_type)
    }

    pub fn amount_mint(&self) -> Result<ValueRef, SpecError> {
        ValueRef::try_from(self.amount_mint)
    }
}

impl OutputV1 {
    pub fn value_type(&self) -> Result<ValueType, SpecError> {
        ValueType::try_from(self.value_type)
    }
}

/// Spec 1.4 adds it after `InterfaceLandedV1`: the labels list that suggests values for the inputs,
/// and the kind of entry that each input takes. A UI lists them. No message prints them, because the
/// list's owner can change them (`DESIGN.md`, 4.5).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InterfaceSuggestionsV1 {
    /// The organization that owns the list, or zero when the interface names none.
    pub owner: crate::Address,
    /// The list's name. Its SHA-256 is a seed of the list's address.
    pub name: PoolRefV1,
    pub input_kinds: TableRefV1,
}

/// The kind of the suggestions for one input, such as `kamino.vault`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct InputKindV1 {
    pub input: u8,
    pub kind: PoolRefV1,
}

impl LandedOutputV1 {
    pub fn value_type(&self) -> Result<ValueType, SpecError> {
        ValueType::try_from(self.value_type)
    }

    pub fn amount_mint(&self) -> Result<ValueRef, SpecError> {
        ValueRef::try_from(self.amount_mint)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::size_of;

    #[test]
    fn layouts_are_pinned() {
        assert_eq!(size_of::<InputV1>(), 8);
        assert_eq!(size_of::<OutputV1>(), 5);
        assert_eq!(size_of::<InterfaceExtensionV1>(), 3);
        assert_eq!(size_of::<InterfaceLandedV1>(), 3);
        assert_eq!(size_of::<LandedOutputV1>(), 7);
        assert_eq!(size_of::<InterfaceSuggestionsV1>(), 39);
        assert_eq!(size_of::<InputKindV1>(), 5);
    }
}
