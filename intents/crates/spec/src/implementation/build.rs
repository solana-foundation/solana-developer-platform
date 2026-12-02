//! Whether a program recipe's build is stable (`DESIGN.md`, 4.7.1): its builder reads only state that
//! the intent's signer controls, so the same inputs build the same instructions later. A multisig
//! stores a proposal's instructions and the registry builds them again when they run, so a proposal
//! takes only a stable build. The flag claims nothing that a check relies on. A wrong claim makes
//! the stored check fail when the transaction runs.
//!
//! Spec 1.5 adds it. Its fixed part follows the landed tables' fixed part in the extension area.

use bytemuck::{Pod, Zeroable};

use super::landed::LandedDocV1;
use super::names::NamesDocV1;
use super::view::Implementation;
use super::wire::RecipeKind;
use crate::region::Region;
use crate::{SpecError, BUILD_MINOR};

/// The program recipe's builder reads only state that the signer controls.
pub const BUILD_STABLE: u8 = 1;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct BuildDocV1 {
    pub flags: u8,
}

impl<'a> Implementation<'a> {
    /// A static recipe always builds the same instructions, and a program recipe does when it states
    /// [`BUILD_STABLE`]. Any other recipe is not stable.
    pub fn stable_build(&self) -> Result<bool, SpecError> {
        match self.recipe()? {
            RecipeKind::Static => Ok(true),
            RecipeKind::Program => Ok(self.build_doc()?.is_some_and(|build| build.flags & BUILD_STABLE != 0)),
            RecipeKind::Remote
            | RecipeKind::RemoteTransaction
            | RecipeKind::Shielded
            | RecipeKind::Flow
            | RecipeKind::Read
            | RecipeKind::RemoteOutputs => Ok(false),
        }
    }

    /// The build's fixed part, or none before spec 1.5.
    pub(crate) fn build_doc(&self) -> Result<Option<&'a BuildDocV1>, SpecError> {
        if self.spec_minor() < BUILD_MINOR {
            return Ok(None);
        }

        let offset = self
            .recipe_extension_len()?
            .saturating_add(core::mem::size_of::<NamesDocV1>())
            .saturating_add(core::mem::size_of::<LandedDocV1>());

        Region::new(self.extension()).fixed(offset).map(Some)
    }

    /// Only a program recipe states a flag, and it states no unknown bit.
    pub(super) fn validate_build(&self) -> Result<(), SpecError> {
        let Some(build) = self.build_doc()? else { return Ok(()) };
        let program = self.recipe()? == RecipeKind::Program;

        match build.flags & !BUILD_STABLE == 0 && (program || build.flags == 0) {
            true => Ok(()),
            false => Err(SpecError::BadRecipe),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_build_part_is_one_byte() {
        assert_eq!(core::mem::size_of::<BuildDocV1>(), 1);
    }
}
