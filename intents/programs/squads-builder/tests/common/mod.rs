//! A Squads v4 multisig on the mainnet program in LiteSVM, with the squads builder beside it, and
//! the staged call of the builder, as a simulation of the planner runs it.

#![allow(dead_code)]

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_planner::{AccountMeta, Budget, Instruction, Simulation, Transaction};
use sdp_intents_program_testing::{send_instructions, simulate};
use sdp_intents_spec::builder::StagedResult;
use sdp_intents_spec::{AccountRole, Address};
use sdp_intents_squads::{self as squads, Member, ALL_PERMISSIONS};

const SQUADS_BUILDER: &[u8] = include_bytes!("../../../target/deploy/squads_builder.so");
/// `ProgramConfig`: the discriminator, the authority, the creation fee, the treasury, and 64
/// reserved bytes.
const PROGRAM_CONFIG_DISCRIMINATOR: [u8; 8] = [0xc4, 0xd2, 0x5a, 0xe7, 0x90, 0x95, 0x8c, 0x3f];
const SCRATCH_LEN: usize = 10_240;
pub const SOL: u64 = 1_000_000_000;

pub struct Squad {
    pub svm: LiteSVM,
    pub members: Vec<Keypair>,
    pub multisig: Address,
    pub vault: Address,
}

/// A multisig of `count` members, each with every permission, with a threshold of 1. The first
/// member pays for it.
pub fn squad(count: usize) -> Result<Squad, String> {
    let mut svm = sdp_intents_program_testing::svm()?;
    let squads_binary = sdp_intents_program_testing::fixture_program(
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/program-testing"),
        "squads_v4.so",
    )?;
    svm.add_program(solana(&squads::SQUADS_PROGRAM), &squads_binary).map_err(debug)?;
    svm.add_program(squads_builder::ID, SQUADS_BUILDER).map_err(debug)?;
    set_program_config(&mut svm)?;

    let members: Vec<Keypair> = (0..count).map(|_| Keypair::new()).collect();
    members.iter().try_for_each(|member| svm.airdrop(&member.pubkey(), 10 * SOL).map(drop).map_err(debug))?;

    let create_key = Keypair::new();
    let entries: Vec<Member> =
        members.iter().map(|member| Member { key: spec(&member.pubkey()), permissions: ALL_PERMISSIONS }).collect();
    let treasury = Address([7; 32]);
    let create = squads::create_multisig(&entries, 1, &spec(&create_key.pubkey()), &treasury)?;
    let creator = members.first().ok_or("a multisig needs a member")?;
    send(&mut svm, creator, &[create], &[creator, &create_key])?;

    let multisig = squads::multisig_address(&spec(&create_key.pubkey()))?;
    let vault = squads::vault_address(&multisig)?;
    svm.airdrop(&solana(&vault), 5 * SOL).map_err(debug)?;

    Ok(Squad { svm, members, multisig, vault })
}

/// The program config with no creation fee.
fn set_program_config(svm: &mut LiteSVM) -> Result<(), String> {
    let address = solana(&squads::program_config_address()?);
    let data = [&PROGRAM_CONFIG_DISCRIMINATOR[..], &[0; 32], &0u64.to_le_bytes(), &[7; 32], &[0; 64]].concat();

    set_account(svm, &address, &squads::SQUADS_PROGRAM, data)
}

pub fn set_account(
    svm: &mut LiteSVM,
    address: &solana_address::Address,
    owner: &Address,
    data: Vec<u8>,
) -> Result<(), String> {
    let account = solana_account::Account {
        lamports: svm.minimum_balance_for_rent_exemption(data.len()),
        data,
        owner: solana(owner),
        executable: false,
        rent_epoch: 0,
    };

    svm.set_account(*address, account).map_err(debug)
}

pub fn send(
    svm: &mut LiteSVM,
    fee_payer: &Keypair,
    instructions: &[Instruction],
    signers: &[&Keypair],
) -> Result<(), String> {
    let sent = send_instructions(svm, &spec(&fee_payer.pubkey()), instructions, signers);
    svm.expire_blockhash();

    sent.map(drop).map_err(debug)
}

/// The instructions that the builder returns in staged mode for `data` over `accounts`, after the
/// rounds that it asks for. Each round passes the accounts that the builder asked for so far.
pub fn staged_build(
    svm: &mut LiteSVM,
    data: &[u8],
    accounts: &[Address],
    fee_payer: &Address,
) -> Result<Vec<Instruction>, String> {
    let scratch = Address(Keypair::new().pubkey().to_bytes());
    set_account(svm, &solana(&scratch), &Address(squads_builder::ID.to_bytes()), vec![0; SCRATCH_LEN])?;

    let mut extra: Vec<Address> = Vec::new();

    loop {
        let metas =
            accounts.iter().chain(&extra).map(|address| AccountMeta { address: *address, role: AccountRole::Readonly });
        let scratch_meta = AccountMeta { address: scratch, role: AccountRole::Writable };
        let call = Instruction {
            program: Address(squads_builder::ID.to_bytes()),
            accounts: metas.chain([scratch_meta]).collect(),
            data: data.to_vec(),
        };
        let transaction = Transaction {
            fee_payer: *fee_payer,
            instructions: vec![call],
            budget: Budget::MAXIMUM,
            priority_fee_lamports: 0,
        };
        let result = simulate(svm, &Simulation { transaction, observe: vec![scratch], fixed: None, state: Vec::new() });

        if let Some(error) = result.error {
            return Err(format!("{error}: {:?}", result.logs));
        }

        let return_data = result.return_data.ok_or("the builder returned nothing")?.data;
        let scratch_data = result.accounts.into_iter().flatten().next().ok_or("no scratch")?.data;

        match StagedResult::parse(&return_data, &scratch_data).map_err(debug)? {
            StagedResult::MoreAccounts(requested) => extra.extend_from_slice(requested),
            StagedResult::Refused(refused) => return Err(String::from_utf8_lossy(refused.code).into_owned()),
            StagedResult::Ready(ready) => {
                return ready
                    .instructions()
                    .map_err(debug)?
                    .map(|instruction| {
                        let instruction = instruction.map_err(debug)?;
                        let accounts = instruction
                            .accounts
                            .iter()
                            .map(|meta| Ok(AccountMeta { address: meta.address, role: meta.role().map_err(debug)? }))
                            .collect::<Result<_, String>>()?;

                        Ok(Instruction { program: *instruction.program, accounts, data: instruction.data.to_vec() })
                    })
                    .collect();
            }
        }
    }
}

pub fn spec(address: &solana_address::Address) -> Address {
    Address(address.to_bytes())
}

pub fn solana(address: &Address) -> solana_address::Address {
    solana_address::Address::new_from_array(address.0)
}

pub fn debug(error: impl core::fmt::Debug) -> String {
    format!("{error:?}")
}
