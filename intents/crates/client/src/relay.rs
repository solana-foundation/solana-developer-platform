//! A relayed transaction: a program checks onchain the text that its owner signed, and the fee
//! payer only pays. The bunker's `execute` and the ring program's private instructions are relayed.
//! A relayer's wallet signs one only in the shape that [`Relay::parse`] accepts, which it reads
//! from the transaction itself. A caller's list of instructions to accept unverified never applies
//! to a transaction that calls a relay program, so a service cannot append an instruction that the
//! fee payer then signs.

use sdp_intents_planner::{AccountMeta, Instruction, Transaction};
use sdp_intents_spec::{AccountRole, Address};

use crate::bunker::BUNKER_PROGRAM;
use crate::ClientError;

/// The programs whose instructions check their owner's signed text onchain.
pub const RELAY_PROGRAMS: [Address; 2] = [BUNKER_PROGRAM, sdp_intents_bunker_text::PRIVATE_EARN_PROGRAM];

/// A transaction of relay instructions alone. [`Relay::parse`] is its one constructor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Relay {
    fee_payer: Address,
}

impl Relay {
    /// `None` when no instruction calls a relay program. Otherwise every instruction is a
    /// ComputeBudget instruction or a relay program's, and the fee payer signs only as the payer
    /// that a relay instruction names. A relay program checks onchain what the rest does.
    pub fn parse(transaction: &Transaction) -> Result<Option<Self>, ClientError> {
        if !transaction.instructions.iter().any(calls_relay_program) {
            return Ok(None);
        }

        if let Some(position) = transaction
            .instructions
            .iter()
            .position(|instruction| !instruction.is_budget() && !calls_relay_program(instruction))
        {
            return Err(ClientError::Relay(format!("instruction {position} calls no relay program")));
        }

        let signs_for_another = transaction
            .instructions
            .iter()
            .flat_map(|instruction| &instruction.accounts)
            .any(|meta| signs(meta) && meta.address != transaction.fee_payer);

        if signs_for_another {
            return Err(ClientError::Relay("an instruction needs a signer other than the fee payer".to_owned()));
        }

        Ok(Some(Self { fee_payer: transaction.fee_payer }))
    }

    /// The one key that a relayer's wallet signs with.
    pub fn fee_payer(&self) -> &Address {
        &self.fee_payer
    }
}

fn calls_relay_program(instruction: &Instruction) -> bool {
    RELAY_PROGRAMS.contains(&instruction.program)
}

fn signs(meta: &AccountMeta) -> bool {
    match meta.role {
        AccountRole::ReadonlySigner | AccountRole::WritableSigner => true,
        AccountRole::Readonly | AccountRole::Writable => false,
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_planner::Budget;

    use super::*;

    const FEE_PAYER: Address = Address([1; 32]);
    const OTHER: Address = Address([2; 32]);

    fn instruction(program: Address, signer: Address) -> Instruction {
        Instruction {
            program,
            accounts: vec![AccountMeta { address: signer, role: AccountRole::WritableSigner }],
            data: vec![],
        }
    }

    fn transaction(instructions: Vec<Instruction>) -> Transaction {
        Transaction { fee_payer: FEE_PAYER, instructions, budget: Budget::MAXIMUM, priority_fee_lamports: 0 }
    }

    #[test]
    fn reads_a_bunker_execute_paid_by_the_fee_payer() {
        let relayed = transaction(vec![instruction(BUNKER_PROGRAM, FEE_PAYER)]);

        assert_eq!(Relay::parse(&relayed).unwrap().map(|relay| *relay.fee_payer()), Some(FEE_PAYER));
    }

    #[test]
    fn a_transaction_that_calls_no_relay_program_is_no_relay() {
        let plain = transaction(vec![instruction(Address([0; 32]), FEE_PAYER)]);

        assert_eq!(Relay::parse(&plain).unwrap(), None);
    }

    /// A service appends a transfer from the fee payer to a relayed transaction (F57).
    #[test]
    fn refuses_an_instruction_beside_a_relay_instruction() {
        let token_program = Address([6; 32]);
        let appended = transaction(vec![instruction(BUNKER_PROGRAM, FEE_PAYER), instruction(token_program, FEE_PAYER)]);

        assert!(Relay::parse(&appended).is_err());
    }

    #[test]
    fn refuses_a_relay_instruction_that_another_key_signs() {
        let relayed = transaction(vec![instruction(sdp_intents_bunker_text::PRIVATE_EARN_PROGRAM, OTHER)]);

        assert!(Relay::parse(&relayed).is_err());
    }
}
