use serde_json::Value;
use solana_hash::Hash;
use solana_message::compiled_instruction::CompiledInstruction;
use solana_message::{legacy, v0, v1, AddressLookupTableAccount, VersionedMessage};
use solana_transaction::versioned::VersionedTransaction;

use sdp_intents_engine::{MessageKey, ResolvedKeys};
use sdp_intents_planner::json::base58;
use sdp_intents_planner::{AccountMeta, Instruction, Limit, PlanError, Transaction};
use sdp_intents_spec::Address;

use crate::budget::{budgeted_instructions, v1_budget, BudgetRequests};
use crate::error::decode;
use crate::lookup::{static_role, table_lookup};
use crate::transaction::compact_len;
use crate::{solana_address, v1_message, LookupTable, MessageError};
pub(crate) const PACKET_SIZE: usize = 1_232;
pub(crate) const SIGNATURE_SIZE: usize = 64;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageVersion {
    Legacy,
    V0,
    V1,
}

impl MessageVersion {
    /// `"legacy"`, `0`, or `1`, as Kit writes a version.
    pub fn json(self) -> Value {
        match self {
            Self::Legacy => Value::from("legacy"),
            Self::V0 => Value::from(0),
            Self::V1 => Value::from(1),
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "legacy" => Some(Self::Legacy),
            "0" => Some(Self::V0),
            "1" => Some(Self::V1),
            _ => None,
        }
    }
}

/// A serialized message, with what it holds. The bytes are the ones that the signers sign.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WireMessage {
    pub(crate) bytes: Vec<u8>,
    message: VersionedMessage,
}

impl WireMessage {
    /// A message of any version. The bytes must be the canonical form of the message, with nothing
    /// after it, because the signers sign these bytes.
    pub fn parse(bytes: &[u8]) -> Result<Self, MessageError> {
        let message: VersionedMessage = wincode::deserialize(bytes).map_err(decode)?;
        let parsed = Self::new(message)?;

        if parsed.bytes != bytes {
            return Err(MessageError::Decode("the message is not in its canonical form".into()));
        }

        Ok(parsed)
    }

    pub(crate) fn new(message: VersionedMessage) -> Result<Self, MessageError> {
        message.sanitize().map_err(decode)?;

        Ok(Self { bytes: message.serialize(), message })
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn version(&self) -> MessageVersion {
        match self.message {
            VersionedMessage::Legacy(_) => MessageVersion::Legacy,
            VersionedMessage::V0(_) => MessageVersion::V0,
            VersionedMessage::V1(_) => MessageVersion::V1,
        }
    }

    pub fn solana(&self) -> &VersionedMessage {
        &self.message
    }

    /// The accounts that must sign, in the order of the signatures.
    pub fn signers(&self) -> Vec<Address> {
        let required = usize::from(self.message.header().num_required_signatures);

        self.message.static_account_keys().iter().take(required).map(|key| Address(key.to_bytes())).collect()
    }

    /// The lookup tables of a v0 message, in the order that its accounts follow.
    pub fn lookup_tables(&self) -> Vec<Address> {
        let lookups = self.message.address_table_lookups().unwrap_or_default();

        lookups.iter().map(|lookup| Address(lookup.account_key.to_bytes())).collect()
    }

    /// The transaction, with the addresses of `tables`. `tables` holds each table that
    /// [`WireMessage::lookup_tables`] names.
    pub fn decode(&self, tables: &[LookupTable]) -> Result<Transaction, MessageError> {
        let keys = self.account_keys(tables)?;
        let key = |index: u8| {
            keys.get(usize::from(index)).copied().ok_or_else(|| MessageError::Decode("an index has no key".into()))
        };

        let instruction = |compiled: &CompiledInstruction| {
            let accounts = compiled.accounts.iter().map(|index| key(*index)).collect::<Result<Vec<_>, _>>()?;

            Ok::<_, MessageError>(Instruction {
                program: key(compiled.program_id_index)?.address,
                accounts,
                data: compiled.data.clone(),
            })
        };

        let instructions = self.message.instructions().iter().map(instruction).collect::<Result<Vec<_>, _>>()?;
        let fee_payer =
            keys.first().ok_or_else(|| MessageError::Decode("the message has no fee payer".into()))?.address;

        let funded = match &self.message {
            VersionedMessage::V1(message) => v1_budget(&message.config),
            VersionedMessage::Legacy(_) | VersionedMessage::V0(_) => instructions
                .iter()
                .filter(|instruction| instruction.is_budget())
                .try_fold(BudgetRequests::default(), |requests, instruction| requests.with(&instruction.data))?
                .budget()?,
        };

        Ok(Transaction {
            fee_payer,
            instructions,
            budget: funded.budget,
            priority_fee_lamports: funded.priority_fee_lamports,
        })
    }

    /// Each account with its role: the static keys, then the writable accounts of every table,
    /// then the readonly ones. A table never holds a signer.
    fn account_keys(&self, tables: &[LookupTable]) -> Result<Vec<AccountMeta>, MessageError> {
        let statics = self.message.static_account_keys();
        let header = self.message.header();
        let static_keys = statics.iter().enumerate().map(|(index, key)| MessageKey {
            address: Address(key.to_bytes()),
            role: static_role(header, statics.len(), index),
        });
        let lookups = self.message.address_table_lookups().unwrap_or_default();
        let table_lookups = lookups.iter().map(|lookup| table_lookup(lookup, tables)).collect::<Result<Vec<_>, _>>()?;
        let resolved = ResolvedKeys::resolve(static_keys, &table_lookups).map_err(|missing| {
            let table = lookups.get(missing.lookup).map(|lookup| base58(&Address(lookup.account_key.to_bytes())));
            MessageError::Decode(format!(
                "the lookup table {} has no index {}",
                table.unwrap_or_default(),
                missing.index
            ))
        })?;

        Ok(resolved.keys().iter().map(|key| AccountMeta { address: key.address, role: key.role }).collect())
    }

    /// The message of `transaction` at `blockhash`. A legacy or v0 message sets the budget and the
    /// priority fee with ComputeBudget instructions before the transaction's own. Its price for
    /// each compute unit rounds down, so its priority fee can be below the transaction's.
    pub fn compile(
        transaction: &Transaction,
        blockhash: Hash,
        version: MessageVersion,
        tables: &[LookupTable],
    ) -> Result<Self, MessageError> {
        let payer = solana_address(transaction.fee_payer);
        let failed = |error: solana_message::CompileError| MessageError::Compile(format!("{error:?}"));

        let message = match version {
            MessageVersion::V1 => VersionedMessage::V1(v1_message(transaction, blockhash)?),
            MessageVersion::Legacy => VersionedMessage::Legacy(legacy::Message::new_with_blockhash(
                &budgeted_instructions(transaction)?,
                Some(&payer),
                &blockhash,
            )),
            MessageVersion::V0 => {
                let tables: Vec<AddressLookupTableAccount> = tables.iter().map(LookupTable::solana).collect();
                let instructions = budgeted_instructions(transaction)?;

                VersionedMessage::V0(
                    v0::Message::try_compile(&payer, &instructions, &tables, blockhash).map_err(failed)?,
                )
            }
        };

        Self::new(message)
    }

    /// The transaction in wire form, with a signature for each signer. An empty signature is all
    /// zeros.
    pub fn signed(&self, signatures: &[[u8; 64]]) -> Result<Vec<u8>, MessageError> {
        let signatures = signatures.iter().copied().map(solana_signature::Signature::from).collect();
        let transaction = VersionedTransaction { signatures, message: self.message.clone() };

        wincode::serialize(&transaction).map_err(decode)
    }

    /// Fails with `DoesNotFit` when the signed transaction is over its version's limit: 4,096 bytes
    /// for v1, and one packet for legacy and v0.
    pub fn check_size(&self) -> Result<(), MessageError> {
        let signatures = usize::from(self.message.header().num_required_signatures);
        let signature_bytes = signatures.saturating_mul(SIGNATURE_SIZE);
        let (size, max) = match self.version() {
            MessageVersion::V1 => (self.bytes.len().saturating_add(signature_bytes), v1::MAX_TRANSACTION_SIZE),
            MessageVersion::Legacy | MessageVersion::V0 => {
                (compact_len(signatures).saturating_add(signature_bytes).saturating_add(self.bytes.len()), PACKET_SIZE)
            }
        };

        if size > max {
            return Err(PlanError::DoesNotFit { limit: Limit::Bytes, used: size, max }.into());
        }

        Ok(())
    }
}
