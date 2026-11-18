//! The builder ABI: what a builder instruction returns, in staged mode and in hashed mode. A builder
//! writes these layouts, and the service and `verify_intent` read them with the views.

mod indexed;
mod result;
mod stated;
mod wire;

pub use indexed::{IndexedHeaderV1, IndexedInstruction, IndexedInstructions, IndexedMetaV1};

pub use result::{HashedReady, Ready, ReadyInstruction, ReadyInstructions, Refused, StagedResult};
pub use stated::{StatedBuild, StatedStep, StatedSteps};
pub use wire::{
    AccountMetaV1, HashedReadyV1, InstructionHeaderV1, ReadyHeaderV1, ResultKind, ResultPointerV1, MAX_HASHED_TAIL,
    PAYER_RENT_PLACEHOLDER,
};
