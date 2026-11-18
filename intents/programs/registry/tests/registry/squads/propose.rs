//! `solana.org/squads-v4-propose`: a keypair or a bunker proposes the transfer at the next index.
//! The stored transaction then holds the intent, so a vote on it plans with the same witness.

use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_squads::{EXECUTE, INITIATE, VOTE};

use super::*;
use crate::svm::send_plan;

#[test]
fn a_member_proposes_a_transaction_that_the_message_names() {
    let (mut setup, proposer) = keypair_setup(INITIATE | VOTE).unwrap();

    let plan = propose_plan(&setup, &proposer.pubkey()).unwrap();
    let expected = format!(
        "propose Squads transaction 2 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {}",
        setup.multisig, setup.voter, setup.to
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&proposer]).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(ACTIVE));

    let vote = vote_plan_of(&setup, Vote::Approve, NEXT_INDEX, &proposer.pubkey(), Transfer::Static).unwrap();
    send_plan(&mut setup.svm, &vote, &[&proposer]).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(APPROVED));
}

/// The test builder builds the stated transfer, over a round that asks for an extra account. The
/// planner passes its build to the Squads builder, which checks it against the test builder. The
/// proposal is then approved and executed, with the test builder's transfer as the witness.
#[test]
fn a_member_proposes_an_intent_that_a_builder_builds() {
    let (mut setup, member) = keypair_setup(INITIATE | VOTE | EXECUTE).unwrap();

    let plan = propose_plan_of(&setup, &member.pubkey(), Transfer::Builder).unwrap();
    let expected = format!("propose Squads transaction 2 of {}", setup.multisig);
    assert!(plan.message.contains(&expected), "{}", plan.message);
    assert!(plan.message.contains(&format!("transfer 1 SOL from {VAULT_LABEL} to {}", setup.to)), "{}", plan.message);
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();

    let vote = vote_plan_of(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey(), Transfer::Builder).unwrap();
    send_plan(&mut setup.svm, &vote, &[&member]).unwrap();
    let execute = vote_plan_of(&setup, Vote::Execute, NEXT_INDEX, &member.pubkey(), Transfer::Builder).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();

    assert_eq!(lamports(&setup, &setup.to), SOL);
}

/// The bunker's owner reads the transfer in the text that they sign, and the relayer pays the rent.
#[test]
fn a_bunker_proposes_a_transaction_that_its_owner_read() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, INITIATE).unwrap();

    let plan = propose_plan(&setup, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let read = format!(
        "propose Squads transaction 2 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {} || ",
        setup.multisig,
        setup.voter_label(),
        setup.to
    );
    assert!(call.text.starts_with(&read), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(ACTIVE));
}

/// The intent in `verify_intent` states 2 SOL, so the builder compiles another message than the
/// transaction's `vault_transaction_create` holds.
#[test]
fn verify_intent_refuses_a_proposal_of_another_intent() {
    let (mut setup, proposer) = keypair_setup(INITIATE).unwrap();
    let plan = propose_plan(&setup, &proposer.pubkey()).unwrap();

    let mut lying = plan.clone();
    let verify = &mut lying.transaction.instructions[plan.intents[0].verify.unwrap()].data;
    assert_eq!(replace_all(verify, &SOL.to_le_bytes(), &(2 * SOL).to_le_bytes()), 1);

    let failed = send_plan(&mut setup.svm, &lying, &[&proposer]).unwrap_err();
    assert!(failed.is(registry::RegistryError::WrongInstructionsHash), "{failed}");
    assert_eq!(proposal_status(&setup, NEXT_INDEX), None);
}

/// The planner's build of the stated intent and the stored transaction both state 2 SOL. The registry
/// calls the stated intent's builder, which builds 1 SOL.
#[test]
fn verify_intent_refuses_a_stated_build_that_its_builder_does_not_build() {
    let (mut setup, proposer) = keypair_setup(INITIATE).unwrap();
    let plan = propose_plan_of(&setup, &proposer.pubkey(), Transfer::Builder).unwrap();
    let transfer_data = |lamports: u64| [&[2, 0, 0, 0][..], &lamports.to_le_bytes()].concat();

    let mut lying = plan.clone();
    let replaced: usize = lying
        .transaction
        .instructions
        .iter_mut()
        .map(|instruction| replace_all(&mut instruction.data, &transfer_data(SOL), &transfer_data(2 * SOL)))
        .sum();
    assert_eq!(replaced, 2);

    let failed = send_plan(&mut setup.svm, &lying, &[&proposer]).unwrap_err();
    assert!(failed.is(registry::RegistryError::WrongStatedBuild), "{failed}");
    assert_eq!(proposal_status(&setup, NEXT_INDEX), None);
}

/// A bunker's proposal of a transfer that the test builder builds runs three programs deep: the
/// bunker, the registry, and the Squads builder or the test builder.
#[test]
fn a_bunker_proposes_an_intent_that_a_builder_builds() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, INITIATE).unwrap();

    let plan = propose_plan_of(&setup, &relayer.pubkey(), Transfer::Builder).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    assert!(call.text.contains(&format!("transfer 1 SOL from {VAULT_LABEL} to {}", setup.to)), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(ACTIVE));
}
