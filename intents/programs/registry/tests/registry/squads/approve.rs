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
        "approve Squads transaction 1 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {}; {NOT_CHECKED}\n\n",
        setup.multisig, setup.voter, setup.to
    );
    assert!(call.text.contains(&read), "{}", call.text);
    assert!(call.text.contains("\nNetwork: Mainnet\n\nNonce: 0\nValid from: "), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// A message fails at its expiry, regardless of its signature.
#[test]
fn a_bunker_refuses_an_expired_message() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    assert!(call.text.contains("\nValid from: "), "{}", call.text);
    let mut clock = setup.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp = i64::try_from(call.expires_at).unwrap();
    setup.svm.set_sysvar(&clock);

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(bunker::BunkerError::InvalidWindow), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// The signature binds the start of the validity window.
#[test]
fn a_bunker_refuses_a_changed_valid_from_time() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let other = call.text.replacen("Valid from: 1970-01-01T00:00:00Z", "Valid from: 1970-01-01T00:00:01Z", 1);
    assert_ne!(other, call.text);

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &other).unwrap_err();
    assert!(failed.is(RegistryError::WrongAuthorization), "{failed}");
}

/// The bunker refuses a valid signature of the text by a key other than its owner's.
#[test]
fn a_bunker_refuses_another_keys_signature() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();

    let failed = send_signed(&mut setup, &Keypair::new(), &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(RegistryError::WrongAuthorization), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// Display metadata does not change the canonical message that the registry verifies.
#[test]
fn display_metadata_cannot_change_the_authorized_message() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let signature: [u8; 64] = owner.sign_message(call.text.as_bytes()).into();
    let swapped = BunkerCall { text: call.text.replacen("transfer 1 SOL", "transfer 2 SOL", 1), ..call.clone() };
    assert_ne!(swapped.text, call.text);

    let relayer_address = spec_address(&relayer.pubkey());
    let transaction = bunker_call::signed_transaction(&swapped, &signature, &relayer_address).unwrap();
    send(&mut setup.svm, &relayer, &transaction.instructions, &[&relayer]).unwrap();
    assert_eq!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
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
    assert!(failed.is(RegistryError::WrongAuthorization), "{failed}");
    assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

#[test]
fn a_bunker_signature_binds_the_implementation_checks_and_network() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let plan = vote_plan(&setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    assert!(call.text.starts_with("solana.org/squads.v4.approve@1.0.0\n\n"));

    for original in ["solana.org/squads.v4.approve@1.0.0", "Checked: guarantees, instructions", "Network: Mainnet"] {
        let other = call.text.replacen(original, &format!("{original} altered"), 1);
        assert_ne!(other, call.text);
        let failed = send_signed(&mut setup, &owner, &relayer, &call, &other).unwrap_err();
        assert!(failed.is(RegistryError::WrongAuthorization), "{failed}");
        assert_ne!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
    }
}
