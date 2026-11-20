//! The interface: inputs, outputs, a display, and post conditions.

mod compat;
mod validate;
mod view;
mod wire;

pub use compat::{check_minor_successor, CompatError};
pub use view::Interface;
pub use wire::{
    InputKindV1, InputV1, InterfaceDocV1, InterfaceExtensionV1, InterfaceLandedV1, InterfaceSuggestionsV1,
    LandedOutputV1, OutputV1, INTERFACE_READ, INTERFACE_SETTLES_LATER,
};
