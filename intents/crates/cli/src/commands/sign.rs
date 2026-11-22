//! `sdp-intents verify` and `sdp-intents send`: act as the signer of a plan that `prepare` printed.
//! Both render the message from the compiled transaction and the registry, never from the plan, and
//! list each instruction that no segment holds. A plan of instructions alone compiles to a
//! transaction of `--version`, with a recent blockhash.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::Value;

use sdp_intents_client::{json, plan_request, remote, Client, Keypair, MessageVersion};
use sdp_intents_planner::json::presigned_from_json;
use sdp_intents_planner::{Budget, ProviderSignature, Transaction, VerifiedTransaction};
use sdp_intents_spec::Address;

use crate::args::{address, keypair};
use crate::lint::Outcome;
use crate::tree::Tree;

#[derive(clap::Args)]
pub struct VerifyArgs {
    /// The plan, as `prepare` prints it.
    plan: PathBuf,

    #[arg(long)]
    rpc: String,

    /// The definitions that a provider's transaction is planned again against.
    #[arg(long, default_value = "definitions")]
    root: PathBuf,

    #[command(flatten)]
    compile: CompileArgs,
}

/// How a plan of instructions alone compiles to a transaction.
#[derive(clap::Args)]
pub struct CompileArgs {
    /// The version of the transaction: `legacy`, `0`, or `1`.
    #[arg(long, default_value = "1", value_parser = parse_version)]
    version: MessageVersion,

    /// A lookup table of a v0 transaction. Repeat it for each table.
    #[arg(long = "lookup-table", value_parser = address)]
    lookup_tables: Vec<Address>,
}

#[derive(clap::Args)]
pub struct SendArgs {
    /// The plan, as `prepare` prints it.
    plan: PathBuf,

    #[arg(long)]
    rpc: String,

    /// A keypair of a signer that the transaction needs. Repeat it for each signer.
    #[arg(long = "keypair", required = true)]
    keypairs: Vec<PathBuf>,

    /// Sends a transaction whose message the transaction does not prove, or that holds instructions
    /// that no segment holds.
    #[arg(long)]
    allow_unverified: bool,

    #[arg(long, default_value = "definitions")]
    root: PathBuf,

    #[command(flatten)]
    compile: CompileArgs,
}

/// A plan file: the message that the service rendered, the compiled message, and, for a provider's
/// transaction, its signatures and the request that it answers.
struct PlanFile {
    message: String,
    compiled: Vec<u8>,
    presigned: Vec<ProviderSignature>,
    request: Option<Value>,
    /// The plan's whole intents and its flow's, which a private intent's message and a flow's
    /// part render from.
    intents: Vec<Vec<u8>>,
}

/// What the signer reviewed: the outcome, and the bytes and the provider's signatures that the
/// review covers. `send` signs these bytes, never the plan file's.
struct Reviewed {
    outcome: Outcome,
    message: Vec<u8>,
    presigned: Vec<ProviderSignature>,
}

pub fn verify(args: &VerifyArgs) -> Result<Outcome, String> {
    let client = Client::new(&args.rpc);
    let plan = read_plan(&args.plan, &client, &args.compile)?;

    Ok(reviewed(plan, &client, &args.root)?.outcome)
}

pub fn send(args: &SendArgs) -> Result<Outcome, String> {
    let client = Client::new(&args.rpc);
    let plan = read_plan(&args.plan, &client, &args.compile)?;
    let reviewed = reviewed(plan, &client, &args.root)?;

    if reviewed.outcome == Outcome::Findings && !args.allow_unverified {
        return Err("the transaction does not prove the plan. Pass --allow-unverified to send it anyway.".into());
    }

    let keypairs = args.keypairs.iter().map(|path| keypair(path)).collect::<Result<Vec<Keypair>, _>>()?;
    let signers: Vec<&Keypair> = keypairs.iter().collect();
    let signature =
        client.send_presigned(&reviewed.message, &signers, &reviewed.presigned).map_err(|error| error.to_string())?;

    println!("sent {signature}");

    Ok(Outcome::Clean)
}

/// A provider's transaction holds no `verify_intent`, so the signer plans the request again with the
/// transaction as the endpoint's answer, which checks every postcondition in a new simulation.
/// That replan fails unless the request's recipe consumes these exact bytes, so a plan file that
/// claims provider signatures cannot pass off a request that plans without them. Any other
/// transaction proves its message through its `verify_intent`.
fn reviewed(plan: PlanFile, client: &Client, root: &Path) -> Result<Reviewed, String> {
    if plan.presigned.is_empty() {
        let known: Vec<&[u8]> = plan.intents.iter().map(Vec::as_slice).collect();
        let book = sdp_intents_client::json::book(plan.request.as_ref().and_then(|request| request.get("labels")))?;
        let verified =
            client.verify_message(&plan.compiled, &known, book.as_ref()).map_err(|error| error.to_string())?;
        let outcome = report(&plan, &verified);

        return Ok(Reviewed { outcome, message: plan.compiled, presigned: Vec::new() });
    }

    let request = plan.request.as_ref().ok_or("the plan of a provider's transaction has no request")?;
    let text = serde_json::to_string(request).map_err(|error| error.to_string())?;
    let tree = Tree::read(root)?;
    let checked = crate::lint::check(&tree).map_err(|findings| findings.render(crate::output::Format::Human))?;
    let catalog = checked.catalog();
    let text = match crate::prepare::in_base_units(client, catalog, &text)? {
        crate::prepare::BaseUnits::Rewritten(text) => text,
        crate::prepare::BaseUnits::Findings(report) => return Err(report.render("request", &text)),
    };

    let compiled_request = catalog.compile_plan(&text).map_err(|report| report.render("request", &text))?;
    let verified = client
        .verify_provider_transaction(&plan_request(&compiled_request), &plan.compiled, plan.presigned)
        .map_err(|error| error.to_string())?;

    let matches = verified.message() == plan.message;

    println!("{}", verified.message());
    println!("A new simulation of the provider's transaction checks every guarantee. Nothing onchain checks them.");
    println!("{}", if matches { "The message matches the plan." } else { "The message differs from the plan." });

    Ok(Reviewed {
        outcome: if matches { Outcome::Clean } else { Outcome::Findings },
        message: verified.signable_message().to_vec(),
        presigned: verified.presigned().to_vec(),
    })
}
/// Prints what the transaction proves. A message that differs from the plan's, or an instruction
/// that no segment holds, is a finding.
fn report(plan: &PlanFile, verified: &VerifiedTransaction) -> Outcome {
    let matches = verified.message == plan.message;

    println!("{}", verified.message);
    println!("{}", if matches { "The message matches the plan." } else { "The message differs from the plan." });
    verified.unverified.iter().for_each(|position| println!("instruction {position} is in no segment"));

    match matches && verified.unverified.is_empty() {
        true => Outcome::Clean,
        false => Outcome::Findings,
    }
}

/// The plan at `path`. A plan of instructions alone compiles here, as `compile` says, and the
/// command prints the message so that another verifier can read the same bytes.
fn read_plan(path: &Path, client: &Client, compile: &CompileArgs) -> Result<PlanFile, String> {
    let text = std::fs::read_to_string(path).map_err(|error| format!("cannot read `{}`: {error}", path.display()))?;
    let value: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    let message = value.get("message").and_then(Value::as_str).ok_or("the plan has no message")?;
    let request = value.get("request").cloned();
    let intents = sdp_intents_client::json::plan_known_intents(&value)?;

    let Some(compiled) = value.pointer("/transaction/messageBytes").and_then(Value::as_str) else {
        let transaction = planned_transaction(&value)?;
        let compiled =
            client.compile(&transaction, compile.version, &compile.lookup_tables).map_err(|error| error.to_string())?;
        println!("messageBytes {}", json::base64(compiled.bytes()));

        return Ok(PlanFile {
            message: message.to_owned(),
            compiled: compiled.bytes().to_vec(),
            presigned: Vec::new(),
            request,
            intents,
        });
    };

    if compile.version != MessageVersion::V1 || !compile.lookup_tables.is_empty() {
        return Err("the plan holds its transaction, so `--version` and `--lookup-table` do not apply".into());
    }

    let compiled = base64::engine::general_purpose::STANDARD.decode(compiled).map_err(|error| error.to_string())?;
    let presigned = presigned_from_json(value.pointer("/transaction/presigned"))?;

    Ok(PlanFile { message: message.to_owned(), compiled, presigned, request, intents })
}

/// The transaction of a plan of instructions alone: the request's fee payer, the plan's
/// instructions, its compute budget, and its priority fee.
fn planned_transaction(plan: &Value) -> Result<Transaction, String> {
    let text =
        |pointer: &str| plan.pointer(pointer).and_then(Value::as_str).ok_or(format!("the plan has no `{pointer}`"));
    let number = |pointer: &str| text(pointer)?.parse::<u64>().map_err(|_| format!("`{pointer}` is not an integer"));
    let limit = |pointer: &str| u32::try_from(number(pointer)?).map_err(|_| format!("`{pointer}` is too large"));
    let instructions = plan
        .get("instructions")
        .and_then(Value::as_array)
        .ok_or("the plan has no transaction and no instructions")?
        .iter()
        .map(remote::instruction)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;

    Ok(Transaction {
        fee_payer: address(text("/request/payers/fee")?)?,
        instructions,
        budget: Budget {
            compute_unit_limit: limit("/computeBudget/unitLimit")?,
            loaded_accounts_data_size_limit: limit("/computeBudget/loadedAccountsDataSizeLimit")?,
            heap_size: limit("/computeBudget/heapSize")?,
        },
        priority_fee_lamports: number("/priorityFeeLamports")?,
    })
}

fn parse_version(text: &str) -> Result<MessageVersion, String> {
    MessageVersion::parse(text).ok_or_else(|| "the version is `legacy`, `0`, or `1`".to_owned())
}
