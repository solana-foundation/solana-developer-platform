use solana_hash::Hash;
use solana_message::v1;
use solana_message::v1::TransactionConfig;

use sdp_intents_planner::{AccountMeta, Instruction, Transaction};
use sdp_intents_spec::{AccountRole, Address};

use crate::MessageError;
pub fn solana_address(address: Address) -> solana_address::Address {
    solana_address::Address::new_from_array(address.0)
}

/// The v1 message of a transaction: what its signers sign.
pub fn v1_message(transaction: &Transaction, blockhash: Hash) -> Result<v1::Message, MessageError> {
    let instructions: Vec<solana_instruction::Instruction> =
        transaction.instructions.iter().map(solana_instruction).collect();
    let budget = transaction.budget;
    let config = TransactionConfig::empty()
        .with_priority_fee(transaction.priority_fee_lamports)
        .with_compute_unit_limit(budget.compute_unit_limit)
        .with_loaded_accounts_data_size_limit(budget.loaded_accounts_data_size_limit)
        .with_heap_size(budget.heap_size);

    v1::Message::try_compile_with_config(&solana_address(transaction.fee_payer), &instructions, blockhash, config)
        .map_err(|error| MessageError::Compile(format!("{error:?}")))
}

pub fn solana_instruction(instruction: &Instruction) -> solana_instruction::Instruction {
    let accounts = instruction
        .accounts
        .iter()
        .map(|meta| solana_instruction::AccountMeta {
            pubkey: solana_address(meta.address),
            is_signer: meta.role.signer(),
            is_writable: meta.role.writable(),
        })
        .collect();

    solana_instruction::Instruction {
        program_id: solana_address(instruction.program),
        accounts,
        data: instruction.data.clone(),
    }
}

/// The inverse of [`solana_instruction()`].
pub fn planner_instruction(instruction: &solana_instruction::Instruction) -> Instruction {
    let accounts = instruction
        .accounts
        .iter()
        .map(|meta| AccountMeta {
            address: Address(meta.pubkey.to_bytes()),
            role: AccountRole::new(meta.is_writable, meta.is_signer),
        })
        .collect();

    Instruction { program: Address(instruction.program_id.to_bytes()), accounts, data: instruction.data.clone() }
}
