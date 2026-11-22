use crate::solana_address;

use solana_message::v1;

use sdp_intents_planner::{Budget, Transaction, COMPUTE_BUDGET_PROGRAM};

use crate::{solana_instruction, MessageError};
pub(crate) const MICRO_LAMPORTS_PER_LAMPORT: u128 = 1_000_000;
pub(crate) const DEFAULT_HEAP_SIZE: u32 = 32 * 1024;
/// A budget and the total priority fee in lamports.
pub(crate) struct Funded {
    pub(crate) budget: Budget,
    pub(crate) priority_fee_lamports: u64,
}

pub(crate) fn v1_budget(config: &v1::TransactionConfig) -> Funded {
    Funded {
        budget: Budget {
            compute_unit_limit: config.compute_unit_limit.unwrap_or_default(),
            loaded_accounts_data_size_limit: config.loaded_accounts_data_size_limit.unwrap_or_default(),
            heap_size: config.heap_size.unwrap_or_default(),
        },
        priority_fee_lamports: config.priority_fee.unwrap_or_default(),
    }
}

/// What the ComputeBudget instructions of a legacy or v0 message request. The runtime refuses a
/// transaction that requests one value twice, so decoding refuses it too.
#[derive(Default)]
pub(crate) struct BudgetRequests {
    heap_size: Option<u32>,
    compute_unit_limit: Option<u32>,
    micro_lamports_per_unit: Option<u64>,
    loaded_accounts_data_size_limit: Option<u32>,
}

impl BudgetRequests {
    pub(crate) fn with(self, data: &[u8]) -> Result<Self, MessageError> {
        let twice = || MessageError::Decode("a ComputeBudget instruction requests a value twice".into());
        let unknown = || MessageError::Decode("a ComputeBudget instruction does not decode".into());
        let u32_of = |rest: &[u8]| <[u8; 4]>::try_from(rest).map(u32::from_le_bytes).map_err(|_| unknown());

        match data.split_first() {
            Some((1, rest)) if self.heap_size.is_none() => Ok(Self { heap_size: Some(u32_of(rest)?), ..self }),
            Some((2, rest)) if self.compute_unit_limit.is_none() => {
                Ok(Self { compute_unit_limit: Some(u32_of(rest)?), ..self })
            }
            Some((3, rest)) if self.micro_lamports_per_unit.is_none() => {
                let price = <[u8; 8]>::try_from(rest).map(u64::from_le_bytes).map_err(|_| unknown())?;

                Ok(Self { micro_lamports_per_unit: Some(price), ..self })
            }
            Some((4, rest)) if self.loaded_accounts_data_size_limit.is_none() => {
                Ok(Self { loaded_accounts_data_size_limit: Some(u32_of(rest)?), ..self })
            }
            Some((1..=4, _)) => Err(twice()),
            _ => Err(unknown()),
        }
    }

    /// The runtime charges the price for each unit of the limit, rounded up to a lamport. With a
    /// price and no limit, the fee depends on the runtime's default limit, so decoding refuses it.
    pub(crate) fn budget(self) -> Result<Funded, MessageError> {
        let priority_fee_lamports = match (self.micro_lamports_per_unit, self.compute_unit_limit) {
            (None | Some(0), _) => 0,
            (Some(_), None) => {
                return Err(MessageError::Decode("the message sets a compute unit price and no limit".into()));
            }
            (Some(price), Some(limit)) => {
                let micro_lamports = u128::from(price).saturating_mul(u128::from(limit));

                u64::try_from(micro_lamports.div_ceil(MICRO_LAMPORTS_PER_LAMPORT)).unwrap_or(u64::MAX)
            }
        };

        let budget = Budget {
            compute_unit_limit: self.compute_unit_limit.unwrap_or_default(),
            loaded_accounts_data_size_limit: self.loaded_accounts_data_size_limit.unwrap_or_default(),
            heap_size: self.heap_size.unwrap_or_default(),
        };

        Ok(Funded { budget, priority_fee_lamports })
    }
}

/// The ComputeBudget instructions of the transaction's budget and priority fee, then its own
/// instructions.
pub(crate) fn budgeted_instructions(
    transaction: &Transaction,
) -> Result<Vec<solana_instruction::Instruction>, MessageError> {
    let budget = transaction.budget;
    let fee = transaction.priority_fee_lamports;

    if fee > 0 && budget.compute_unit_limit == 0 {
        return Err(MessageError::Compile("a priority fee needs a compute unit limit".into()));
    }

    let price = u128::from(fee)
        .saturating_mul(MICRO_LAMPORTS_PER_LAMPORT)
        .checked_div(u128::from(budget.compute_unit_limit))
        .unwrap_or_default();
    let requests = [
        (budget.compute_unit_limit > 0).then(|| [&[2][..], &budget.compute_unit_limit.to_le_bytes()].concat()),
        (fee > 0).then(|| [&[3][..], &u64::try_from(price).unwrap_or(u64::MAX).to_le_bytes()].concat()),
        (budget.loaded_accounts_data_size_limit > 0)
            .then(|| [&[4][..], &budget.loaded_accounts_data_size_limit.to_le_bytes()].concat()),
        (budget.heap_size > DEFAULT_HEAP_SIZE).then(|| [&[1][..], &budget.heap_size.to_le_bytes()].concat()),
    ];
    let budget_instructions = requests.into_iter().flatten().map(|data| solana_instruction::Instruction {
        program_id: solana_address(COMPUTE_BUDGET_PROGRAM),
        accounts: Vec::new(),
        data,
    });

    Ok(budget_instructions.chain(transaction.instructions.iter().map(solana_instruction)).collect())
}
