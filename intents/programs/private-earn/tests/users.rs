//! The user tree in LiteSVM, with the `private` build from `target/deploy/private`: each leaf
//! registers once, its registration keeps the root that it made, and a spend's root check reads
//! that registration.

#![cfg(feature = "private")]

mod common;

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::{Address, Discriminator, Id};
use anchor_v2_testing::{Keypair, Signer};
use common::{debug, discriminator, pda, vec_bytes, Refused, TestRing, Tested, SOL};
use private_earn::{
    PrivateEarnError, RegistrationV1, DEPTH, REGISTRATION_SEED, USERS_SEED, USER_RECORD_SEED, USER_REGISTRY,
};
use sdp_intents_bunker_proof::{tree_node, RECOVERY_FIELDS};
use sdp_intents_inner_intent::SLOT_HASHES;
use solana_account::Account;

const PROGRAM: &[u8] = include_bytes!("../../target/deploy/private/private_earn.so");
const REGISTER_PROOF: &[u8; 256] = include_bytes!("../../../circuits/bunker-register/verifier/proof.solana.bin");
const REGISTER_PUBLIC: &[u8; 32] =
    include_bytes!("../../../circuits/bunker-register/verifier/public_inputs.solana.bin");

/// The discriminator, then the next index.
const NEXT_INDEX: core::ops::Range<usize> = 8..12;
/// The discriminator, then the leaf, then the root.
const REGISTRATION_ROOT: core::ops::Range<usize> = 40..72;

const RECENT_SLOT: u64 = 5;

type Root = [u8; 32];

struct Ring(TestRing);

impl Ring {
    fn new() -> Tested<Self> {
        let mut ring = Self(TestRing::new(PROGRAM)?);
        ring.init_users()?;

        Ok(ring)
    }

    fn init_users(&mut self) -> Tested {
        let accounts = vec![
            AccountMeta::new(self.0.payer.pubkey(), true),
            AccountMeta::new(users(), false),
            AccountMeta::new_readonly(anchor_lang::programs::System::id(), false),
        ];
        let data = discriminator("init_users").to_vec();

        self.0.send(Instruction { program_id: private_earn::ID, accounts, data }).map(drop).map_err(debug)
    }

    /// Registers the proof's leaf, paid by `payer`.
    fn register(&mut self, payer: &Keypair) -> Result<u64, Refused> {
        let data = [&discriminator("register")[..], &leaf(), &vec_bytes(REGISTER_PROOF)?].concat();
        let accounts = vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(users(), false),
            AccountMeta::new(registration(&leaf()), false),
            AccountMeta::new_readonly(anchor_lang::programs::System::id(), false),
        ];

        self.0.send_signed(Instruction { program_id: private_earn::ID, accounts, data }, &[payer])
    }

    fn next_index(&self) -> Tested<u32> {
        let account = self.0.svm.get_account(&users()).ok_or("the user tree is missing")?;
        let bytes = account.data.get(NEXT_INDEX).and_then(|bytes| bytes.try_into().ok()).ok_or("no next index")?;

        Ok(u32::from_le_bytes(bytes))
    }

    fn kept_root(&self, leaf: &Root) -> Tested<Root> {
        let account = self.0.svm.get_account(&registration(leaf)).ok_or("the registration is missing")?;

        account.data.get(REGISTRATION_ROOT).and_then(|root| root.try_into().ok()).ok_or_else(|| "no root".to_owned())
    }

    /// An account of the program at the registration address of `leaf`, with `data`.
    fn set_registration(&mut self, leaf: &Root, data: Vec<u8>) -> Tested<Address> {
        let address = registration(leaf);
        let account = Account { lamports: SOL, data, owner: private_earn::ID, ..Account::default() };
        self.0.svm.set_account(address, account).map_err(debug)?;

        Ok(address)
    }

    /// A `transfer_private` to a registered recipient whose proof names `root`, with `kept` the
    /// registration that it passes. The proof is zeros, so the program refuses it at the root
    /// check or at the proof.
    fn transfer_naming(&mut self, root: &Root, kept: &Address) -> Tested<Refused> {
        let recipient = [1u8; 32];
        let record = self.set_user_record(&recipient)?;
        self.0.set_recent_slot(RECENT_SLOT)?;

        let expiry = u64::MAX.to_le_bytes();
        let keys_and_salt = [0; 33 + 16];
        let no_legs_or_hashes = [0, 0, 0];
        let output_to_recipient = [&[1][..], &[0; 32], &[0], &recipient, &[0]].concat();
        let no_messages = [0];
        let private_tx_hash = [0; 32];
        let spend =
            [&expiry[..], &keys_and_salt, &no_legs_or_hashes, &output_to_recipient, &no_messages, &private_tx_hash]
                .concat();

        let private = [&[0; 256][..], root, &[0; 32 * RECOVERY_FIELDS]].concat();
        let data = [
            &discriminator("transfer_private")[..],
            &vec_bytes(&spend)?,
            &vec_bytes(&private)?,
            &RECENT_SLOT.to_le_bytes(),
        ]
        .concat();

        let accounts = vec![
            AccountMeta::new_readonly(pda(private_earn::OWNER_SEED), false),
            AccountMeta::new_readonly(pda(private_earn::RING_AUTH_SEED), false),
            AccountMeta::new_readonly(*kept, false),
            AccountMeta::new_readonly(record, false),
            AccountMeta::new_readonly(SLOT_HASHES, false),
        ];

        match self.0.send(Instruction { program_id: private_earn::ID, accounts, data }) {
            Ok(_) => Err("the program accepted a zero proof".to_owned()),
            Err(refused) => Ok(refused),
        }
    }

    /// The pool's user record of `owner`, with a zero nullifier key.
    fn set_user_record(&mut self, owner: &[u8; 32]) -> Tested<Address> {
        let (record, bump) = Address::find_program_address(&[USER_RECORD_SEED, owner], &USER_REGISTRY);
        let data = [&[1u8][..], owner, &[bump], &[0; 32], &[0; 34]].concat();
        let account = Account { lamports: SOL, data, owner: USER_REGISTRY, ..Account::default() };
        self.0.svm.set_account(record, account).map_err(debug)?;

        Ok(record)
    }
}

/// A registration keeps the root that its leaf made, and the tree counts the leaf.
#[test]
fn a_registration_keeps_its_root() -> Tested {
    let mut ring = Ring::new()?;
    let payer = ring.0.funded()?;

    let units = ring.register(&payer).map_err(debug)?;
    assert_eq!(ring.next_index()?, 1);
    assert_eq!(ring.kept_root(&leaf())?, root_after_one_leaf()?);
    println!("register costs {units} compute units");

    Ok(())
}

/// The proof's one public input is the leaf, so anyone can send a landed `register` again. The
/// second call fails at the registration's `init`, and the tree keeps one leaf.
#[test]
fn a_replayed_registration_fails() -> Tested {
    let mut ring = Ring::new()?;
    let first = ring.0.funded()?;
    let replayer = ring.0.funded()?;
    ring.register(&first).map_err(debug)?;

    let replayed = ring.register(&replayer);
    assert!(replayed.is_err(), "the program took the same leaf twice");
    assert_eq!(ring.next_index()?, 1);
    assert_eq!(ring.kept_root(&leaf())?, root_after_one_leaf()?);

    Ok(())
}

/// A proof's root must be the one that the passed registration keeps. No later registration
/// changes it, so a proof made against it stays valid.
#[test]
fn a_spend_checks_its_root_against_the_registration() -> Tested {
    let mut ring = Ring::new()?;
    let data = [RegistrationV1::DISCRIMINATOR, &[3; 32], &[4; 32]].concat();
    let kept = ring.set_registration(&[3; 32], data)?;

    let other = ring.transfer_naming(&[9; 32], &kept)?;
    assert!(other.is(PrivateEarnError::UnknownRoot), "{other:?}");

    let held = ring.transfer_naming(&[4; 32], &kept)?;
    assert!(held.is(PrivateEarnError::ProofRefused), "{held:?}");

    Ok(())
}

/// An account of the program that is not a registration keeps no root.
#[test]
fn a_spend_refuses_a_root_from_another_account() -> Tested {
    let mut ring = Ring::new()?;
    let forged = ring.set_registration(&[5; 32], [&[0u8; 8][..], &[5; 32], &[4; 32]].concat())?;

    let refused = ring.transfer_naming(&[4; 32], &forged)?;
    assert!(!refused.is(PrivateEarnError::ProofRefused), "{refused:?}");

    Ok(())
}

/// The root of a tree that holds only the registration's leaf.
fn root_after_one_leaf() -> Tested<Root> {
    let hash = |left: &Root, right: &Root| tree_node(left, right).map_err(debug);
    let mut empty = [0u8; 32];
    let mut node = leaf();

    for _ in 0..DEPTH {
        node = hash(&node, &empty)?;
        empty = hash(&empty, &empty)?;
    }

    Ok(node)
}

/// The registration proof's one public input, big-endian.
fn leaf() -> Root {
    let mut leaf = *REGISTER_PUBLIC;
    leaf.reverse();
    leaf
}

fn users() -> Address {
    Address::find_program_address(&[USERS_SEED], &private_earn::ID).0
}

fn registration(leaf: &Root) -> Address {
    Address::find_program_address(&[REGISTRATION_SEED, leaf], &private_earn::ID).0
}
