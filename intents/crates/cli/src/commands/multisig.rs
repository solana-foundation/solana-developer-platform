//! `sdp-intents squads-create`: creates a Squads v4 multisig of the keypair and any `--member`, with
//! a threshold of 1, for `apply --squads --execute` and the Squads e2e on a local surfnet.

use std::path::PathBuf;

use sdp_intents_client::json::base58;
use sdp_intents_client::{Client, Keypair, Signer as _};
use sdp_intents_planner::{Budget, Transaction};
use sdp_intents_spec::Address;

use crate::args::{address, keypair};
use crate::lint::Outcome;
use sdp_intents_squads as squads;

#[derive(clap::Args)]
pub struct SquadsCreateArgs {
    #[arg(long)]
    rpc: String,

    /// The keypair of the first member, which can initiate, vote, and execute, and which pays.
    #[arg(long)]
    keypair: PathBuf,

    /// Another member, as `<address>:<permission mask>`: 1 initiates, 2 votes, and 4 executes.
    #[arg(long = "member")]
    members: Vec<String>,
}

pub fn run(args: &SquadsCreateArgs) -> Result<Outcome, String> {
    let member = keypair(&args.keypair)?;
    let create_key = Keypair::new();
    let client = Client::new(&args.rpc);

    let config = client.accounts(&[squads::program_config_address()?]).map_err(|error| error.to_string())?;
    let config = config.into_iter().next().flatten().ok_or("the cluster has no Squads v4 program config")?;
    let treasury = squads::treasury(&config.data)?;

    let member_address = Address(member.pubkey().to_bytes());
    let create_address = Address(create_key.pubkey().to_bytes());
    let others = args.members.iter().map(|member| parse_member(member)).collect::<Result<Vec<_>, _>>()?;
    let members: Vec<squads::Member> = [squads::Member { key: member_address, permissions: squads::ALL_PERMISSIONS }]
        .into_iter()
        .chain(others)
        .collect();
    let transaction = Transaction {
        fee_payer: member_address,
        instructions: vec![squads::create_multisig(&members, 1, &create_address, &treasury)?],
        budget: Budget {
            compute_unit_limit: 200_000,
            loaded_accounts_data_size_limit: 16 * 1024 * 1024,
            heap_size: 32 * 1024,
        },
        priority_fee_lamports: 0,
    };
    client.send(&transaction, &[&member, &create_key]).map_err(|error| error.to_string())?;

    let multisig = squads::multisig_address(&create_address)?;
    println!("multisig {}", base58(&multisig));
    println!("vault {}", base58(&squads::vault_address(&multisig)?));

    Ok(Outcome::Clean)
}

fn parse_member(text: &str) -> Result<squads::Member, String> {
    let (member, permissions) = text.split_once(':').ok_or_else(|| format!("`{text}` is not `<address>:<mask>`"))?;
    let key = address(member)?;
    let permissions = permissions.parse().map_err(|_| format!("`{permissions}` is not a permission mask"))?;

    Ok(squads::Member { key, permissions })
}
