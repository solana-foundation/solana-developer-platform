//! A static read (`DESIGN.md`, 4.20): each output of a read interface is bytes of an account. Spec
//! 1.1 adds the outputs table, in the extension area.

use bytemuck::{Pod, Zeroable};

use super::view::Implementation;
use super::wire::RecipeKind;
use crate::counts::check_index;
use crate::region::Region;
use crate::{PodU32, PoolRefV1, SpecError, TableRefV1};

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct ReadDocV1 {
    /// One [`ReadOutputV1`] for each output of the interface, in order.
    pub outputs: TableRefV1,
}

/// The output's type, from the interface, gives the length of the bytes at `offset`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct ReadOutputV1 {
    /// An account index.
    pub account: u8,
    /// An address index: the program that must own the account.
    pub owner: u8,
    pub offset: PodU32,
    /// The output's borsh value when the account does not exist. Empty when a missing account
    /// fails the read.
    pub absent: PoolRefV1,
}

impl<'a> Implementation<'a> {
    /// The outputs of a static read, or an empty table for another recipe.
    pub fn read_outputs(&self) -> Result<&'a [ReadOutputV1], SpecError> {
        if self.recipe()? != RecipeKind::Read {
            return Ok(&[]);
        }

        let doc: &ReadDocV1 = Region::new(self.extension()).fixed(0)?;

        self.table(doc.outputs)
    }

    pub(super) fn validate_read(&self) -> Result<(), SpecError> {
        let accounts = self.accounts()?.len();
        let addresses = self.addresses()?.len();
        let outputs = self.read_outputs()?;

        if outputs.is_empty() {
            return Err(SpecError::BadRecipe);
        }

        outputs.iter().try_for_each(|output| {
            check_index(output.account, accounts)?;
            check_index(output.owner, addresses)?;
            self.text(output.absent).map(|_| ())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layouts_are_pinned() {
        assert_eq!(core::mem::size_of::<ReadDocV1>(), 3);
        assert_eq!(core::mem::size_of::<ReadOutputV1>(), 10);
    }
}
