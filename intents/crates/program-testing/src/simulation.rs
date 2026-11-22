use crate::convert;
use anchor_v2_testing::litesvm::types::TransactionMetadata;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Message, VersionedMessage, VersionedTransaction};
use solana_signature::Signature;

use sdp_intents_message::solana_address;
use sdp_intents_planner::{ReturnData, Simulation, SimulationResult};
use sdp_intents_spec::Address;

use crate::convert::instructions;

use crate::fetch;
/// Simulates as an RPC does with `sigVerify` off, and returns the observed accounts after the run.
pub fn simulate(svm: &LiteSVM, simulation: &Simulation) -> SimulationResult {
    let transaction = unsigned(svm, &simulation.transaction);

    match svm.simulate_transaction(transaction) {
        Ok(info) => {
            let after = |address: &Address| {
                let post = info.post_accounts.iter().find(|(key, _)| key.to_bytes() == address.0);

                match post {
                    Some((_, account)) => convert::post_account(account),
                    None => fetch(svm, address),
                }
            };

            SimulationResult { accounts: simulation.observe.iter().map(after).collect(), ..result(&info.meta) }
        }

        Err(failed) => SimulationResult { error: Some(format!("{:?}", failed.err)), ..result(&failed.meta) },
    }
}

fn result(meta: &TransactionMetadata) -> SimulationResult {
    let return_data = (!meta.return_data.data.is_empty()).then(|| ReturnData {
        program: Address(meta.return_data.program_id.to_bytes()),
        data: meta.return_data.data.clone(),
    });

    SimulationResult {
        error: None,
        logs: meta.logs.clone(),
        return_data,
        accounts: Vec::new(),
        units_consumed: Some(meta.compute_units_consumed),
        loaded_accounts_data_size: Some(meta.loaded_accounts_data_size),
        fee: Some(meta.fee),
    }
}

fn unsigned(svm: &LiteSVM, transaction: &sdp_intents_planner::Transaction) -> VersionedTransaction {
    let blockhash = svm.latest_blockhash();
    let message = Message::new_with_blockhash(
        &instructions(transaction),
        Some(&solana_address(transaction.fee_payer)),
        &blockhash,
    );

    let signatures = vec![Signature::default(); usize::from(message.header.num_required_signatures)];

    VersionedTransaction { signatures, message: VersionedMessage::Legacy(message) }
}
