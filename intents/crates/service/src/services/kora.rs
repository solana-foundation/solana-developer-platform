//! Local Kora proof of concept. Kora's paid path accepts SPL payments, so the gateway admits only
//! bunker calls that enforce its exact SOL/token quote onchain, then asks a free-priced Kora to
//! sign. The gateway holds no signing key. The vault pays operation rent within its signed cap.

use std::num::NonZeroU64;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;

use sdp_intents_client::bunker::{self, RelayFee, BUNKER_PROGRAM};
use sdp_intents_client::json::{base58, base64, from_base58};
use sdp_intents_client::message::{read_transaction, WireMessage};
use sdp_intents_client::relay::Relay;
use sdp_intents_planner::Transaction;
use sdp_intents_registry_client::instruction_discriminator;
use sdp_intents_spec::Address;

use crate::ServiceError;

pub struct KoraRelay {
    client: reqwest::Client,
    endpoint: String,
    api_key: Option<String>,
    payer: Address,
    fee: RelayFee,
}

struct AdmittedRelay<'a> {
    message: &'a WireMessage,
    written: Vec<Address>,
}

impl<'a> AdmittedRelay<'a> {
    fn parse(message: &'a WireMessage, relay: &KoraRelay) -> Result<Self, ServiceError> {
        message.check_size()?;
        if message.signers() != [relay.payer] {
            return Err(refused("only Kora may sign the outer transaction"));
        }

        let transaction = message.decode(&[])?;
        review(&transaction, relay.payer, &relay.fee)?;
        let written: std::collections::HashSet<Address> = transaction
            .instructions
            .iter()
            .flat_map(|instruction| &instruction.accounts)
            .filter(|account| account.role.writable())
            .map(|account| account.address)
            .chain([relay.payer])
            .collect();

        Ok(Self { message, written: written.into_iter().collect() })
    }
}

impl KoraRelay {
    pub async fn connect(
        endpoint: &str,
        api_key: Option<String>,
        mint: Address,
        amount: NonZeroU64,
    ) -> Result<Self, ServiceError> {
        let url = reqwest::Url::parse(endpoint).map_err(failed)?;
        if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
            return Err(refused("local Kora needs a loopback HTTP URL and a nonzero fee"));
        }
        let client = http_client()?;
        let answer = call(&client, endpoint, api_key.as_deref(), "getPayerSigner", json!({})).await?;
        let payer = address(answer.get("signer_address"))?;
        let recipient = answer.get("payment_address").map(|value| address(Some(value))).transpose()?.unwrap_or(payer);

        Ok(Self { client, endpoint: endpoint.to_owned(), api_key, payer, fee: RelayFee { mint, amount, recipient } })
    }

    pub fn payer(&self) -> Address {
        self.payer
    }
    pub fn fee(&self) -> RelayFee {
        self.fee
    }

    pub fn quote(&self) -> Value {
        json!({ "feePayer": base58(&self.payer), "recipient": base58(&self.fee.recipient),
            "mint": base58(&self.fee.mint), "amount": self.fee.amount.to_string() })
    }

    async fn sign(&self, admitted: &AdmittedRelay<'_>) -> Result<VersionedTransaction, ServiceError> {
        let message = admitted.message;
        let unsigned =
            VersionedTransaction { message: message.solana().clone(), signatures: vec![Signature::default()] };
        let wire = wincode::serialize(&unsigned).map_err(failed)?;
        let answer = call(
            &self.client,
            &self.endpoint,
            self.api_key.as_deref(),
            "signTransaction",
            json!({ "transaction": base64(&wire), "signer_key": base58(&self.payer), "sig_verify": false }),
        )
        .await?;
        let signed = from_base64(
            answer
                .get("signed_transaction")
                .and_then(Value::as_str)
                .ok_or_else(|| failed("Kora answered no signed transaction"))?,
        )
        .map_err(failed)?;
        let parsed = read_transaction(&signed)?;
        let [signature] = parsed.signatures.as_slice() else {
            return Err(failed("Kora answered another signer count"));
        };
        if parsed.message.bytes() != message.bytes()
            || !Signature::from(*signature).verify(&self.payer.0, message.bytes())
        {
            return Err(failed("Kora changed the message or answered an invalid fee-payer signature"));
        }

        wincode::deserialize(&signed).map_err(failed)
    }
}

/// Reads the wire transaction, never a caller's `checkedBy` label. Only one paid execute, with an
/// optional matching open, is admitted. The bunker verifies the signature and the exact payment;
/// Kora simulates it and checks its own fee-payer policies before signing.
fn review(transaction: &Transaction, payer: Address, fee: &RelayFee) -> Result<(), ServiceError> {
    if transaction.fee_payer != payer || transaction.priority_fee_lamports != 0 {
        return Err(refused("the transaction needs Kora's fee payer and zero priority fee"));
    }
    Relay::parse(transaction).map_err(failed)?.ok_or_else(|| refused("the transaction is no bunker relay"))?;
    let instructions: Vec<_> = transaction.instructions.iter().filter(|ix| !ix.is_budget()).collect();
    let (execute, before) = instructions.split_last().ok_or_else(|| refused("no bunker execute"))?;
    if execute.program != BUNKER_PROGRAM
        || !execute.data.starts_with(&instruction_discriminator("execute_compact_with_fee"))
    {
        return Err(refused("the relay requires a paid compact bunker execute"));
    }

    if execute.data.get(8..16) != Some(&fee.amount.get().to_le_bytes()) {
        return Err(refused("the payment differs from the relay's quote"));
    }

    if execute.accounts.get(4).map(|meta| meta.address) != Some(fee.recipient) {
        return Err(refused("the payment names another recipient"));
    }
    if execute.accounts.get(5).map(|meta| meta.address) != Some(fee.mint) {
        return Err(refused("the payment names another mint"));
    }
    if let [open] = before {
        let owner_bytes: [u8; 32] = open
            .data
            .get(8..)
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or_else(|| refused("the bunker open has no owner"))?;
        let addresses = bunker::addresses(&Address(owner_bytes)).map_err(failed)?;
        if open.program != BUNKER_PROGRAM
            || !open.data.starts_with(&instruction_discriminator("open"))
            || open.accounts.first().map(|meta| meta.address) != Some(payer)
            || open.accounts.get(1).map(|meta| meta.address) != Some(addresses.bunker)
            || execute.accounts.first().map(|meta| meta.address) != Some(addresses.bunker)
            || execute.accounts.get(1).map(|meta| meta.address) != Some(addresses.vault)
        {
            return Err(refused("the open must belong to the executed bunker"));
        }
    } else if !before.is_empty() {
        return Err(refused("only a bunker open may precede the paid execute"));
    }

    Ok(())
}

pub(crate) async fn submit(service: &crate::Service, bytes: &str) -> Result<String, ServiceError> {
    let relay = service
        .bunker_relay
        .as_ref()
        .ok_or_else(|| ServiceError::not_found("relayDisabled", "no local Kora is configured"))?;
    let bytes = from_base64(bytes).map_err(failed)?;
    let message = WireMessage::parse(&bytes)?;
    let admitted = AdmittedRelay::parse(&message, relay)?;
    let signed = relay.sign(&admitted).await?;
    let signature = service.chain.send(&signed).await?;
    service
        .chain
        .accounts_after_write(&admitted.written)
        .await
        .map_err(|error| ServiceError::confirmed_read(&signature.to_string(), error))?;

    Ok(signature.to_string())
}

pub(crate) async fn register_wallet(
    service: &crate::Service,
    message: &WireMessage,
    owner: &Address,
    opened: bool,
) -> Result<String, ServiceError> {
    let relay = service
        .bunker_relay
        .as_ref()
        .ok_or_else(|| ServiceError::not_found("relayDisabled", "no local Kora is configured"))?;
    let transaction = message.decode(&[])?;
    let expected = Transaction {
        fee_payer: relay.payer,
        priority_fee_lamports: 0,
        budget: transaction.budget,
        instructions: bunker::wallet_registration(&relay.payer, owner, opened).map_err(failed)?,
    };
    let expected = WireMessage::compile(&expected, *message.solana().recent_blockhash(), message.version(), &[])
        .map_err(failed)?;

    if message.signers() != [relay.payer]
        || transaction.fee_payer != relay.payer
        || transaction.priority_fee_lamports != 0
        || message.bytes() != expected.bytes()
    {
        return Err(refused("the wallet setup differs from the canonical registration"));
    }

    message.check_size()?;
    let signed = relay.sign(&AdmittedRelay { message, written: Vec::new() }).await?;

    Ok(service.chain.send(&signed).await?.to_string())
}

pub(crate) async fn configure_wallet(
    service: &crate::Service,
    message: &WireMessage,
    settings: &bunker::Settings<'_>,
    signature: &[u8; 64],
) -> Result<String, ServiceError> {
    let relay = service.bunker_relay.as_ref().ok_or_else(|| refused("local-kora is unavailable"))?;
    let call = bunker::settings_call(settings).map_err(failed)?;
    let transaction = bunker::signed_transaction(&call, signature, &relay.payer).map_err(failed)?;
    let expected = WireMessage::compile(&transaction, *message.solana().recent_blockhash(), message.version(), &[])
        .map_err(failed)?;
    if message.signers() != [relay.payer] || message.bytes() != expected.bytes() {
        return Err(refused("the settings transaction differs from the owner's authorization"));
    }

    message.check_size()?;
    let addresses = bunker::addresses(settings.owner).map_err(failed)?;
    let written = vec![addresses.bunker, bunker::wallet_lookup_address(&addresses.vault).map_err(failed)?];
    let signed = relay.sign(&AdmittedRelay { message, written: Vec::new() }).await?;
    let signature = service.chain.send(&signed).await?.to_string();
    service
        .chain
        .accounts_after_write(&written)
        .await
        .map_err(|error| ServiceError::confirmed_read(&signature, error))?;

    Ok(signature)
}

async fn call(
    client: &reqwest::Client,
    endpoint: &str,
    key: Option<&str>,
    method: &str,
    params: Value,
) -> Result<Value, ServiceError> {
    let mut request =
        client.post(endpoint).json(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }));
    if let Some(key) = key {
        request = request.header("x-api-key", key);
    }
    let response = request.send().await.map_err(failed)?.error_for_status().map_err(failed)?;
    let answer = read_answer(response).await?;
    if let Some(error) = answer.get("error") {
        return Err(failed(error));
    }

    answer.get("result").cloned().ok_or_else(|| failed("Kora answered no result"))
}

fn address(value: Option<&Value>) -> Result<Address, ServiceError> {
    let text = value.and_then(Value::as_str).ok_or_else(|| failed("Kora answered no address"))?;
    from_base58(text).ok_or_else(|| failed("Kora answered an invalid address"))
}

fn from_base64(text: &str) -> Result<Vec<u8>, base64::DecodeError> {
    base64::engine::general_purpose::STANDARD.decode(text)
}

#[allow(
    clippy::disallowed_methods,
    reason = "Kora uses operator configuration and authentication; responses are capped"
)]
fn http_client() -> Result<reqwest::Client, ServiceError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(failed)
}

async fn read_answer(mut response: reqwest::Response) -> Result<Value, ServiceError> {
    const MAX_BYTES: usize = 32 * 1024;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if bytes.len().saturating_add(chunk.len()) > MAX_BYTES {
            return Err(failed("Kora's response exceeds 32 KiB"));
        }

        bytes.extend_from_slice(&chunk);
    }

    serde_json::from_slice(&bytes).map_err(failed)
}

fn refused(message: impl ToString) -> ServiceError {
    ServiceError::refused("relay", message.to_string())
}
fn failed(message: impl ToString) -> ServiceError {
    ServiceError::refused("kora", message.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sdp_intents_planner::{AccountMeta, Budget, Instruction};
    use sdp_intents_spec::AccountRole;

    const PAYER: Address = Address([1; 32]);

    fn fee() -> RelayFee {
        RelayFee { mint: Address([0; 32]), amount: NonZeroU64::new(5000).unwrap(), recipient: PAYER }
    }

    fn transaction() -> Transaction {
        let fee = fee();
        let data =
            [&instruction_discriminator("execute_compact_with_fee")[..], &fee.amount.get().to_le_bytes()].concat();
        let accounts =
            [Address([2; 32]), Address([3; 32]), Address([4; 32]), Address([5; 32]), PAYER, Address([0; 32])]
                .into_iter()
                .map(|address| AccountMeta { address, role: AccountRole::Writable })
                .collect();

        Transaction {
            fee_payer: PAYER,
            instructions: vec![Instruction { program: BUNKER_PROGRAM, accounts, data }],
            budget: Budget::MAXIMUM,
            priority_fee_lamports: 0,
        }
    }

    #[test]
    fn admits_only_the_exact_quote() {
        assert!(review(&transaction(), PAYER, &fee()).is_ok());
        let other = RelayFee { amount: NonZeroU64::new(5001).unwrap(), ..fee() };
        assert!(review(&transaction(), PAYER, &other).is_err());
        let other = RelayFee { recipient: Address([8; 32]), ..fee() };
        assert!(review(&transaction(), PAYER, &other).is_err());
        let other = RelayFee { mint: Address([8; 32]), ..fee() };
        assert!(review(&transaction(), PAYER, &other).is_err());
    }

    #[test]
    fn compact_payment_uses_the_actual_recipient_and_mint() {
        let mut compact = transaction();
        compact.instructions[0].data =
            [&instruction_discriminator("execute_compact_with_fee")[..], &fee().amount.get().to_le_bytes()].concat();
        assert!(review(&compact, PAYER, &fee()).is_ok());

        compact.instructions[0].accounts[4].address = Address([8; 32]);
        assert!(review(&compact, PAYER, &fee()).is_err());

        compact.instructions[0].accounts[4].address = PAYER;
        compact.instructions[0].accounts[5].address = Address([8; 32]);
        assert!(review(&compact, PAYER, &fee()).is_err());
    }

    #[test]
    fn refuses_an_extra_execute_or_an_unrelated_open() {
        let mut extra = transaction();
        extra.instructions.push(extra.instructions[0].clone());
        assert!(review(&extra, PAYER, &fee()).is_err());

        let open = Instruction {
            program: BUNKER_PROGRAM,
            accounts: Vec::new(),
            data: [&instruction_discriminator("open")[..], &[8; 32]].concat(),
        };
        let mut extra = transaction();
        extra.instructions.insert(0, open);
        assert!(review(&extra, PAYER, &fee()).is_err());
    }
}
