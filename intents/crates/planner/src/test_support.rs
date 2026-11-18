//! Compiled example documents, and builder results written as a builder writes them.

use bytemuck::bytes_of;
use sdp_intents_compiler::Catalog;
use sdp_intents_spec::builder::{
    AccountMetaV1, InstructionHeaderV1, ReadyHeaderV1, ResultKind, ResultPointerV1, PAYER_RENT_PLACEHOLDER,
};
use sdp_intents_spec::wire::{PodU16, PodU32};
use sdp_intents_spec::{AccountRole, Address};

use crate::{Account, AccountMap, IntentDocuments, Payers, PlanRequest, ReturnData, SimulationResult};

pub(crate) const BUILDER: Address = Address([0x42; 32]);
pub(crate) const SCRATCH: Address = Address([0x5c; 32]);

/// `5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG` pays the fee of every test plan, and the rent
/// unless the documents name another rent payer.
pub(crate) const PAYER: &str = "5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG";
/// The organization that publishes every test document.
const ORGANIZATION: &str = "solana.org";

pub(crate) fn organization_address() -> Address {
    sdp_intents_registry_client::organization_address(ORGANIZATION).unwrap()
}

/// A chain that holds the clock and the organization account, as the registry lays it out: the
/// discriminator, the authority, the name's hash, the name's length, and the name in 64 bytes.
pub(crate) fn chain() -> AccountMap {
    let name = ORGANIZATION.as_bytes();
    let data = [
        &sdp_intents_registry_client::ORGANIZATION_DISCRIMINATOR[..],
        &[0; 32],
        &sdp_intents_registry_client::name_hash(ORGANIZATION),
        &[name.len() as u8],
        name,
        &vec![0; 64usize.saturating_sub(name.len())],
    ]
    .concat();
    let account = Account { owner: sdp_intents_registry_client::REGISTRY_PROGRAM, lamports: 1, data };
    let mut chain = AccountMap::default();
    chain.insert_fetched(&[organization_address(), crate::programs::CLOCK_SYSVAR], vec![Some(account), Some(clock())]);

    chain
}

/// The Unix time of every test plan's clock: 2026-11-14T20:00:00Z.
pub(crate) const NOW: u64 = 1_794_686_400;

/// A Clock sysvar at slot 1000 and `NOW`.
fn clock() -> Account {
    let unix_timestamp = i64::try_from(NOW).unwrap().to_le_bytes();
    let data = [&1_000u64.to_le_bytes()[..], &[0; 24], &unix_timestamp].concat();

    Account { owner: Address([0; 32]), lamports: 1, data }
}

pub(crate) struct Compiled {
    pub(crate) interface: Vec<u8>,
    pub(crate) implementation: Vec<u8>,
    pub(crate) intent: Vec<u8>,
    payer: Address,
    rent_payer: Address,
}

impl Compiled {
    pub(crate) fn documents(&self) -> IntentDocuments<'_> {
        IntentDocuments {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            witnesses: &[],
            stated_steps: &[],
        }
    }

    pub(crate) fn compile(implementation: &str, intent: &str) -> Self {
        let mut catalog = Catalog::default().with_publisher(ORGANIZATION, organization_address());
        let interface = catalog
            .compile_interface(include_str!("../../../definitions/solana.org/interfaces/token.transfer/1.0.0.json"));
        let interface = interface.unwrap().bytes.clone();
        let implementation = catalog.compile_implementation(implementation).unwrap().bytes.clone();

        let intent = catalog.compile_intent(intent).unwrap().bytes;

        Self { interface, implementation, intent, payer: account(PAYER), rent_payer: account(PAYER) }
    }

    pub(crate) fn system_transfer(intent: &str) -> Self {
        Self::compile(
            include_str!("../../../definitions/solana.org/implementations/system-transfer/1.0.0.json"),
            intent,
        )
    }

    pub(crate) fn spl_transfer() -> Self {
        Self::compile(
            include_str!("../../../definitions/solana.org/implementations/spl-token-transfer/1.0.0.json"),
            include_str!("../../../fixtures/intents/spl-token-transfer.json"),
        )
    }

    /// `privacy-rings-transfer`, which names its circuit, so the catalog compiles the circuit first.
    pub(crate) fn privacy_transfer() -> Self {
        let mut catalog = Catalog::default().with_publisher(ORGANIZATION, organization_address());
        catalog
            .compile_circuit(include_str!(
                "../../../definitions/solana.org/circuits/privacy-rings-confidential/1.0.0.json"
            ))
            .unwrap();
        let interface = catalog
            .compile_interface(include_str!("../../../definitions/solana.org/interfaces/token.transfer/1.0.0.json"));
        let interface = interface.unwrap().bytes.clone();
        let implementation = catalog
            .compile_implementation(include_str!(
                "../../../definitions/solana.org/implementations/privacy-rings-transfer/1.0.0.json"
            ))
            .unwrap()
            .bytes
            .clone();
        let intent = SYSTEM_TRANSFER.replace("system-transfer", "privacy-rings-transfer").replace(
            r#""options": { "assertions": false, "verifyIntent": false }"#,
            r#""options": { "assertions": true, "verifyIntent": true }"#,
        );
        let intent = catalog.compile_intent(&intent).unwrap().bytes;

        Self { interface, implementation, intent, payer: account(PAYER), rent_payer: account(PAYER) }
    }

    /// The Token-2022 implementation, with its builder at `BUILDER`. The sender pays the rent.
    pub(crate) fn token_2022_transfer() -> Self {
        let implementation =
            include_str!("../../../definitions/solana.org/implementations/token-2022-transfer/1.0.0.json");
        let builder = bs58::encode(BUILDER.0).into_string();
        let compiled = Self::compile(
            &implementation.replace("2gMFoKF3p5eB2m72ccjncZH8e5agVYbHBH8A29zDMdBm", &builder),
            include_str!("../../../fixtures/intents/token-2022-transfer.json"),
        );

        Self { rent_payer: account("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), ..compiled }
    }
}

/// A plan of `intents`, paid by the first one's payers.
pub(crate) fn request<'a>(intents: &[&'a Compiled], priority_fee_lamports: u64) -> PlanRequest<'a> {
    let first = intents.first().unwrap();

    PlanRequest {
        intents: intents.iter().map(|compiled| compiled.documents()).collect(),
        payers: Payers { fee: &first.payer, rent: &first.rent_payer },
        priority_fee_lamports,
        valid_for_seconds: sdp_intents_compiler::DEFAULT_VALID_FOR_SECONDS,
        flow: None,
        bunker_owner: None,
    }
}

pub(crate) const SYSTEM_TRANSFER: &str = include_str!("../../../fixtures/intents/system-transfer.json");

pub(crate) fn account(address: &str) -> Address {
    Address(bs58::decode(address).into_vec().unwrap().try_into().unwrap())
}

/// A staged result: the pointer in return data, and the result at offset 0 of scratch.
pub(crate) fn staged(kind: ResultKind, result: &[u8]) -> SimulationResult {
    let pointer = ResultPointerV1 {
        kind: kind.into(),
        account_index: 0,
        offset: PodU32::new(0),
        len: PodU32::new(u32::try_from(result.len()).unwrap()),
    };

    SimulationResult {
        return_data: Some(ReturnData { program: BUILDER, data: bytes_of(&pointer).to_vec() }),
        accounts: vec![Some(Account { owner: BUILDER, lamports: 72_161_280, data: [result, &[0; 64]].concat() })],
        ..SimulationResult::default()
    }
}

pub(crate) fn more_accounts(addresses: &[Address]) -> SimulationResult {
    let bytes: Vec<u8> = addresses.iter().flat_map(|address| address.0).collect();

    staged(ResultKind::MoreAccounts, &[&[u8::try_from(addresses.len()).unwrap()][..], &bytes].concat())
}

/// A `Ready` result with one transfer that the rent payer funds through the placeholder.
pub(crate) fn ready_with_rent_payer() -> SimulationResult {
    let header = ReadyHeaderV1 { num_instructions: 1, num_signers: 0, outputs_len: PodU16::new(0), num_bumps: 0 };
    let instruction = InstructionHeaderV1 { program: Address::default(), num_accounts: 2, data_len: PodU16::new(1) };
    let payer = AccountMetaV1 { address: PAYER_RENT_PLACEHOLDER, role: AccountRole::WritableSigner.into() };
    let other = AccountMetaV1 { address: Address([3; 32]), role: AccountRole::Writable.into() };

    staged(
        ResultKind::Ready,
        &[bytes_of(&header), bytes_of(&instruction), bytes_of(&payer), bytes_of(&other), &[9]].concat(),
    )
}

pub(crate) fn refused(code: &str, message: &str) -> SimulationResult {
    let lengths =
        [&[u8::try_from(code.len()).unwrap()][..], &PodU16::new(u16::try_from(message.len()).unwrap()).0].concat();

    staged(ResultKind::Refused, &[&lengths[..], code.as_bytes(), message.as_bytes()].concat())
}

/// The 165 bytes of an SPL token account, with its mint, its owner, and its amount.
pub(crate) fn token_account(mint: Address, owner: Address, amount: u64) -> Vec<u8> {
    [&mint.0[..], &owner.0, &amount.to_le_bytes(), &[0; 165 - 72]].concat()
}
