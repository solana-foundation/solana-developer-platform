//! A bunker owner's private spends through the ring program (`DESIGN.md`, 4.17), with `--ring-indexer`.
//!
//! | Route | Body | Returns |
//! | :-- | :-- | :-- |
//! | `GET /v1/bunker/private/{owner}` | | The derivation message that the owner's wallet signs once |
//! | `POST /v1/bunker/private/notes` | `{ owner, derivation }` | Whether the owner registered, and its unspent notes |
//! | `POST /v1/bunker/private/register` | `{ owner, derivation }` | The registration circuit's inputs, and the call |
//! | `POST /v1/bunker/private/prepare` | `{ owner, derivation, feePayer, action }` | The text, a spend circuit's inputs, and the call |
//! | `POST /v1/bunker/private/transaction` | `{ call, proof, feePayer }` | The call with the proof, for the fee payer to sign |
//! | `GET /v1/bunker/private/circuits/{circuit}/{file}` | | A circuit's `circuit.xbc`, `pk.bin`, or `schema.json` |
//!
//! The routes that read the chain run on their own blocking lane of [`CONCURRENT_READS`] threads,
//! apart from the simulator's, and answer `503` when it is full. They read the ring program's
//! histories incrementally (`ProgramHistories`), at most [`HISTORY`] per request. The circuit route
//! streams each file from disk, at most [`CONCURRENT_DOWNLOADS`] at once, and only with
//! `--ring-indexer`.
//!
//! `derivation` is the owner's signature of the derivation message. The service builds the pool's
//! spend with the nullifier secret that it gives, so the page sends it only to a service that it
//! runs. The page signs the text in the owner's wallet and proves in a worker. The service holds no
//! key, and the circuits bind every note to the owner, so a service that lies can neither take nor
//! lock the owner's notes.

mod prepare;

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use serde_json::{json, Value};
use tokio::io::AsyncReadExt as _;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use sdp_intents_client::json::{base64, instruction};
use sdp_intents_client::message::{planner_instruction, WireMessage};
use sdp_intents_client::MessageVersion;
use sdp_intents_planner::{Budget, Transaction};
use sdp_intents_private_earn_spike::bunker::chain::{pool_mints, HistoryLimit, ProgramHistories};
use sdp_intents_private_earn_spike::bunker::owner::{derivation_message, BunkerOwner};
use sdp_intents_private_earn_spike::bunker::program::{self as private, shared_owner, users};
use sdp_intents_private_earn_spike::bunker::prove::{artifacts, CircuitInputs, PROOF_LEN};
use sdp_intents_private_earn_spike::Rpc;
use sdp_intents_spec::Address;
use spr_client::SolanaRpc;

use crate::bunker::instruction_of;
use crate::error::ServiceError;
use crate::Service;

/// A private call's compute: the proof check, the text commitment, and the pool's spend.
const COMPUTE_UNITS: u32 = 1_400_000;
/// The files of a circuit that a browser's prover reads.
const CIRCUIT_FILES: [&str; 3] = ["circuit.xbc", "pk.bin", "schema.json"];

/// The requests that read the chain at once, each on a blocking thread of its own.
pub const CONCURRENT_READS: usize = 2;
/// A blocking read that runs longer gets `504`. Its thread finishes, and keeps its permit until then.
const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// The new transactions of one history that one request reads.
const HISTORY: HistoryLimit = HistoryLimit { pages: 10, reads: 200 };
/// The circuit files that the service streams at once. A proving key holds up to 181 MB.
pub const CONCURRENT_DOWNLOADS: usize = 4;
const DOWNLOAD_CHUNK: usize = 64 * 1024;
/// The pool registers a mint rarely, so its list serves for a minute.
const MINTS_MAX_AGE: Duration = Duration::from_secs(60);

/// Where the service reads the pool, the cluster that the ring program's texts name, and the state
/// that the routes share.
#[derive(Clone)]
pub struct PrivateBunker {
    pub rpc: String,
    pub indexer: String,
    pub prover: String,
    pub tree: solana_address::Address,
    pub cluster: String,
    shared: Arc<Shared>,
}

struct Shared {
    reads: Arc<Semaphore>,
    downloads: Arc<Semaphore>,
    histories: ProgramHistories,
    mints: Mutex<Option<CachedMints>>,
}

struct CachedMints {
    read_at: Instant,
    mints: Vec<spr_transaction::Mint>,
}

impl PrivateBunker {
    pub fn new(rpc: String, indexer: String, prover: String, tree: solana_address::Address, cluster: String) -> Self {
        let shared = Shared {
            reads: Arc::new(Semaphore::new(CONCURRENT_READS)),
            downloads: Arc::new(Semaphore::new(CONCURRENT_DOWNLOADS)),
            histories: ProgramHistories::default(),
            mints: Mutex::new(None),
        };

        Self { rpc, indexer, prover, tree, cluster, shared: Arc::new(shared) }
    }

    fn registered_leaves(&self, rpc: &Rpc) -> Result<Vec<[u8; 32]>, String> {
        self.shared.histories.registered_leaves(rpc, HISTORY)
    }

    fn unspent_notes(
        &self,
        rpc: &Rpc,
        owner: &BunkerOwner,
        mints: &[spr_transaction::Mint],
        tree_id: u16,
    ) -> Result<Vec<sdp_intents_private_earn_spike::bunker::notes::BunkerNote>, String> {
        self.shared.histories.unspent_notes(rpc, owner, mints, tree_id, HISTORY)
    }

    /// The pool's mints, read again after [`MINTS_MAX_AGE`]. A failed read keeps nothing.
    fn pool_mints(&self) -> Result<Vec<spr_transaction::Mint>, String> {
        let mut cached = self.shared.mints.lock().unwrap_or_else(PoisonError::into_inner);

        if let Some(cached) = cached.as_ref().filter(|cached| cached.read_at.elapsed() < MINTS_MAX_AGE) {
            return Ok(cached.mints.clone());
        }

        let read_at = Instant::now();
        let mints = pool_mints(&SolanaRpc::new(self.rpc.clone()))?;
        *cached = Some(CachedMints { read_at, mints: mints.clone() });

        Ok(mints)
    }
}

pub async fn of(owner: &str) -> Result<Value, ServiceError> {
    let owner = solana_address(&Value::from(owner), "owner")?;

    Ok(json!({
        "owner": owner.to_string(),
        "derivationMessage": base64(&derivation_message(&owner)),
        "sharedOwner": shared_owner().to_string(),
        "users": users().to_string(),
    }))
}

/// Whether the owner registered, and its unspent notes, from the chain alone.
pub async fn notes(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let config = config(service)?;
    let owner = owner_of(body)?;

    let lane = config.clone();
    blocking(&lane, move || {
        let rpc = Rpc::new(&config.rpc);
        let leaf = owner.leaf()?;
        let registered = config.registered_leaves(&rpc)?.contains(&leaf);
        let mints = config.pool_mints()?;
        let notes = config.unspent_notes(&rpc, &owner, &mints, prepare::tree_id(&config)?)?;
        let notes: Vec<Value> = notes
            .iter()
            .map(|note| json!({ "mint": note.mint.asset.to_string(), "amount": note.amount.to_string() }))
            .collect();

        Ok(json!({ "registered": registered, "leaf": bs58::encode(leaf).into_string(), "notes": notes }))
    })
    .await
}

/// The inputs of the owner's registration, and the `register` call with no proof yet. `feePayer`
/// pays the registration's rent, so it signs the call.
pub async fn register(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    config(service)?;
    let owner = owner_of(body)?;
    let fee_payer = solana_address(body.get("feePayer").unwrap_or(&Value::Null), "feePayer")?;
    let leaf = owner.leaf().map_err(refused)?;
    let inputs = CircuitInputs::registration(&owner).map_err(refused)?;
    let call = private::register(&fee_payer, &leaf, &[0; PROOF_LEN]).ok_or_else(|| refused("the call does not fit"))?;

    Ok(json!({
        "leaf": bs58::encode(leaf).into_string(),
        "circuit": inputs.circuit(),
        "inputs": parsed(&inputs.to_json().map_err(refused)?)?,
        "call": call_json(&call, PROOF_LEN)?,
    }))
}

pub async fn prepare(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let config = config(service)?;
    let request = prepare::Request::read(body)?;
    let lane = config.clone();

    blocking(&lane, move || request.prepare(&config)).await
}

/// The call with the proof in its place, compiled for the fee payer to sign. `proof` is the
/// 256-byte proof that the program reads, in base64.
pub async fn transaction(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let fee_payer = Address(solana_address(body.get("feePayer").unwrap_or(&Value::Null), "feePayer")?.to_bytes());
    let call = body.get("call").ok_or_else(|| ServiceError::invalid_request("the body holds no call"))?;
    let mut instruction = call.get("instruction").and_then(instruction_of).ok_or_else(|| invalid("call"))?;
    let at = call.get("proofOffset").and_then(Value::as_u64).and_then(|at| usize::try_from(at).ok());
    let proof = body
        .get("proof")
        .and_then(Value::as_str)
        .and_then(|proof| base64::engine::general_purpose::STANDARD.decode(proof).ok())
        .filter(|proof| proof.len() == PROOF_LEN)
        .ok_or_else(|| invalid("proof"))?;

    let slot =
        at.and_then(|at| instruction.data.get_mut(at..at.checked_add(PROOF_LEN)?)).ok_or_else(|| invalid("call"))?;
    slot.copy_from_slice(&proof);

    let budget = Budget { compute_unit_limit: COMPUTE_UNITS, ..Budget::MAXIMUM };
    let transaction = Transaction { fee_payer, instructions: vec![instruction], budget, priority_fee_lamports: 0 };
    let recent = service.chain.latest_blockhash().await?;
    let message = WireMessage::compile(&transaction, recent.blockhash, MessageVersion::V1, &[])
        .map_err(|error| refused(error.to_string()))?;

    Ok(json!({
        "transaction": {
            "version": message.version().json(),
            "messageBytes": base64(message.bytes()),
            "lastValidBlockHeight": recent.last_valid_block_height.to_string(),
            "presigned": [],
        },
        "instructions": 1,
    }))
}

/// A circuit's file, which a browser's prover fetches once. The body streams from disk in chunks, and
/// holds its download permit until it ends.
pub async fn circuit_file(service: &Service, circuit: &str, file: &str) -> Response {
    let config = match config(service) {
        Ok(config) => config,
        Err(error) => return error.into_response(),
    };
    let known = ["bunker-register", "bunker-spend-small", "bunker-spend-large"].contains(&circuit);

    if !known || !CIRCUIT_FILES.contains(&file) {
        return StatusCode::NOT_FOUND.into_response();
    }

    let Ok(permit) = Arc::clone(&config.shared.downloads).try_acquire_owned() else {
        return busy("the service streams its most circuit files").into_response();
    };

    match tokio::fs::File::open(format!("{}/{file}", artifacts(circuit))).await {
        Ok(opened) => {
            let body =
                Body::from_stream(futures_util::stream::try_unfold(Download { file: opened, permit }, next_chunk));

            ([(header::CONTENT_TYPE, "application/octet-stream")], body).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "the circuit is not built: run `just bunker-keys`").into_response(),
    }
}

/// A file being streamed, with the permit that its stream holds.
struct Download {
    file: tokio::fs::File,
    permit: OwnedSemaphorePermit,
}

async fn next_chunk(mut download: Download) -> std::io::Result<Option<(Bytes, Download)>> {
    let mut chunk = vec![0; DOWNLOAD_CHUNK];
    let read = download.file.read(&mut chunk).await?;

    if read == 0 {
        drop(download.permit);

        return Ok(None);
    }

    chunk.truncate(read);

    Ok(Some((Bytes::from(chunk), download)))
}

/// A call in the shape that `transaction` reads: the instruction, and where its proof goes, the
/// first bytes of its last `proof_and_after` bytes.
fn call_json(call: &solana_instruction::Instruction, proof_and_after: usize) -> Result<Value, ServiceError> {
    let at = call.data.len().checked_sub(proof_and_after).ok_or_else(|| refused("the call holds no proof"))?;

    Ok(json!({ "instruction": instruction(&planner_instruction(call)), "proofOffset": at }))
}

fn config(service: &Service) -> Result<PrivateBunker, ServiceError> {
    service.private_bunker.clone().ok_or_else(|| {
        ServiceError::not_found("private_bunker", "the service runs no private bunker: start it with `--ring-indexer`")
    })
}

/// The owner and the owner's derivation signature, which gives the nullifier secret.
fn owner_of(body: &Value) -> Result<BunkerOwner, ServiceError> {
    let owner = solana_address(body.get("owner").unwrap_or(&Value::Null), "owner")?;
    let derivation: [u8; 64] = body
        .get("derivation")
        .and_then(Value::as_str)
        .and_then(|text| bs58::decode(text).into_vec().ok())
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| invalid("derivation"))?;

    BunkerOwner::new(owner, derivation).map_err(refused)
}

fn solana_address(value: &Value, name: &str) -> Result<solana_address::Address, ServiceError> {
    value.as_str().and_then(|text| text.parse().ok()).ok_or_else(|| invalid(name))
}

fn parsed(json: &str) -> Result<Value, ServiceError> {
    serde_json::from_str(json).map_err(|error| refused(error.to_string()))
}

/// Runs `work` on the private bunker's lane: a blocking thread while the lane has a permit, and
/// `503` when it has none.
#[allow(clippy::disallowed_methods, reason = "the private bunker's lane bounds its blocking threads")]
async fn blocking<T: Send + 'static>(
    config: &PrivateBunker,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, ServiceError> {
    let permit =
        Arc::clone(&config.shared.reads).try_acquire_owned().map_err(|_| busy("the private bunker reads its most"))?;
    let task = tokio::task::spawn_blocking(move || {
        let done = work();
        drop(permit);

        done
    });

    let joined = tokio::time::timeout(READ_TIMEOUT, task).await.map_err(|_| {
        ServiceError::new(StatusCode::GATEWAY_TIMEOUT, "timeout", "the private bunker's read ran past its time")
    })?;

    joined.map_err(|error| refused(error.to_string()))?.map_err(refused)
}

fn busy(message: &str) -> ServiceError {
    ServiceError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", message)
}

fn invalid(name: &str) -> ServiceError {
    ServiceError::invalid_request(format!("`{name}` is missing or malformed"))
}

fn refused(message: impl Into<String>) -> ServiceError {
    ServiceError::refused("private_bunker", message)
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
