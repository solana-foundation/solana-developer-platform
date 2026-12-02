//! The implementation. `wire` holds the stored structs, with their decoders beside them in
//! `account` and `segment`. `view` finds tables in a document without copying them.

mod account;
mod binding;
mod build;
mod derived;
mod flow;
/// Offchain only: the compiler and the service prove a flow's guarantees. Its frame exceeds the SBF
/// stack limit.
#[cfg(not(target_os = "solana"))]
mod guarantees;
mod landed;
mod names;
mod payload;
mod read;
mod segment;
mod shielded;
mod validate;
mod view;
mod wire;

pub use account::AddressSource;
pub use binding::{check_step_binding, BindingError, StepBinding, RECOVERY_BIT};
pub use build::{BuildDocV1, BUILD_STABLE};
pub use derived::{DerivedStepIntent, StepVersions};
pub use flow::{
    ConditionKind, ConditionV1, DeclaredFlowTier, DocumentRefV1, FlowDocV1, StepInputV1, StepV1, StepValue, Submitter,
    NO_CONDITION, STEP_FACT_NULLIFIERS,
};
#[cfg(not(target_os = "solana"))]
pub use guarantees::{check_flow_guarantees, FlowDocuments, GuaranteeError, StepDocuments};
pub use landed::{
    EventCondition, EventFieldV1, EventFilterV1, EventLayout, EventType, EventTypeKind, EventTypeV1, EventV1,
    LandedDocV1, LandedKind, LandedSource, LandedV1, OutcomeOutputV1, OutcomeV1, MAX_EVENT_LAYOUT_NODES,
    PATH_SEPARATOR,
};
pub use names::{NameV1, NamesDocV1};
pub use read::{ReadDocV1, ReadOutputV1};
pub use segment::Segment;
pub use shielded::{ShieldedDocV1, ShieldedEntry, ShieldedProtocol};
pub use view::Implementation;
pub use wire::{
    AccountV1, AppliesKind, AppliesV1, Encoding, ImplementationDocV1, InstructionV1, OutputBindingV1, RecipeKind,
    SegmentV1,
};

#[cfg(test)]
pub(crate) use wire::{AccountSourceKind, SegmentSourceKind};
