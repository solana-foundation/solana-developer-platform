use anchor_v2_testing::litesvm::LiteSVM;

use sdp_intents_planner::{
    verify_transaction_labeled, AccountMap, Transaction, VerifiedTransaction, VerifyError, VerifyStep,
};

use crate::fetch;
/// Verifies `transaction` as a signer does, answering each fetch from `svm`. The signer knows no
/// private intent and no flow's intent.
pub fn verify(svm: &LiteSVM, transaction: &Transaction) -> Result<VerifiedTransaction, VerifyError> {
    verify_known(svm, transaction, &[])
}

/// Verifies `transaction` as a signer that knows the whole intents in `known` does.
pub fn verify_known(
    svm: &LiteSVM,
    transaction: &Transaction,
    known: &[&[u8]],
) -> Result<VerifiedTransaction, VerifyError> {
    verify_labeled(svm, transaction, known, None)
}

/// [`verify_known`] for a signer whose messages print the labels of `book`.
pub fn verify_labeled(
    svm: &LiteSVM,
    transaction: &Transaction,
    known: &[&[u8]],
    book: Option<&sdp_intents_spec::Address>,
) -> Result<VerifiedTransaction, VerifyError> {
    let mut accounts = AccountMap::default();

    loop {
        match verify_transaction_labeled(transaction, &accounts, known, book)? {
            VerifyStep::Fetch(addresses) => {
                let fetched = addresses.iter().map(|address| fetch(svm, address)).collect();
                accounts.insert_fetched(&addresses, fetched);
            }
            VerifyStep::Done(verified) => return Ok(*verified),
        }
    }
}
