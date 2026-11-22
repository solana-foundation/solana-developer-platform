use serde_json::{json, Value};

use sdp_intents_message::{LookupTable, WireMessage};
use sdp_intents_planner::json::{base58, verified_json};
use sdp_intents_planner::{verify_transaction_labeled, AccountMap, VerifiedTransaction, VerifyStep};
use sdp_intents_spec::Address;

use crate::{Input, InputError};
/// What the verifier needs next, or what it found.
#[derive(Debug)]
pub enum Step {
    Fetch(Vec<Address>),
    Verified(Box<VerifiedTransaction>),
}

#[derive(Debug)]
pub enum StepError {
    Input(InputError),
    Message(sdp_intents_message::MessageError),
    Verify(sdp_intents_planner::VerifyError),
}

impl StepError {
    fn code(&self) -> &'static str {
        match self {
            Self::Input(_) => "badInput",
            Self::Message(_) => "badMessage",
            Self::Verify(_) => "doesNotVerify",
        }
    }
}

impl core::fmt::Display for StepError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Input(error) => write!(f, "{error}"),
            Self::Message(error) => write!(f, "{error}"),
            Self::Verify(error) => write!(f, "the transaction does not verify: {error}"),
        }
    }
}

pub fn step(input: &Input) -> Result<Step, StepError> {
    let message = WireMessage::parse(&input.message).map_err(StepError::Message)?;
    let table_addresses = message.lookup_tables();
    let missing_tables: Vec<Address> =
        table_addresses.iter().filter(|address| input.account(address).is_none()).copied().collect();

    if !missing_tables.is_empty() {
        return Ok(Step::Fetch(missing_tables));
    }

    let tables = table_addresses
        .iter()
        .map(|address| LookupTable::read(*address, input.account(address).flatten()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(StepError::Message)?;

    let transaction = message.decode(&tables).map_err(StepError::Message)?;

    let mut accounts = AccountMap::default();
    let (addresses, fetched): (Vec<Address>, Vec<_>) = input.accounts.iter().cloned().unzip();
    accounts.insert_fetched(&addresses, fetched);

    let known: Vec<&[u8]> = input.intents.iter().map(Vec::as_slice).collect();

    match verify_transaction_labeled(&transaction, &accounts, &known, input.book.as_ref()).map_err(StepError::Verify)? {
        VerifyStep::Fetch(addresses) => Ok(Step::Fetch(addresses)),
        VerifyStep::Done(verified) => Ok(Step::Verified(verified)),
    }
}

pub(crate) fn step_json(bytes: &[u8]) -> Value {
    let answer = Input::parse(bytes).map_err(StepError::Input).and_then(|input| step(&input));

    match answer {
        Ok(Step::Fetch(addresses)) => json!({ "fetch": addresses.iter().map(base58).collect::<Vec<_>>() }),
        Ok(Step::Verified(verified)) => json!({ "verified": verified_json(&verified) }),
        Err(error) => json!({ "error": { "code": error.code(), "message": error.to_string() } }),
    }
}
