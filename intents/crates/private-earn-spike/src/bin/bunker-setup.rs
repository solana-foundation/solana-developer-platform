//! `bunker-setup --rpc <url> --keypair <path>`: creates the ring program's ring and its user tree
//! on a surfnet, when it has neither, so that the playground's bunker owners can register. The
//! keypair is the program's upgrade authority, which `e2e/playground.mjs` names with a cheatcode.

use std::process::ExitCode;

use sdp_intents_private_earn_spike::bunker::program::{init_users, users};
use sdp_intents_private_earn_spike::program::{init_ring, ring_config};
use sdp_intents_private_earn_spike::Rpc;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer as _;

/// The protocol config of Zolana's localnet snapshot.
const PROTOCOL_CONFIG: Address = Address::from_str_const("EienwBSpsbAetT3RAAMzVA9rB5RHgCF7yTH7FFST6AK5");

fn main() -> ExitCode {
    match run(std::env::args().skip(1).collect()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: Vec<String>) -> Result<(), String> {
    let value = |name: &str| {
        let at = args.iter().position(|arg| arg == name).ok_or(format!("`{name}` is missing"))?;
        args.get(at.saturating_add(1)).cloned().ok_or(format!("`{name}` has no value"))
    };
    let rpc = Rpc::new(&value("--rpc")?);
    let authority = keypair(&value("--keypair")?)?;
    let table = Keypair::new().pubkey();

    if !rpc.exists(&ring_config())? {
        rpc.send(&[init_ring(&authority.pubkey(), &PROTOCOL_CONFIG)], &authority, &table)?;
        println!("created the ring at {}", ring_config());
    }

    if !rpc.exists(&users())? {
        rpc.send(&[init_users(&authority.pubkey())], &authority, &table)?;
        println!("created the user tree at {}", users());
    }

    Ok(())
}

/// A keypair file as the Solana CLI writes it: a JSON list of the 64 bytes.
fn keypair(path: &str) -> Result<Keypair, String> {
    let text = std::fs::read_to_string(path).map_err(|cause| format!("{path}: {cause}"))?;
    let bytes: Vec<u8> = serde_json::from_str(&text).map_err(|cause| format!("{path}: {cause}"))?;
    let secret: [u8; 32] = bytes.get(..32).and_then(|secret| secret.try_into().ok()).ok_or("the keypair is short")?;

    Ok(Keypair::new_from_array(secret))
}
