//! `solana.org/squads.v4.approve` and `solana.org/squads.v4.execute` against the mainnet Squads v4
//! program: a member votes for or executes a vault transaction, and `verify_intent` proves that the
//! transaction is the intent in the message. The vault transaction sends SOL from the vault, and its
//! witness is `solana.org/system.token.transfer`. The member is a keypair, or a bunker whose owner signs the
//! message.

mod administration;
mod approve;
mod checked;
mod config;
mod execute;
mod labels;
mod lookup;
mod propose;
mod release;

use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_check_call::bunker::{self as bunker_call, BunkerCall, BunkerState};
use sdp_intents_compiler::Catalog;
use sdp_intents_planner::{Instruction, Plan};
use sdp_intents_program_testing::{definitions, send_instructions, Documents};
use sdp_intents_squads::{self as squads, Member, VaultTransaction, ALL_PERMISSIONS};

use crate::fixture::{DocumentTarget, Organization};
use crate::intents::{catalog, read, report, spec_address, system_transfer};
use crate::svm::{failure, funded, lamports, svm, Failure, SOL};

const TEST_BUILDER_TRANSFER: &str = include_str!("../../../../test-builder/fixtures/test-builder-transfer.json");
/// A program recipe that states no stable build.
const TEST_BUILDER_PAID_TRANSFER: &str =
    include_str!("../../../../test-builder/fixtures/test-builder-paid-transfer.json");
const SQUADS_BUILDER: &[u8] = include_bytes!("../../../../target/deploy/squads_builder.so");
const BUNKER: &[u8] = include_bytes!("../../../../target/deploy/bunker.so");
/// `ProgramConfig`: the discriminator, the authority, the creation fee, the treasury, and 64
/// reserved bytes.
const PROGRAM_CONFIG_DISCRIMINATOR: [u8; 8] = [0xc4, 0xd2, 0x5a, 0xe7, 0x90, 0x95, 0x8c, 0x3f];
/// The status of a proposal follows its multisig and its transaction index.
const PROPOSAL_STATUS: usize = 8 + 32 + 8;
const ACTIVE: u8 = 1;
const APPROVED: u8 = 3;
/// The index of the vault transaction that the setup stores. A proposal takes the next one.
const TRANSACTION_INDEX: u64 = 1;
const NEXT_INDEX: u64 = 2;

/// How a message names the multisig's vault, from the Squads implementations' names.
const VAULT_LABEL: &str = "the multisig's vault 0";
/// What a vote says checks a stored transaction when it runs: its stored checks, or nothing.
const CHECKED: &str = "the registry checks it again when it runs";
const NOT_CHECKED: &str = "nothing checks it when it runs";

struct Setup {
    svm: LiteSVM,
    organization: Organization,
    proposer: Keypair,
    voter: Address,
    multisig: Address,
    vault: Address,
    to: Address,
}

/// Plans `documents` for the voter, with each witness and the steps of a stated flow.
fn prepare_for_voter(
    setup: &Setup,
    documents: &Documents,
    witnesses: &[sdp_intents_planner::Witness<'_>],
    stated_steps: &[Vec<u8>],
) -> Result<Plan, Failure> {
    let request = sdp_intents_planner::PlanRequest {
        intents: vec![sdp_intents_planner::IntentDocuments { witnesses, stated_steps, ..documents.as_intent() }],
        ..documents.request()
    };

    sdp_intents_program_testing::prepare_request(&setup.svm, &request, Vec::new())
        .map_err(|error| failure(format!("{error:?}")))
}

/// A multisig of a proposer and `voter`, with a threshold of 1, and its first vault transaction.
fn setup(voter: &Address, permissions: u8) -> Result<Setup, Failure> {
    let mut svm = svm()?;
    let squads_program = solana(&squads::SQUADS_PROGRAM);
    let squads_binary = sdp_intents_program_testing::fixture_program(
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/program-testing"),
        "squads_v4.so",
    )
    .map_err(failure)?;
    svm.add_program(squads_program, &squads_binary).map_err(|error| failure(format!("{error:?}")))?;
    svm.add_program(squads_builder::ID, SQUADS_BUILDER).map_err(|error| failure(format!("{error:?}")))?;

    let treasury = Address::new_unique();
    set_program_config(&mut svm, &treasury)?;
    let organization = publish(&mut svm)?;

    let proposer = funded(&mut svm, 10 * SOL)?;
    let create_key = Keypair::new();
    let members = [
        Member { key: spec_address(&proposer.pubkey()), permissions: ALL_PERMISSIONS },
        Member { key: spec_address(voter), permissions },
    ];
    let create_key_address = spec_address(&create_key.pubkey());
    let create =
        squads::create_multisig(&members, 1, &create_key_address, &spec_address(&treasury)).map_err(failure)?;
    send(&mut svm, &proposer, &[create], &[&proposer, &create_key])?;

    let multisig = squads::multisig_address(&create_key_address).map_err(failure)?;
    let vault = squads::vault_address(&multisig).map_err(failure)?;
    svm.airdrop(&solana(&vault), 5 * SOL).map_err(|failed| failure(format!("{:?}", failed.err)))?;

    let to = Address::new_unique();
    let proposer_address = spec_address(&proposer.pubkey());
    let transfer = [system_transfer(&solana(&vault), &to, SOL)];
    let stored = VaultTransaction {
        multisig: &multisig,
        index: TRANSACTION_INDEX,
        proposer: &proposer_address,
        instructions: &transfer,
    };
    send(&mut svm, &proposer, &stored.create().map_err(failure)?, &[&proposer])?;

    Ok(Setup { svm, organization, proposer, voter: *voter, multisig: solana(&multisig), vault: solana(&vault), to })
}

/// Publishes `token.transfer` with `system.token.transfer`, and each vote's interface with its Squads
/// implementation, each implementation approved.
fn publish(svm: &mut LiteSVM) -> Result<Organization, Failure> {
    let organization = Organization::create(svm, "solana.org")?;
    let interfaces: [(&str, &str, &[&str]); 4] = [
        (
            "token.transfer",
            definitions::TOKEN_TRANSFER,
            &[definitions::SYSTEM_TRANSFER, TEST_BUILDER_TRANSFER, TEST_BUILDER_PAID_TRANSFER],
        ),
        ("multisig.approve", definitions::MULTISIG_APPROVE, &[definitions::SQUADS_V4_APPROVE]),
        ("multisig.execute", definitions::MULTISIG_EXECUTE, &[definitions::SQUADS_V4_EXECUTE]),
        ("multisig.propose", definitions::MULTISIG_PROPOSE, &[definitions::SQUADS_V4_PROPOSE]),
    ];
    let config: Vec<(String, String, String)> = CONFIG_PAIRS
        .iter()
        .map(|(interface, implementation)| {
            Ok((
                (*interface).to_owned(),
                read(&format!("interfaces/{interface}"))?,
                read(&format!("implementations/{implementation}"))?,
            ))
        })
        .collect::<Result<_, Failure>>()?;
    let config_interfaces: Vec<(&str, &str, Vec<&str>)> = config
        .iter()
        .map(|(name, interface, implementation)| (name.as_str(), interface.as_str(), vec![implementation.as_str()]))
        .collect();
    let all = interfaces
        .iter()
        .map(|(name, interface, implementations)| (*name, *interface, implementations.to_vec()))
        .chain(config_interfaces);

    for (interface_name, interface, implementations) in all {
        let mut catalog = catalog(&organization);
        let interface_document = catalog.compile_interface(interface).map_err(report)?.bytes.clone();
        let interface_index = organization.create_interface(svm, interface_name)?;
        organization.publish(svm, interface_name, &interface_document, None)?;

        for implementation in implementations {
            let compiled = catalog.compile_implementation(implementation).map_err(report)?;
            let name = compiled.id.name.clone();
            let document = compiled.bytes.clone();
            let implementation_index = organization.create_implementation(svm, &name, &interface_index)?;
            organization.publish(svm, &name, &document, Some(interface_index))?;

            let version = DocumentTarget::of(&document)?.version;
            organization.approve(svm, &organization.approval(&interface_index, &implementation_index), &version)?;
        }
    }

    Ok(organization)
}

/// The config change interfaces and their Squads implementations.
const CONFIG_PAIRS: [(&str, &str); 6] = [
    ("multisig.approveConfig", "squads.v4.approveConfig"),
    ("multisig.executeConfig", "squads.v4.executeConfig"),
    ("multisig.proposeAddMember", "squads.v4.proposeAddMember"),
    ("multisig.proposeRemoveMember", "squads.v4.proposeRemoveMember"),
    ("multisig.proposeThreshold", "squads.v4.proposeThreshold"),
    ("multisig.proposeTimeLock", "squads.v4.proposeTimeLock"),
];

/// How the vault's transfer is built: by the static `system.token.transfer`, or by the test builder,
/// whose first round asks for an extra account. The paid transfer's build is not stable.
#[derive(Clone, Copy)]
enum Transfer {
    Static,
    Builder,
    UnstableBuilder,
}

impl Transfer {
    fn name(self) -> &'static str {
        match self {
            Self::Static => "system.token.transfer",
            Self::Builder => "test-builder-transfer",
            Self::UnstableBuilder => "test-builder-paid-transfer",
        }
    }

    fn implementation(self) -> &'static str {
        match self {
            Self::Static => definitions::SYSTEM_TRANSFER,
            Self::Builder => TEST_BUILDER_TRANSFER,
            Self::UnstableBuilder => TEST_BUILDER_PAID_TRANSFER,
        }
    }
}

fn compile(
    organization: &Organization,
    interface: &str,
    implementation: &str,
    intent: &str,
    fee_payer: &Address,
) -> Result<Documents, Failure> {
    let mut catalog = catalog(organization);
    catalog.compile_interface(interface).map_err(report)?;
    catalog.compile_implementation(implementation).map_err(report)?;

    Ok(Documents::from_compiled(catalog.compile_intent(intent).map_err(report)?, fee_payer))
}

#[derive(Clone, Copy)]
enum Vote {
    Approve,
    Execute,
}

impl Vote {
    fn interface(self) -> &'static str {
        match self {
            Self::Approve => definitions::MULTISIG_APPROVE,
            Self::Execute => definitions::MULTISIG_EXECUTE,
        }
    }

    fn implementation(self) -> &'static str {
        match self {
            Self::Approve => definitions::SQUADS_V4_APPROVE,
            Self::Execute => definitions::SQUADS_V4_EXECUTE,
        }
    }

    fn verb(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Execute => "execute",
        }
    }
}

/// The proposal by `setup.voter` of the stored transfer again, at the next index. The proposal
/// states the transfer as an intent. `fee_payer` pays the fee and the rent.
fn propose_plan(setup: &Setup, fee_payer: &Address) -> Result<Plan, Failure> {
    propose_plan_of(setup, fee_payer, Transfer::Static)
}

fn propose_plan_of(setup: &Setup, fee_payer: &Address, transfer: Transfer) -> Result<Plan, Failure> {
    propose_transfer(setup, fee_payer, transfer, &ProposalOptions::default())
}

/// The proposer's optional inputs: the Unix time after which the stored checks refuse to run, and
/// the lookup tables that the stored message loads keys from.
#[derive(Default)]
struct ProposalOptions {
    expires_at: Option<u64>,
    lookup_tables: Vec<Address>,
}

impl ProposalOptions {
    /// The inputs as JSON members, each after a comma.
    fn json(&self) -> String {
        let expiry = self.expires_at.map(|expires_at| format!(r#", "expiresAt": "{expires_at}""#));
        let tables = (!self.lookup_tables.is_empty()).then(|| {
            let tables: Vec<String> = self.lookup_tables.iter().map(|table| format!(r#""{table}""#)).collect();

            format!(r#", "lookupTables": [{}]"#, tables.join(", "))
        });

        [expiry, tables].into_iter().flatten().collect()
    }
}

/// The proposal of the transfer with the proposer's `options`.
fn propose_transfer(
    setup: &Setup,
    fee_payer: &Address,
    transfer: Transfer,
    options: &ProposalOptions,
) -> Result<Plan, Failure> {
    let inputs = format!(
        r#"{{ "from": "{}", "to": "{}", "mint": "11111111111111111111111111111111", "amount": "{SOL}" }}"#,
        setup.vault, setup.to,
    );
    let transaction = stated_text("token.transfer", transfer.name(), &inputs);
    let mut catalog = catalog(&setup.organization);
    catalog.compile_interface(definitions::TOKEN_TRANSFER).map_err(report)?;
    catalog.compile_implementation(transfer.implementation()).map_err(report)?;

    propose(setup, catalog, &transaction, fee_payer, &[], options)
}

/// A stated intent of `solana.org/{interface}@^1` by `solana.org/{implementation}@^1`, with the JSON
/// object `inputs`, as a proposal holds it.
fn stated_text(interface: &str, implementation: &str, inputs: &str) -> String {
    format!(
        r#"{{ "interface": "solana.org/{interface}@^1", "implementation": "solana.org/{implementation}@^1",
            "inputs": {inputs} }}"#
    )
}

/// The proposal by `setup.voter` at the next index of `transaction`, from [`stated_text`], with the
/// proposer's `options`. `catalog` holds the documents of the stated intent. `fee_payer` pays the
/// fee and the rent.
fn propose(
    setup: &Setup,
    mut catalog: Catalog,
    transaction: &str,
    fee_payer: &Address,
    stated_steps: &[Vec<u8>],
    options: &ProposalOptions,
) -> Result<Plan, Failure> {
    let options = options.json();
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/multisig.propose@^1",
  "implementation": "solana.org/squads.v4.propose@^1",
  "inputs": {{
    "member": "{}",
    "multisig": "{}",
    "transactionIndex": "{NEXT_INDEX}",
    "transaction": {transaction}{options}
  }}
}}"#,
        setup.voter, setup.multisig,
    );
    catalog.compile_interface(definitions::MULTISIG_PROPOSE).map_err(report)?;
    catalog.compile_implementation(definitions::SQUADS_V4_PROPOSE).map_err(report)?;
    let documents = Documents::from_compiled(catalog.compile_intent(&intent).map_err(report)?, fee_payer);

    prepare_for_voter(setup, &documents, &[], stated_steps)
}

/// `vote` by `setup.voter` on the transaction at `index`. `fee_payer` pays the fee and the rent.
fn vote_documents(setup: &Setup, vote: Vote, index: u64, fee_payer: &Address) -> Result<Documents, Failure> {
    let verb = vote.verb();
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/multisig.{verb}@^1",
  "implementation": "solana.org/squads.v4.{verb}@^1",
  "inputs": {{ "member": "{}", "multisig": "{}", "transactionIndex": "{index}" }}
}}"#,
        setup.voter, setup.multisig,
    );

    compile(&setup.organization, vote.interface(), vote.implementation(), &intent, fee_payer)
}

/// The plan of `vote` on the transaction at `index`, with the transfer of 1 SOL as its witness.
fn vote_plan(setup: &Setup, vote: Vote, index: u64, fee_payer: &Address) -> Result<Plan, Failure> {
    vote_plan_of(setup, vote, index, fee_payer, Transfer::Static)
}

/// The plan of `vote` on the transaction at `index`, with the transfer that `transfer` builds as its
/// witness.
fn vote_plan_of(
    setup: &Setup,
    vote: Vote,
    index: u64,
    fee_payer: &Address,
    transfer: Transfer,
) -> Result<Plan, Failure> {
    let documents = vote_documents(setup, vote, index, fee_payer)?;
    let witness = witness_documents(setup, transfer, SOL)?;

    prepare_for_voter(setup, &documents, &[witness.as_witness(spec_address(&setup.vault))], &[])
}

/// The proposer approves the proposal itself, which meets the threshold of 1.
fn approve_as_proposer(setup: &mut Setup) -> Result<(), Failure> {
    let multisig = spec_address(&setup.multisig);
    let approve =
        squads::approve(&multisig, TRANSACTION_INDEX, &spec_address(&setup.proposer.pubkey())).map_err(failure)?;
    let proposer = setup.proposer.insecure_clone();

    send(&mut setup.svm, &proposer, &[approve], &[&proposer])
}

/// A SOL transfer of `amount` from the vault, as the witness of the vote's output.
fn witness_documents(setup: &Setup, transfer: Transfer, amount: u64) -> Result<Documents, Failure> {
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/token.transfer@^1",
  "implementation": "solana.org/{}@^1",
  "inputs": {{ "from": "{}", "to": "{}", "mint": "11111111111111111111111111111111", "amount": "{amount}" }}
}}"#,
        transfer.name(),
        setup.vault,
        setup.to,
    );

    compile(&setup.organization, definitions::TOKEN_TRANSFER, transfer.implementation(), &intent, &setup.vault)
}

/// A multisig whose voter is a keypair with `permissions`, which pays its own fee.
fn keypair_setup(permissions: u8) -> Result<(Setup, Keypair), Failure> {
    let voter = Keypair::new();
    let mut setup = setup(&voter.pubkey(), permissions)?;
    setup.svm.airdrop(&voter.pubkey(), SOL).map_err(|failed| failure(format!("{:?}", failed.err)))?;

    Ok((setup, voter))
}

fn proposal_status(setup: &Setup, index: u64) -> Option<u8> {
    let multisig = spec_address(&setup.multisig);
    let proposal = squads::proposal_address(&multisig, index).ok()?;

    setup.svm.get_account(&solana(&proposal))?.data.get(PROPOSAL_STATUS).copied()
}

/// A multisig whose voter is the vault of `owner`'s bunker, with `permissions`, and a relayer that
/// pays for the bunker's calls.
fn bunker_setup(owner: &Keypair, permissions: u8) -> Result<(Setup, Keypair), Failure> {
    let bunker = bunker_call::addresses(&spec_address(&owner.pubkey())).map_err(failure)?;
    let mut setup = setup(&solana(&bunker.vault), permissions)?;
    setup.svm.add_program(bunker::ID, BUNKER).map_err(|error| failure(format!("{error:?}")))?;
    let relayer = funded(&mut setup.svm, SOL)?;

    Ok((setup, relayer))
}

/// The bunker's call for `plan`, with the nonce that the bunker's account holds, or none before it
/// has one. Its text names a slot that the SlotHashes sysvar holds.
fn bunker_call(setup: &mut Setup, plan: &Plan, owner: &Keypair) -> Result<BunkerCall, Failure> {
    let owner = spec_address(&owner.pubkey());
    let bunker = bunker_call::addresses(&owner).map_err(failure)?.bunker;
    let nonce = setup.svm.get_account(&solana(&bunker)).and_then(|account| bunker_call::nonce(&account.data));
    let issued_at = u64::try_from(setup.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp)
        .map_err(|error| failure(error.to_string()))?;
    let state =
        BunkerState { owner: &owner, nonce, cluster: "mainnet", issued_at, maximum: bunker_call::MessageAge::DEFAULT };

    BunkerCall::from_plan(plan, &state).map_err(failure)
}

/// Sends the bunker's call with the owner's signature over `text`.
fn send_signed(
    setup: &mut Setup,
    owner: &Keypair,
    relayer: &Keypair,
    call: &BunkerCall,
    text: &str,
) -> Result<(), Failure> {
    let signature: [u8; 64] = owner.sign_message(text.as_bytes()).into();
    let signed = BunkerCall { text: text.to_owned(), ..call.clone() };
    let transaction =
        bunker_call::signed_transaction(&signed, &signature, &spec_address(&relayer.pubkey())).map_err(failure)?;

    send(&mut setup.svm, relayer, &transaction.instructions, &[relayer])
}

/// Replaces each occurrence of `from` with `to`, which has the same length, and counts them.
fn replace_all(bytes: &mut [u8], from: &[u8], to: &[u8]) -> usize {
    let positions: Vec<usize> =
        bytes.windows(from.len()).enumerate().filter(|(_, window)| *window == from).map(|(at, _)| at).collect();
    positions.iter().for_each(|at| {
        if let Some(window) = bytes.get_mut(*at..at.saturating_add(to.len())) {
            window.copy_from_slice(to);
        }
    });

    positions.len()
}

/// The program config with no creation fee.
fn set_program_config(svm: &mut LiteSVM, treasury: &Address) -> Result<(), Failure> {
    let address = solana(&squads::program_config_address().map_err(failure)?);
    let data = [&PROGRAM_CONFIG_DISCRIMINATOR[..], &[0; 32], &0u64.to_le_bytes(), treasury.as_ref(), &[0; 64]].concat();
    let account = solana_account::Account {
        lamports: svm.minimum_balance_for_rent_exemption(data.len()),
        data,
        owner: solana(&squads::SQUADS_PROGRAM),
        executable: false,
        rent_epoch: 0,
    };

    svm.set_account(address, account).map_err(|error| failure(format!("{error:?}")))
}

fn send(
    svm: &mut LiteSVM,
    fee_payer: &Keypair,
    instructions: &[Instruction],
    signers: &[&Keypair],
) -> Result<(), Failure> {
    let sent = send_instructions(svm, &spec_address(&fee_payer.pubkey()), instructions, signers);
    svm.expire_blockhash();

    sent.map(drop).map_err(|error| failure(format!("{error:?}")))
}

fn solana(address: &sdp_intents_spec::Address) -> Address {
    Address::new_from_array(address.0)
}
