//! The registry program in LiteSVM: its instructions, then `verify_intent` for static and program
//! recipes against plans from the real planner.

mod administration;
mod client;
mod fixture;
mod flows;
mod guarded;
mod intents;
mod labels;
mod plans;
mod registry_client;
mod squads;
mod svm;
mod token;
mod upgrade;
mod verifier;
mod verify_program;
mod verify_remote;
mod verify_static;
