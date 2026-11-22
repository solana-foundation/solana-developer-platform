use sdp_intents_planner::Instruction;
use sdp_intents_registry_client::instruction_discriminator;
use sdp_intents_spec::{AccountRole, Address};

use super::{addresses, meta, wallet_lookup_address, BunkerCall, MessageAge, MessageWindow, BUNKER_PROGRAM};

pub struct Settings<'a> {
    pub owner: &'a Address,
    pub nonce: u64,
    pub cluster: &'a str,
    pub window: MessageWindow,
    pub maximum: MessageAge,
}

pub fn settings_call(settings: &Settings<'_>) -> Result<BunkerCall, String> {
    let addresses = addresses(settings.owner)?;
    let text = sdp_intents_bunker_text::bunker_settings_text(
        &addresses.vault,
        settings.cluster,
        settings.nonce,
        settings.maximum,
        settings.window,
    );
    let instruction = Instruction {
        program: BUNKER_PROGRAM,
        accounts: vec![
            meta(addresses.bunker, AccountRole::Writable),
            meta(addresses.vault, AccountRole::Readonly),
            meta(wallet_lookup_address(&addresses.vault)?, AccountRole::Writable),
        ],
        data: [
            &instruction_discriminator("configure")[..],
            &settings.maximum.seconds().to_le_bytes(),
            &settings.window.issued_at().to_le_bytes(),
            &settings.window.expires_at().to_le_bytes(),
        ]
        .concat(),
    };

    Ok(BunkerCall {
        text,
        instructions: vec![instruction],
        expires_at: settings.window.expires_at(),
        compute_unit_limit: 150_000,
        loaded_accounts_data_size_limit: 1_000_000,
    })
}
