//! `solana.org/squads.v4.approve`: a keypair or a bunker votes for the stored transfer.

use anchor_v2_testing::{Keypair, Signer};
use registry::RegistryError;
use sdp_intents_planner::PlanError;
use sdp_intents_program_testing::prepare_witnessed;
use sdp_intents_squads::{self as squads, VOTE};

use super::*;
use crate::intents::spec_address;
use crate::svm::send_plan;

#[test]
fn a_member_approves_a_transaction_that_the_message_names() {
    let (mut setup, voter) = keypair_setup(VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &voter.pubkey()).unwrap();
    let expected = format!(
        "approve Squads transaction 1 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {}",
        setup.multisig, setup.voter, setup.to
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    let verified = sdp_intents_program_testing::verify(&setup.svm, &plan.transaction).unwrap();
    assert_eq!(verified.message, plan.message);

    send_plan(&mut setup.svm, &plan, &[&voter]).unwrap();
    assert_eq!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

#[test]
fn the_planner_refuses_a_witness_that_the_transaction_does_not_hold() {
    let (setup, voter) = keypair_setup(VOTE).unwrap();
    let approve = vote_documents(&setup, Vote::Approve, TRANSACTION_INDEX, &voter.pubkey()).unwrap();
    let witness = witness_documents(&setup, Transfer::Static, 2 * SOL).unwrap();

    let refused = prepare_witnessed(&setup.svm, &approve, &[witness.as_witness(spec_address(&setup.vault))]);

    assert!(matches!(refused, Err(PlanError::WitnessDiffers)), "{refused:?}");
}

/// The witness that `verify_intent` carries sends 2 SOL in its intent and its instructions, so it
/// builds, and its message form differs from the stored transaction's.
#[test]
fn verify_intent_refuses_a_witness_that_the_transaction_does_not_hold() {
    let (mut setup, voter) = keypair_setup(VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &voter.pubkey()).unwrap();

    let mut lying = plan.clone();
    let verify = &mut lying.transaction.instructions[plan.intents[0].verify.unwrap()].data;
    let replaced = replace_all(verify, &SOL.to_le_bytes(), &(2 * SOL).to_le_bytes());
    assert_eq!(replaced, 2);

    let failed = send_plan(&mut setup.svm, &lying, &[&voter]).unwrap_err();
    assert!(failed.is(RegistryError::WitnessDiffers), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// A stored transaction that changes after the plan gives the builder another output.
#[test]
fn verify_intent_refuses_a_transaction_that_changed_after_the_plan() {
    let (mut setup, voter) = keypair_setup(VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &voter.pubkey()).unwrap();

    let multisig = spec_address(&setup.multisig);
    let transaction = solana(&squads::transaction_address(&multisig, TRANSACTION_INDEX).unwrap());
    let mut account = setup.svm.get_account(&transaction).unwrap();
    assert_eq!(replace_all(&mut account.data, &SOL.to_le_bytes(), &(2 * SOL).to_le_bytes()), 1);
    setup.svm.set_account(transaction, account).unwrap();

    let failed = send_plan(&mut setup.svm, &plan, &[&voter]).unwrap_err();
    assert!(failed.is(RegistryError::WrongOutputs), "{failed}");
}

/// The bunker's owner reads the stored transaction in the text that they sign, and the bunker's
/// vault votes. Anyone sends it.
#[test]
fn a_bunker_approves_a_transaction_that_its_owner_read() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();

    let read = format!(
        "approve Squads transaction 1 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {} || ",
        setup.multisig, setup.voter, setup.to
    );
    assert!(call.text.starts_with(&read), "{}", call.text);
    assert!(call.text.contains(" || bunker on mainnet | nonce 0 | expires "), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// The owner signed the text when the SlotHashes sysvar held its slot. Once the sysvar no longer
/// holds it, the bunker refuses the text, whatever its expiry says.
#[test]
fn a_bunker_refuses_a_text_whose_slot_is_no_longer_recent() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    assert!(call.text.contains(&format!(" | after slot {RECENT_SLOT} ")), "{}", call.text);

    hold_only_slot(&mut setup.svm, RECENT_SLOT + 512).unwrap();

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(bunker::BunkerError::StaleText), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// A text signed before its slot cannot know the slot's hash. The bunker refuses one whose hash is
/// not the hash that the sysvar holds.
#[test]
fn a_bunker_refuses_a_text_that_names_another_hash_of_its_slot() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let guessed = RecentSlot { slot: RECENT_SLOT, hash: Keypair::new().pubkey().to_bytes() };
    let guessed_text = sdp_intents_bunker_text::bunker_suffix("mainnet", 0, 0, &guessed);
    let [guessed_hash, real_hash] = [&guessed_text, &call.text].map(|text| text.rsplit(' ').next().unwrap_or_default());
    let other = format!("{}{guessed_hash}", call.text.strip_suffix(real_hash).unwrap_or_default());
    assert_ne!(other, call.text);

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &other).unwrap_err();
    assert!(failed.is(bunker::BunkerError::WrongText), "{failed}");
}

/// The bunker refuses a valid signature of the text by a key other than its owner's.
#[test]
fn a_bunker_refuses_another_keys_signature() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();

    let failed = send_signed(&mut setup, &Keypair::new(), &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(bunker::BunkerError::WrongSignature), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// The text travels beside the signature in `execute`'s data, so a relayer can swap it. The owner's
/// signature of one text does not pass with another.
#[test]
fn a_bunker_refuses_the_owners_signature_beside_other_text() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let signature: [u8; 64] = owner.sign_message(call.text.as_bytes()).into();
    let swapped = BunkerCall { text: call.text.replacen("transfer 1 SOL", "transfer 2 SOL", 1), ..call.clone() };
    assert_ne!(swapped.text, call.text);

    let relayer_address = spec_address(&relayer.pubkey());
    let transaction = bunker_call::signed_transaction(&swapped, &signature, &relayer_address).unwrap();
    let failed = send(&mut setup.svm, &relayer, &transaction.instructions, &[&relayer]).unwrap_err();
    assert!(failed.is(bunker::BunkerError::WrongSignature), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// The owner signed a text that names another transaction, so the bunker refuses to vote.
#[test]
fn a_bunker_refuses_a_text_that_names_another_transaction() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let other = call.text.replacen("transfer 1 SOL", "transfer 2 SOL", 1);
    assert_ne!(other, call.text);

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &other).unwrap_err();
    assert!(failed.is(bunker::BunkerError::WrongText), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}
