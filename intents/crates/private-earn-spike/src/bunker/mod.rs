//! A bunker owner's private spends through the ring program (`DESIGN.md`, 4.17). The owner's
//! wallet signs two things: the Privacy Rings derivation message once, and the text of each spend.
//! Anyone else builds and pays for the rest. The circuits bind every note to the owner, so whoever
//! builds a spend can neither take nor lock the owner's notes.
//!
//! A spend goes in four steps: [`spend::SpendPlan`] proves the pool's spend, [`witness`] builds the
//! circuit's inputs, the owner signs the padded text, and [`prove`] proves the circuit.

pub mod chain;
pub mod field;
pub mod notes;
pub mod owner;
pub mod program;
pub mod prove;
pub mod spend;
pub mod tree;
pub mod witness;

#[cfg(test)]
mod tests;
