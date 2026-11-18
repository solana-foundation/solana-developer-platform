//! `solana.org/squads-v4-execute`: once the proposer approves, a keypair or a bunker executes the
//! stored transfer.

use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_squads::EXECUTE;

use super::*;
use crate::svm::send_plan;

#[test]
fn a_member_executes_a_transaction_that_the_message_names() {
    let (mut setup, executor) = keypair_setup(EXECUTE).unwrap();
    approve_as_proposer(&mut setup).unwrap();

    let plan = vote_plan(&setup, Vote::Execute, TRANSACTION_INDEX, &executor.pubkey()).unwrap();
    let expected = format!(
        "execute Squads transaction 1 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {}",
        setup.multisig, setup.voter, setup.to
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&executor]).unwrap();
    assert_eq!(lamports(&setup, &setup.to), SOL);
}

/// The bunker's owner reads the transfer in the text that they sign, and the bunker's vault runs it.
#[test]
fn a_bunker_executes_a_transaction_that_its_owner_read() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, EXECUTE).unwrap();
    approve_as_proposer(&mut setup).unwrap();

    let plan = vote_plan(&setup, Vote::Execute, TRANSACTION_INDEX, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let read = format!(
        "execute Squads transaction 1 of {} as {}: transfer 1 SOL from {VAULT_LABEL} to {} || ",
        setup.multisig,
        setup.voter_label(),
        setup.to
    );
    assert!(call.text.starts_with(&read), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(lamports(&setup, &setup.to), SOL);
}
