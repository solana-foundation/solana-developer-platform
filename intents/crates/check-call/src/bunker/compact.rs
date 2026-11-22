use sdp_intents_bunker_wire::Invocation;
use sdp_intents_registry_client::instruction_discriminator;
use sdp_intents_spec::Address;

pub fn compact_invocation(data: &[u8], accounts: &[Address]) -> Result<Option<Invocation>, String> {
    let (offset, first_account) = if data.starts_with(&instruction_discriminator("execute_compact")) {
        (8, 4)
    } else if data.starts_with(&instruction_discriminator("execute_compact_with_fee")) {
        let mint = accounts.get(5).ok_or("the payment has no mint account")?;
        (16, if *mint == Address([0; 32]) { 6 } else { 9 })
    } else {
        return Ok(None);
    };
    let (length, bytes) =
        data.get(offset..).and_then(|bytes| bytes.split_first_chunk::<4>()).ok_or("the invocation has no length")?;
    let length = usize::try_from(u32::from_le_bytes(*length)).map_err(|_| "the invocation is too large")?;
    let bytes = bytes.get(..length).ok_or("the invocation ends early")?;
    let accounts = accounts.get(first_account..).ok_or("the invocation has no check accounts")?;

    Invocation::decode(bytes, accounts).map(Some).map_err(|error| error.to_string())
}
