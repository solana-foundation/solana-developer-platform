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
    program: Address,
    program_data: Address,
    buffer: Address,
}

fn setup() -> Result<Setup, Failure> {
    let mut svm = svm()?;
    svm.add_program(program_builder::ID, PROGRAM_BUILDER).map_err(|error| failure(format!("{error:?}")))?;
    let organization = Organization::create(&mut svm, "solana.org")?;
    for (interface_name, implementation_name) in
        [("program.upgrade", "bpf-upgrade"), ("program.setIdl", "program-metadata-idl")]
    {
        let mut catalog = catalog(&organization);
        let interface =
            catalog.compile_interface(&read(&format!("interfaces/{interface_name}"))?).map_err(report)?.bytes.clone();
        let compiled = catalog
            .compile_implementation(&read(&format!("implementations/{implementation_name}"))?)
            .map_err(report)?;
        let implementation = compiled.bytes.clone();
        let interface_index = organization.create_interface(&mut svm, interface_name)?;
        organization.publish(&mut svm, interface_name, &interface, None)?;
        let implementation_index =
            organization.create_implementation(&mut svm, implementation_name, &interface_index)?;
        organization.publish(&mut svm, implementation_name, &implementation, Some(interface_index))?;
        let version = DocumentTarget::of(&implementation)?.version;
        organization.approve(&mut svm, &organization.approval(&interface_index, &implementation_index), &version)?;
    }

    let authority = funded(&mut svm, 10 * SOL)?;
    let program = Address::new_unique();
    svm.add_program(program, OLD_EXECUTABLE).map_err(|error| failure(format!("{error:?}")))?;
    let (program_data, _) = Address::find_program_address(&[program.as_ref()], &address(LOADER));
    let mut data_account = svm.get_account(&program_data).ok_or_else(|| failure("no program data".into()))?;
    let Some([tag, key @ ..]) = data_account.data.get_mut(12..45) else {
        return Err(failure("the program data is too short".into()));
    };
    *tag = 1;
    key.copy_from_slice(authority.pubkey().as_ref());
    svm.set_account(program_data, data_account).map_err(|error| failure(format!("{error:?}")))?;

    let buffer = Address::new_unique();
    let buffer_data = [&1u32.to_le_bytes()[..], &[1], authority.pubkey().as_ref(), NEW_EXECUTABLE].concat();
    let buffer_account = account(&svm, LOADER, buffer_data);
    svm.set_account(buffer, buffer_account).map_err(|error| failure(format!("{error:?}")))?;

    let (record, _) = Address::find_program_address(
        &[b"otter_verify", authority.pubkey().as_ref(), program.as_ref()],
        &address(VERIFY_PROGRAM),
    );
    let text = |value: &str| [&u32::try_from(value.len()).unwrap_or(0).to_le_bytes()[..], value.as_bytes()].concat();
    let record_data = [
        &BUILD_PARAMS_DISCRIMINATOR[..],
        program.as_ref(),
        authority.pubkey().as_ref(),
        &text("0.4.1"),
        &text(REPOSITORY),
        &text(COMMIT),
        &0u32.to_le_bytes(),
        &0u64.to_le_bytes(),
        &[255],
    ]
    .concat();
    let record_account = account(&svm, VERIFY_PROGRAM, record_data);
    svm.set_account(record, record_account).map_err(|error| failure(format!("{error:?}")))?;
    svm.warp_to_slot(100);

    Ok(Setup { svm, organization, authority, program, program_data, buffer })
}

/// A metadata account of the program, or a buffer, holding `data` as JSON in UTF-8.
fn metadata_data(discriminator: u8, program: &Address, data: &[u8]) -> Vec<u8> {
    let length = u32::try_from(data.len()).unwrap_or(0).to_le_bytes();

    [&[discriminator][..], program.as_ref(), &[0; 32], &[1, 1], &IDL_SEED, &[1, 0, 1, 0], &length, &[0; 5], data]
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
    let mut catalog = catalog(&setup.organization);
    catalog.compile_interface(&read(interface)?).map_err(report)?;
    catalog.compile_implementation(&read(implementation)?).map_err(report)?;
    let compiled = catalog.compile_intent(&intent).map_err(report)?;

    Ok(Documents {
        interface: compiled.interface.bytes.clone(),
        implementation: compiled.implementation.bytes.clone(),
        intent: compiled.bytes,
        fee_payer: spec_address(&setup.authority.pubkey()),
    })
}

#[test]
fn the_authority_sets_the_idl_that_the_message_names() {
    let mut setup = setup().unwrap();
    let metadata_binary = sdp_intents_program_testing::fixture_program(
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/program-testing"),
        "program_metadata.so",
    )
    .unwrap();
    setup.svm.add_program(address(PROGRAM_METADATA), &metadata_binary).unwrap();

    let (metadata, _) = Address::find_program_address(&[setup.program.as_ref(), &IDL_SEED], &address(PROGRAM_METADATA));
    let mut metadata_account = account(&setup.svm, PROGRAM_METADATA, metadata_data(2, &setup.program, OLD_IDL));
    metadata_account.lamports = SOL;
    setup.svm.set_account(metadata, metadata_account).unwrap();
    let buffer = Address::new_unique();
    let buffer_account = account(&setup.svm, PROGRAM_METADATA, metadata_data(1, &setup.program, NEW_IDL));
    setup.svm.set_account(buffer, buffer_account).unwrap();

    let inputs = format!(
        r#"{{ "authority": "{}", "program": "{}", "buffer": "{buffer}" }}"#,
        setup.authority.pubkey(),
        setup.program
    );
    let documents =
        intent_documents(&setup, "interfaces/program.setIdl", "implementations/program-metadata-idl", &inputs).unwrap();
    let plan = prepare(&setup.svm, &documents).unwrap();
    let hash: String =
        solana_sha256_hasher::hashv(&[NEW_IDL]).to_bytes().iter().map(|byte| format!("{byte:02x}")).collect();
    let expected = format!(
        "set the IDL of program {} to the json, compression none, encoding utf8 bytes whose SHA-256 is {hash}",
        setup.program
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.authority]).unwrap();
    assert_eq!(&setup.svm.get_account(&metadata).unwrap().data[METADATA_HEADER..], NEW_IDL);
}

#[test]
fn the_authority_upgrades_a_program_to_the_executable_that_the_message_names() {
    let mut setup = setup().unwrap();
    let inputs = format!(
        r#"{{ "authority": "{0}", "program": "{1}", "buffer": "{2}", "spill": "{0}" }}"#,
        setup.authority.pubkey(),
        setup.program,
        setup.buffer
    );
    let documents =
        intent_documents(&setup, "interfaces/program.upgrade", "implementations/bpf-upgrade", &inputs).unwrap();
    let plan = prepare(&setup.svm, &documents).unwrap();

    let trimmed = &NEW_EXECUTABLE[..NEW_EXECUTABLE.iter().rposition(|byte| *byte != 0).map_or(0, |last| last + 1)];
    let hash: String =
        solana_sha256_hasher::hashv(&[trimmed]).to_bytes().iter().map(|byte| format!("{byte:02x}")).collect();
    let expected = format!(
        "upgrade program {} to the executable whose SHA-256 is {hash}, from buffer {}; the verify record of {} names {REPOSITORY} at commit {COMMIT}",
        setup.program,
        setup.buffer,
        setup.authority.pubkey()
    );
    assert!(plan.message.contains(&expected), "{}", plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.authority]).unwrap();

    let data = setup.svm.get_account(&setup.program_data).unwrap().data;
    assert_eq!(&data[PROGRAM_DATA_HEADER..PROGRAM_DATA_HEADER + NEW_EXECUTABLE.len()], NEW_EXECUTABLE);
}
