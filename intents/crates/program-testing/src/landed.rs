use anchor_v2_testing::litesvm::types::TransactionMetadata;
use anchor_v2_testing::Message;

use sdp_intents_message::solana_address;
use sdp_intents_planner::Plan;
use sdp_intents_spec::Address;

use crate::convert::instructions;

/// The plan's landed transaction as RPC's `getTransaction` shows it: the logs and the inner
/// instructions that LiteSVM recorded, over the keys of the message that [`send`] signed. LiteSVM
/// records no token balances, so the transaction holds none.
pub fn landed(plan: &Plan, metadata: &TransactionMetadata) -> Result<sdp_intents_planner::LandedTransaction, String> {
    let message = Message::new(&instructions(&plan.transaction), Some(&solana_address(plan.transaction.fee_payer)));
    let keys: Vec<Address> = message.account_keys.iter().map(|key| Address(key.to_bytes())).collect();
    let programs: Vec<Address> = message
        .instructions
        .iter()
        .map(|instruction| keys.get(usize::from(instruction.program_id_index)).copied().unwrap_or_default())
        .collect();
    let inner: Vec<serde_json::Value> = metadata
        .inner_instructions
        .iter()
        .enumerate()
        .map(|(index, list)| {
            let instructions: Vec<serde_json::Value> = list
                .iter()
                .map(|inner| {
                    serde_json::json!({
                        "programIdIndex": inner.instruction.program_id_index,
                        "accounts": inner.instruction.accounts,
                        "data": bs58::encode(&inner.instruction.data).into_string(),
                        "stackHeight": inner.stack_height,
                    })
                })
                .collect();

            serde_json::json!({ "index": index, "instructions": instructions })
        })
        .collect();
    let answer = serde_json::json!({
        "slot": 0,
        "meta": { "err": null, "logMessages": metadata.logs, "innerInstructions": inner },
    });

    let message = sdp_intents_planner::LandedMessage { static_keys: &keys, programs: &programs };

    sdp_intents_planner::LandedTransaction::read(&answer, message)
}
