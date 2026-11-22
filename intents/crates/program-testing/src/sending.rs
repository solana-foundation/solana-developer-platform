use anchor_v2_testing::litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, VersionedMessage, VersionedTransaction};

use sdp_intents_message::{solana_address, MessageVersion, WireMessage};
use sdp_intents_planner::{Instruction, Plan, Transaction};
use sdp_intents_spec::Address;

use crate::convert::instructions;

#[derive(Debug)]
pub enum SendError {
    /// A signer is missing, or signs for no account of the transaction.
    Sign(String),
    Failed(Box<FailedTransactionMetadata>),
    /// The transaction is over the 4,096 bytes of a signed v1 transaction. LiteSVM runs it anyway,
    /// and a cluster refuses it.
    TooLarge(String),
}

/// Sends the plan's transaction, signed by `signers`.
pub fn send(svm: &mut LiteSVM, plan: &Plan, signers: &[&Keypair]) -> Result<TransactionMetadata, SendError> {
    check_v1_size(&plan.transaction)?;
    let blockhash = svm.latest_blockhash();
    let message = Message::new_with_blockhash(
        &instructions(&plan.transaction),
        Some(&solana_address(plan.transaction.fee_payer)),
        &blockhash,
    );

    let transaction = VersionedTransaction::try_new(VersionedMessage::Legacy(message), signers)
        .map_err(|error| SendError::Sign(error.to_string()))?;

    svm.send_transaction(transaction).map_err(|failed| SendError::Failed(Box::new(failed)))
}

/// Sends `instructions` in one transaction that `fee_payer` pays, signed by `signers`.
pub fn send_instructions(
    svm: &mut LiteSVM,
    fee_payer: &Address,
    instructions: &[Instruction],
    signers: &[&Keypair],
) -> Result<TransactionMetadata, SendError> {
    let transaction = sdp_intents_planner::Transaction {
        fee_payer: *fee_payer,
        instructions: instructions.to_vec(),
        budget: sdp_intents_planner::Budget::MAXIMUM,
        priority_fee_lamports: 0,
    };
    check_v1_size(&transaction)?;
    let message = Message::new_with_blockhash(
        &self::instructions(&transaction),
        Some(&solana_address(*fee_payer)),
        &svm.latest_blockhash(),
    );

    let transaction = VersionedTransaction::try_new(VersionedMessage::Legacy(message), signers)
        .map_err(|error| SendError::Sign(error.to_string()))?;

    svm.send_transaction(transaction).map_err(|failed| SendError::Failed(Box::new(failed)))
}

/// The size of `transaction` as a signed v1 transaction.
pub fn v1_size(transaction: &Transaction) -> Result<usize, String> {
    let message = WireMessage::compile(transaction, solana_hash::Hash::default(), MessageVersion::V1, &[])
        .map_err(|error| error.to_string())?;

    let signers = transaction.signers().len();

    message.signed(&vec![[0; 64]; signers]).map(|bytes| bytes.len()).map_err(|error| error.to_string())
}

/// LiteSVM runs a transaction of any size, so each send checks the limit that a cluster applies.
fn check_v1_size(transaction: &Transaction) -> Result<(), SendError> {
    let message = WireMessage::compile(transaction, solana_hash::Hash::default(), MessageVersion::V1, &[])
        .map_err(|error| SendError::TooLarge(error.to_string()))?;

    message.check_size().map_err(|error| SendError::TooLarge(error.to_string()))
}
