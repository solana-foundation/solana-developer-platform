//! Prepares intents against LiteSVM with the planner, as `sdp-intents-client` does against RPC, so a
//! program's tests run the same `prepare` that the service runs.
//!
//! ```no_run
//! use sdp_intents_program_testing::{definitions, prepare, send, svm, Documents};
//!
//! # fn run(intent: &str, fee_payer: &solana_address::Address, signers: &[&anchor_v2_testing::Keypair]) -> Result<(), Box<dyn std::error::Error>> {
//! let mut svm = svm()?;
//! let documents =
//!     Documents::compile(&[definitions::TOKEN_TRANSFER], &[definitions::SYSTEM_TRANSFER], intent, fee_payer)?;
//! let plan = prepare(&svm, &documents)?;
//! send(&mut svm, &plan, signers).map_err(|error| format!("{error:?}"))?;
//! # Ok(())
//! # }
//! ```
//!
//! A simulation runs as a legacy transaction with the ComputeBudget instructions of its budget
//! first, although LiteSVM 0.18 also runs v1 transactions. The planner checks only the plan's instructions,
//! so those instructions do not change a check.

mod convert;

use anchor_v2_testing::litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Message, VersionedMessage, VersionedTransaction};
use solana_signature::Signature;

use sdp_intents_compiler::Catalog;
use sdp_intents_message::{MessageVersion, WireMessage};
use sdp_intents_planner::{
    verify_transaction, Account, AccountMap, FlowStep, Instruction, IntentDocuments, Payers, Plan, PlanError,
    PlanRequest, Planner, RemoteAnswer, ReturnData, Simulation, SimulationResult, Step, Transaction,
    VerifiedTransaction, VerifyError, VerifyStep, Witness,
};
use sdp_intents_spec::Address;

use crate::convert::{instructions, solana_address};

/// The definitions of this repository, for a test catalog.
pub mod definitions {
    pub const TOKEN_TRANSFER: &str =
        include_str!("../../../definitions/solana.org/interfaces/token.transfer/1.0.0.json");
    pub const SYSTEM_TRANSFER: &str =
        include_str!("../../../definitions/solana.org/implementations/system-transfer/1.0.0.json");
    pub const SPL_TOKEN_TRANSFER: &str =
        include_str!("../../../definitions/solana.org/implementations/spl-token-transfer/1.0.0.json");
    pub const TOKEN_2022_TRANSFER: &str =
        include_str!("../../../definitions/solana.org/implementations/token-2022-transfer/1.0.0.json");
    pub const MULTISIG_APPROVE: &str =
        include_str!("../../../definitions/solana.org/interfaces/multisig.approve/1.0.0.json");
    pub const SQUADS_V4_APPROVE: &str =
        include_str!("../../../definitions/solana.org/implementations/squads-v4-approve/1.0.0.json");
    pub const MULTISIG_PROPOSE: &str =
        include_str!("../../../definitions/solana.org/interfaces/multisig.propose/1.0.0.json");
    pub const SQUADS_V4_PROPOSE: &str =
        include_str!("../../../definitions/solana.org/implementations/squads-v4-propose/1.0.0.json");
    pub const MULTISIG_EXECUTE: &str =
        include_str!("../../../definitions/solana.org/interfaces/multisig.execute/1.0.0.json");
    pub const SQUADS_V4_EXECUTE: &str =
        include_str!("../../../definitions/solana.org/implementations/squads-v4-execute/1.0.0.json");
}

/// A mainnet program that a test runs, from `<crate_dir>/fixtures/<file>`. The binaries stay out of
/// git: `just fetch-programs` in `intents` fetches them and checks their pinned hashes.
pub fn fixture_program(crate_dir: &str, file: &str) -> Result<Vec<u8>, String> {
    let path = std::path::Path::new(crate_dir).join("fixtures").join(file);

    std::fs::read(&path)
        .map_err(|error| format!("cannot read {}: {error}. Run `just fetch-programs` in intents.", path.display()))
}

/// A scratch address for the planner. LiteSVM holds no account there.
const SCRATCH: Address = Address([0x5c; 32]);

/// A LiteSVM that checks no signatures, as a simulation over RPC with `sigVerify` off, with
/// Lighthouse at its mainnet address for the assertions.
pub fn svm() -> Result<LiteSVM, String> {
    let mut svm = LiteSVM::new().with_sigverify(false);
    let lighthouse = fixture_program(env!("CARGO_MANIFEST_DIR"), "lighthouse.so")?;
    let address = solana_address(&sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM);
    svm.add_program(address, &lighthouse).map_err(|error| format!("{error:?}"))?;

    Ok(svm)
}

/// The three documents of one intent, compiled, and the account that pays for its plan.
pub struct Documents {
    pub interface: Vec<u8>,
    pub implementation: Vec<u8>,
    pub intent: Vec<u8>,
    pub fee_payer: Address,
}

impl Documents {
    /// Compiles the interfaces, then the implementations, then the intent, as `sdp-intents prepare`
    /// does. The error is the rendered findings.
    pub fn compile(
        interfaces: &[&str],
        implementations: &[&str],
        intent: &str,
        fee_payer: &solana_address::Address,
    ) -> Result<Self, String> {
        let mut catalog = ORGANIZATIONS.iter().try_fold(Catalog::default(), |catalog, name| {
            sdp_intents_registry_client::organization_address(name)
                .map(|publisher| catalog.with_publisher(name, publisher))
                .map_err(|error| error.to_string())
        })?;

        for text in interfaces {
            catalog.compile_interface(text).map_err(|report| report.render("interface.json", text))?;
        }

        for text in implementations {
            catalog.compile_implementation(text).map_err(|report| report.render("implementation.json", text))?;
        }

        let compiled = catalog.compile_intent(intent).map_err(|report| report.render("intent.json", intent))?;

        Ok(Self {
            interface: compiled.interface.bytes.clone(),
            implementation: compiled.implementation.bytes.clone(),
            intent: compiled.bytes,
            fee_payer: Address(fee_payer.to_bytes()),
        })
    }

    /// A plan of this intent alone. The fee payer pays the fee and the rent, with no priority fee.
    pub fn request(&self) -> PlanRequest<'_> {
        PlanRequest {
            intents: vec![self.as_intent()],
            payers: Payers { fee: &self.fee_payer, rent: &self.fee_payer },
            priority_fee_lamports: 0,
            valid_for_seconds: sdp_intents_compiler::DEFAULT_VALID_FOR_SECONDS,
            flow: None,
        }
    }

    pub fn as_intent(&self) -> IntentDocuments<'_> {
        IntentDocuments {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            witnesses: &[],
            stated_steps: &[],
        }
    }
}

impl Documents {
    /// This intent as the witness of another intent's output, with `rent_payer` paying its rent.
    pub fn as_witness(&self, rent_payer: Address) -> Witness<'_> {
        Witness {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            rent_payer,
            steps: &[],
        }
    }
}

/// [`prepare`] for an intent whose interface has intent outputs, with the witness of each.
pub fn prepare_witnessed(svm: &LiteSVM, documents: &Documents, witnesses: &[Witness<'_>]) -> Result<Plan, PlanError> {
    let request =
        PlanRequest { intents: vec![IntentDocuments { witnesses, ..documents.as_intent() }], ..documents.request() };

    prepare_request(svm, &request, Vec::new())
}

/// [`prepare`] for an intent that states a flow, with the flow's step intents in order.
pub fn prepare_stated(svm: &LiteSVM, documents: &Documents, stated_steps: &[Vec<u8>]) -> Result<Plan, PlanError> {
    let request =
        PlanRequest { intents: vec![IntentDocuments { stated_steps, ..documents.as_intent() }], ..documents.request() };

    prepare_request(svm, &request, Vec::new())
}

/// The instructions that the implementation built for the plan's first intent, without `verify_intent` and
/// the Lighthouse instructions around them.
pub fn built(plan: &Plan) -> &[Instruction] {
    plan.intents.first().and_then(|intent| plan.transaction.instructions.get(intent.span.clone())).unwrap_or_default()
}

/// Runs the planner for one intent, answering each fetch and each simulation from `svm`.
pub fn prepare(svm: &LiteSVM, documents: &Documents) -> Result<Plan, PlanError> {
    prepare_intents(svm, &[documents])
}

/// [`prepare`] for a plan of one or more intents, in order. The first intent's fee payer pays the
/// fee and the rent, with no priority fee.
pub fn prepare_intents(svm: &LiteSVM, intents: &[&Documents]) -> Result<Plan, PlanError> {
    prepare_answering(svm, intents, Vec::new())
}

/// [`prepare_intents`] for remote recipes: each call to an endpoint takes the next of `answers`.
pub fn prepare_answering(svm: &LiteSVM, intents: &[&Documents], answers: Vec<RemoteAnswer>) -> Result<Plan, PlanError> {
    let first = intents.first().ok_or(PlanError::NoIntents)?;
    let request =
        PlanRequest { intents: intents.iter().map(|documents| documents.as_intent()).collect(), ..first.request() };

    prepare_request(svm, &request, answers)
}

/// [`prepare`] for a step of `flow`.
pub fn prepare_flow_step(svm: &LiteSVM, step: &Documents, flow: FlowStep<'_>) -> Result<Plan, PlanError> {
    prepare_flow_steps(svm, &[step], flow)
}

/// [`prepare`] for consecutive steps of `flow` in one transaction, from `flow.step`.
pub fn prepare_flow_steps(svm: &LiteSVM, steps: &[&Documents], flow: FlowStep<'_>) -> Result<Plan, PlanError> {
    let first = steps.first().ok_or(PlanError::NoIntents)?;
    let intents = steps.iter().map(|documents| documents.as_intent()).collect();

    prepare_request(svm, &PlanRequest { intents, flow: Some(flow), ..first.request() }, Vec::new())
}

/// Runs the planner for `request`. Each call to an endpoint takes the next of `answers`.
pub fn prepare_request(
    svm: &LiteSVM,
    request: &PlanRequest<'_>,
    answers: Vec<RemoteAnswer>,
) -> Result<Plan, PlanError> {
    let mut answers = answers.into_iter();
    let mut planner = Planner::new(request, SCRATCH)?;
    let mut accounts = AccountMap::default();

    loop {
        match planner.next(&accounts)? {
            Step::Fetch(addresses) => {
                let fetched = addresses.iter().map(|address| fetch(svm, address)).collect();
                accounts.insert_fetched(&addresses, fetched);
            }
            Step::Simulate(simulation) => planner.simulated(simulate(svm, &simulation))?,
            Step::Call(_) | Step::Shield(_) => planner.called(answers.next().ok_or(PlanError::OutOfOrder)?)?,
            Step::Done(plan) => return Ok(*plan),
        }
    }
}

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
    let mut accounts = AccountMap::default();

    loop {
        match verify_transaction(transaction, &accounts, known)? {
            VerifyStep::Fetch(addresses) => {
                let fetched = addresses.iter().map(|address| fetch(svm, address)).collect();
                accounts.insert_fetched(&addresses, fetched);
            }
            VerifyStep::Done(verified) => return Ok(*verified),
        }
    }
}

/// The account at `address` in `svm`. A chain that holds no registry answers for `solana.org`
/// with the organization account that the registry would hold.
pub fn fetch(svm: &LiteSVM, address: &Address) -> Option<Account> {
    let account = svm.get_account(&solana_address(address)).map(|account| Account {
        owner: Address(account.owner.to_bytes()),
        lamports: account.lamports,
        data: account.data,
    });

    account.or_else(|| organization(address))
}

/// The organizations of `intents/definitions`, which publish the test documents.
const ORGANIZATIONS: [&str; 2] = ["solana.org", "ore.com"];

/// The account of an organization of `ORGANIZATIONS` as the registry lays it out: the
/// discriminator, the authority, the name's hash, the name's length, and the name in 64 bytes.
fn organization(address: &Address) -> Option<Account> {
    let organization = ORGANIZATIONS
        .into_iter()
        .find(|name| sdp_intents_registry_client::organization_address(name).is_ok_and(|found| found == *address))?;
    let name = organization.as_bytes();
    let length = u8::try_from(name.len()).ok()?;
    let padding = 64usize.checked_sub(name.len())?;

    Some(Account {
        owner: sdp_intents_registry_client::REGISTRY_PROGRAM,
        lamports: 1,
        data: [
            &sdp_intents_registry_client::ORGANIZATION_DISCRIMINATOR[..],
            &[0; 32],
            &sdp_intents_registry_client::name_hash(organization),
            &[length],
            name,
            &vec![0; padding],
        ]
        .concat(),
    })
}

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
        Some(&solana_address(&plan.transaction.fee_payer)),
        &blockhash,
    );
    let transaction = VersionedTransaction::try_new(VersionedMessage::Legacy(message), signers)
        .map_err(|error| SendError::Sign(error.to_string()))?;

    svm.send_transaction(transaction).map_err(|failed| SendError::Failed(Box::new(failed)))
}

/// The plan's landed transaction as RPC's `getTransaction` shows it: the logs and the inner
/// instructions that LiteSVM recorded, over the keys of the message that [`send`] signed. LiteSVM
/// records no token balances, so the transaction holds none.
pub fn landed(plan: &Plan, metadata: &TransactionMetadata) -> Result<sdp_intents_planner::LandedTransaction, String> {
    let message = Message::new(&instructions(&plan.transaction), Some(&solana_address(&plan.transaction.fee_payer)));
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
        Some(&solana_address(fee_payer)),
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

fn unsigned(svm: &LiteSVM, transaction: &sdp_intents_planner::Transaction) -> VersionedTransaction {
    let blockhash = svm.latest_blockhash();
    let message = Message::new_with_blockhash(
        &instructions(transaction),
        Some(&solana_address(&transaction.fee_payer)),
        &blockhash,
    );
    let signatures = vec![Signature::default(); usize::from(message.header.num_required_signatures)];

    VersionedTransaction { signatures, message: VersionedMessage::Legacy(message) }
}
