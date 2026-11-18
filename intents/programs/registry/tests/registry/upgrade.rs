//! Program administration. `solana.org/bpf-upgrade`: the upgrade authority swaps a program's
//! executable for a buffer's, and the message names the buffer's executable hash, which the builder
//! computes from the buffer, and the repository and the commit that the authority's verify record
//! names. `solana.org/program-metadata-idl`: the upgrade authority sets the program's IDL in the
//! program metadata program from a buffer, and the message names the SHA-256 of the stored bytes.

use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_program_testing::{prepare, Documents};

use crate::fixture::{DocumentTarget, Organization};
use crate::intents::{catalog, report, spec_address};
use crate::svm::{failure, funded, send_plan, svm, Failure, SOL};

const PROGRAM_BUILDER: &[u8] = include_bytes!("../../../target/deploy/program_builder.so");
const OLD_EXECUTABLE: &[u8] = include_bytes!("../../../target/deploy/test_builder.so");
const NEW_EXECUTABLE: &[u8] = include_bytes!("../../../target/deploy/test_transfer_hook.so");
const DEFINITIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions/solana.org");
const LOADER: &str = "BPFLoaderUpgradeab1e11111111111111111111111";
const VERIFY_PROGRAM: &str = "verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC";
const BUILD_PARAMS_DISCRIMINATOR: [u8; 8] = [0xce, 0x65, 0xc2, 0x88, 0x87, 0x71, 0x73, 0x0c];
/// A program data account holds its variant, its slot, and its authority before the executable.
const PROGRAM_DATA_HEADER: usize = 4 + 8 + 1 + 32;
const PROGRAM_METADATA: &str = "ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S";
/// A metadata account's header: the discriminator, the program, the authority, the mutable and
/// canonical flags, the seed, the encoding, the compression, the format, the data source, the data
/// length, and padding.
const METADATA_HEADER: usize = 96;
const IDL_SEED: [u8; 16] = *b"idl\0\0\0\0\0\0\0\0\0\0\0\0\0";
const OLD_IDL: &[u8] = br#"{"name":"example","version":"0.1.0"}"#;
const NEW_IDL: &[u8] = br#"{"name":"example","version":"0.2.0","instructions":[]}"#;
const REPOSITORY: &str = "https://github.com/solana-foundation/example";
const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

fn read(path: &str) -> Result<String, Failure> {
    std::fs::read_to_string(format!("{DEFINITIONS}/{path}/1.0.0.json")).map_err(|error| failure(error.to_string()))
}

fn address(text: &str) -> Address {
    text.parse().unwrap_or_default()
}

fn account(svm: &LiteSVM, owner: &str, data: Vec<u8>) -> solana_account::Account {
    solana_account::Account {
        lamports: svm.minimum_balance_for_rent_exemption(data.len()),
        data,
        owner: address(owner),
        executable: false,
        rent_epoch: 0,
    }
}

struct Setup {
    svm: LiteSVM,
    organization: Organization,
    authority: Keypair,
    release: Release,
}

/// Each interface with its implementation. The release flow comes last, because its steps name
/// the others.
const DOCUMENTS: [(&str, &str); 3] = [
    ("program.upgrade", "bpf-upgrade"),
    ("program.setIdl", "program-metadata-idl"),
    ("program.release", "bpf-upgrade-and-idl"),
];

/// Every document of `DOCUMENTS`, compiled in order.
pub(crate) fn compiled(organization: &Organization) -> Result<sdp_intents_compiler::Catalog, Failure> {
    let mut catalog = catalog(organization);

    for (interface, implementation) in DOCUMENTS {
        catalog.compile_interface(&read(&format!("interfaces/{interface}"))?).map_err(report)?;
        catalog.compile_implementation(&read(&format!("implementations/{implementation}"))?).map_err(report)?;
    }

    Ok(catalog)
}

/// Publishes and approves each document of `DOCUMENTS`, and places the program builder and the
/// program metadata program.
pub(crate) fn publish_program_documents(svm: &mut LiteSVM, organization: &Organization) -> Result<(), Failure> {
    svm.add_program(program_builder::ID, PROGRAM_BUILDER).map_err(|error| failure(format!("{error:?}")))?;
    let metadata_binary = sdp_intents_program_testing::fixture_program(
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/program-testing"),
        "program_metadata.so",
    )
    .map_err(failure)?;
    svm.add_program(address(PROGRAM_METADATA), &metadata_binary).map_err(|error| failure(format!("{error:?}")))?;
    let catalog = compiled(organization)?;

    for (interface_name, implementation_name) in DOCUMENTS {
        let bytes = |name: &str| {
            let interface =
                catalog.interfaces().find(|document| document.id.name == name).map(|document| document.bytes.clone());
            let implementation = catalog
                .implementations()
                .find(|document| document.id.name == name)
                .map(|document| document.bytes.clone());

            interface.or(implementation).ok_or_else(|| failure(format!("{name} did not compile")))
        };
        let interface = bytes(interface_name)?;
        let implementation = bytes(implementation_name)?;
        let interface_index = organization.create_interface(svm, interface_name)?;
        organization.publish(svm, interface_name, &interface, None)?;
        let implementation_index = organization.create_implementation(svm, implementation_name, &interface_index)?;
        organization.publish(svm, implementation_name, &implementation, Some(interface_index))?;
        let version = DocumentTarget::of(&implementation)?.version;
        organization.approve(svm, &organization.approval(&interface_index, &implementation_index), &version)?;
    }

    Ok(())
}

/// A program whose upgrade authority is `authority`, a buffer of a new executable, the authority's
/// verify record, and the program's canonical IDL with a buffer of a new IDL. `authority` holds both
/// buffers.
pub(crate) struct Release {
    pub(crate) program: Address,
    pub(crate) program_data: Address,
    pub(crate) buffer: Address,
    pub(crate) metadata: Address,
    pub(crate) idl_buffer: Address,
}

impl Release {
    pub(crate) fn place(svm: &mut LiteSVM, authority: &Address) -> Result<Self, Failure> {
        let set = |svm: &mut LiteSVM, address: Address, account: solana_account::Account| {
            svm.set_account(address, account).map_err(|error| failure(format!("{error:?}")))
        };
        let program = Address::new_unique();
        svm.add_program(program, OLD_EXECUTABLE).map_err(|error| failure(format!("{error:?}")))?;
        let (program_data, _) = Address::find_program_address(&[program.as_ref()], &address(LOADER));
        let mut data_account = svm.get_account(&program_data).ok_or_else(|| failure("no program data".into()))?;
        let Some([tag, key @ ..]) = data_account.data.get_mut(12..45) else {
            return Err(failure("the program data is too short".into()));
        };
        *tag = 1;
        key.copy_from_slice(authority.as_ref());
        set(svm, program_data, data_account)?;

        let buffer = Address::new_unique();
        let buffer_data = [&1u32.to_le_bytes()[..], &[1], authority.as_ref(), NEW_EXECUTABLE].concat();
        set(svm, buffer, account(svm, LOADER, buffer_data))?;

        let (record, _) = Address::find_program_address(
            &[b"otter_verify", authority.as_ref(), program.as_ref()],
            &address(VERIFY_PROGRAM),
        );
        let text =
            |value: &str| [&u32::try_from(value.len()).unwrap_or(0).to_le_bytes()[..], value.as_bytes()].concat();
        let record_data = [
            &BUILD_PARAMS_DISCRIMINATOR[..],
            program.as_ref(),
            authority.as_ref(),
            &text("0.4.1"),
            &text(REPOSITORY),
            &text(COMMIT),
            &0u32.to_le_bytes(),
            &0u64.to_le_bytes(),
            &[255],
        ]
        .concat();
        set(svm, record, account(svm, VERIFY_PROGRAM, record_data))?;

        let (metadata, _) = Address::find_program_address(&[program.as_ref(), &IDL_SEED], &address(PROGRAM_METADATA));
        let mut metadata_account =
            account(svm, PROGRAM_METADATA, metadata_data(2, &program, &Address::default(), OLD_IDL));
        metadata_account.lamports = SOL;
        set(svm, metadata, metadata_account)?;
        let idl_buffer = Address::new_unique();
        set(svm, idl_buffer, account(svm, PROGRAM_METADATA, metadata_data(1, &program, authority, NEW_IDL)))?;

        Ok(Self { program, program_data, buffer, metadata, idl_buffer })
    }

    /// The program runs the new executable, and its IDL is the new IDL.
    pub(crate) fn landed(&self, svm: &LiteSVM) -> bool {
        let executable = svm.get_account(&self.program_data).map(|account| account.data).unwrap_or_default();
        let idl = svm.get_account(&self.metadata).map(|account| account.data).unwrap_or_default();

        executable.get(PROGRAM_DATA_HEADER..).is_some_and(|installed| installed.starts_with(NEW_EXECUTABLE))
            && idl.get(METADATA_HEADER..) == Some(NEW_IDL)
    }

    /// The messages that name the new executable's hash and the new IDL's hash.
    pub(crate) fn upgrade_text(&self) -> String {
        format!(
            "upgrade program {} to the executable whose SHA-256 is {}",
            self.program,
            hex_hash(trimmed_executable())
        )
    }

    pub(crate) fn idl_text(&self) -> String {
        format!(
            "set the IDL of program {} to the json, compression none, encoding utf8 bytes whose SHA-256 is {}",
            self.program,
            hex_hash(NEW_IDL)
        )
    }

    /// The inputs of `program.release`, with `authority` as the spill.
    pub(crate) fn release_inputs(&self, authority: &Address) -> String {
        format!(
            r#"{{ "authority": "{authority}", "program": "{}", "buffer": "{}", "spill": "{authority}", "idlBuffer": "{}" }}"#,
            self.program, self.buffer, self.idl_buffer
        )
    }
}

fn setup() -> Result<Setup, Failure> {
    let mut svm = svm()?;
    let organization = Organization::create(&mut svm, "solana.org")?;
    publish_program_documents(&mut svm, &organization)?;
    let authority = funded(&mut svm, 10 * SOL)?;
    let release = Release::place(&mut svm, &authority.pubkey())?;
    svm.warp_to_slot(100);

    Ok(Setup { svm, organization, authority, release })
}

/// A metadata account of the program, or a buffer, holding `data` as JSON in UTF-8.
fn metadata_data(discriminator: u8, program: &Address, authority: &Address, data: &[u8]) -> Vec<u8> {
    let length = u32::try_from(data.len()).unwrap_or(0).to_le_bytes();

    [
        &[discriminator][..],
        program.as_ref(),
        authority.as_ref(),
        &[1, 1],
        &IDL_SEED,
        &[1, 0, 1, 0],
        &length,
        &[0; 5],
        data,
    ]
    .concat()
}

fn intent_documents(setup: &Setup, interface: &str, implementation: &str, inputs: &str) -> Result<Documents, Failure> {
    let id = |path: &str| path.rsplit('/').next().unwrap_or_default().to_owned();
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/{}@^1",
  "implementation": "solana.org/{}@^1",
  "inputs": {inputs}
}}"#,
        id(interface),
        id(implementation),
    );
    let catalog = compiled(&setup.organization)?;
    let compiled = catalog.compile_intent(&intent).map_err(report)?;

    Ok(Documents {
        interface: compiled.interface.bytes.clone(),
        implementation: compiled.implementation.bytes.clone(),
        intent: compiled.bytes,
        fee_payer: spec_address(&setup.authority.pubkey()),
    })
}

fn upgrade_documents(setup: &Setup) -> Result<Documents, Failure> {
    let inputs = format!(
        r#"{{ "authority": "{0}", "program": "{1}", "buffer": "{2}", "spill": "{0}" }}"#,
        setup.authority.pubkey(),
        setup.release.program,
        setup.release.buffer
    );

    intent_documents(setup, "interfaces/program.upgrade", "implementations/bpf-upgrade", &inputs)
}

/// The SHA-256 of `bytes` in hexadecimal, as a message names it.
fn hex_hash(bytes: &[u8]) -> String {
    solana_sha256_hasher::hashv(&[bytes]).to_bytes().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The new executable without the zeros that end it, which the builder hashes.
fn trimmed_executable() -> &'static [u8] {
    let end = NEW_EXECUTABLE.iter().rposition(|byte| *byte != 0).map_or(0, |last| last.saturating_add(1));

    NEW_EXECUTABLE.get(..end).unwrap_or_default()
}

fn idl_documents(setup: &Setup, buffer: &Address) -> Result<Documents, Failure> {
    let inputs = format!(
        r#"{{ "authority": "{}", "program": "{}", "buffer": "{buffer}" }}"#,
        setup.authority.pubkey(),
        setup.release.program
    );

    intent_documents(setup, "interfaces/program.setIdl", "implementations/program-metadata-idl", &inputs)
}

#[test]
fn the_authority_sets_the_idl_that_the_message_names() {
    let mut setup = setup().unwrap();
    let plan = prepare(&setup.svm, &idl_documents(&setup, &setup.release.idl_buffer).unwrap()).unwrap();
    assert!(plan.message.contains(&setup.release.idl_text()), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.authority]).unwrap();
    assert_eq!(&setup.svm.get_account(&setup.release.metadata).unwrap().data[METADATA_HEADER..], NEW_IDL);
}

/// Another key could rewrite the buffer after the plan, so the bytes that land would not be the
/// bytes whose hash the message names.
#[test]
fn the_builder_refuses_an_idl_buffer_that_another_key_controls() {
    let mut setup = setup().unwrap();
    let foreign = metadata_data(1, &setup.release.program, &Address::new_unique(), NEW_IDL);
    let foreign = account(&setup.svm, PROGRAM_METADATA, foreign);
    setup.svm.set_account(setup.release.idl_buffer, foreign).unwrap();
    let refused = prepare(&setup.svm, &idl_documents(&setup, &setup.release.idl_buffer).unwrap()).unwrap_err();

    assert!(refused.to_string().contains("bufferAuthority"), "{refused}");
}

#[test]
fn the_authority_upgrades_a_program_to_the_executable_that_the_message_names() {
    let mut setup = setup().unwrap();
    let plan = prepare(&setup.svm, &upgrade_documents(&setup).unwrap()).unwrap();
    let expected = format!(
        "{}, from buffer {}; the verify record of {} names {REPOSITORY} at commit {COMMIT}",
        setup.release.upgrade_text(),
        setup.release.buffer,
        setup.authority.pubkey()
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.authority]).unwrap();

    let data = setup.svm.get_account(&setup.release.program_data).unwrap().data;
    assert_eq!(&data[PROGRAM_DATA_HEADER..PROGRAM_DATA_HEADER + NEW_EXECUTABLE.len()], NEW_EXECUTABLE);
}

/// The release flow's two steps fit one transaction, so one plan holds both, each with its own
/// `verify_intent`, and the message names both hashes.
#[test]
fn one_transaction_runs_both_steps_of_a_release() {
    let mut setup = setup().unwrap();
    let inputs = setup.release.release_inputs(&setup.authority.pubkey());
    let release =
        intent_documents(&setup, "interfaces/program.release", "implementations/bpf-upgrade-and-idl", &inputs).unwrap();
    let steps = [upgrade_documents(&setup).unwrap(), idl_documents(&setup, &setup.release.idl_buffer).unwrap()];
    let flow = sdp_intents_planner::FlowStep {
        interface: &release.interface,
        implementation: &release.implementation,
        intent: &release.intent,
        step: 0,
        recovery: false,
    };

    let plan = sdp_intents_program_testing::prepare_flow_steps(&setup.svm, &[&steps[0], &steps[1]], flow).unwrap();
    assert!(
        plan.message.starts_with(&format!("steps 1-2 of 2: 1: {}", setup.release.upgrade_text())),
        "{}",
        plan.message
    );
    assert!(plan.message.contains(&format!(" || 2: {}", setup.release.idl_text())), "{}", plan.message);
    assert!(plan.message.contains(" || flow solana.org/bpf-upgrade-and-idl@1.0.0: release | "), "{}", plan.message);
    assert_eq!(plan.intents.iter().filter(|intent| intent.verify.is_some()).count(), 2);

    let known = [release.intent.as_slice()];
    let verified = sdp_intents_program_testing::verify_known(&setup.svm, &plan.transaction, &known).unwrap();
    assert_eq!(verified.message, plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.authority]).unwrap();
    assert!(setup.release.landed(&setup.svm));
}
