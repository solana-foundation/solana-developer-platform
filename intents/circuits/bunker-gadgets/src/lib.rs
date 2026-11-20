//! What the bunker's circuits share (`DESIGN.md`, 4.17): circom's Poseidon as the pool and
//! `sol_poseidon` compute it, SHA-512, Ed25519 of a whole message, the text commitment, a
//! transfer's masked values, the user tree, the shared owner's notes, and the spend circuits'
//! statement and body.

#![no_std]
#![allow(clippy::assign_op_pattern)]

mod constants;
pub mod ed25519;
pub mod notes;
pub mod poseidon;
pub mod sha512;
pub mod spend;
pub mod statement;
pub mod text;
pub mod transfer;
pub mod tree;
