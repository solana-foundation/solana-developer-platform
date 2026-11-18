//! Guards that a stored transaction holds, such as a multisig's: the registry's `remember_guards`
//! before the intent's instructions, and its `check_guards` after them. Squads runs a stored
//! transaction's instructions by CPI, which Lighthouse refuses, so the registry evaluates the guards
//! as `check_intent_after` does. Whoever executes the transaction, the guards hold.
//!
//! `remember_guards` creates a memory account of the payer, funded by the payer, and writes each
//! guarded account's state to it. `check_guards` evaluates the guards from that state, then closes
//! the memory account to the payer. The payer is the intent's rent payer, such as the multisig's
//! vault. Its rent allowance is the rent of the accounts that the instructions create, which the
//! registry computes when it checks.
//!
//! allow-verbose: the calls' wire format, which the registry, the planner, and a multisig's builder
//! each build byte for byte.
//!
//! Each call's accounts are the payer, the memory account, the System program, the two version
//! accounts, the implementation's account table, then the guarded accounts. Its data is the intent,
//! the outputs, and the bumps of the implementation's program addresses, each a borsh `Vec<u8>`.

use alloc::vec::Vec;

use sdp_intents_engine::{find_program_address, version_address, Recipe};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{AccountRole, Address, REGISTRY_PROGRAM};

use crate::{guarded_addresses, GuardError, Meta};

pub const REMEMBER_GUARDS: [u8; 8] = [0x52, 0x80, 0xd8, 0x38, 0xc9, 0xc6, 0x4d, 0x8a];
pub const CHECK_GUARDS: [u8; 8] = [0x36, 0xe2, 0x74, 0xdf, 0x69, 0x17, 0x6c, 0x64];
/// The seed of a payer's memory account, before the payer.
pub const HELD_GUARDS_SEED: &[u8] = b"guards";
const SYSTEM_PROGRAM: Address = Address([0; 32]);

/// One call of the registry, in the form that every caller converts to its own instruction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardCall {
    pub program: Address,
    pub accounts: Vec<Meta>,
    pub data: Vec<u8>,
}

/// The two calls around an intent's instructions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeldGuards {
    pub remember: GuardCall,
    pub check: GuardCall,
}

/// What the calls name: the resolved recipe, the intent as the registry parses it, its outputs, and
/// the payer, which is the recipe's rent payer.
pub struct HeldGuardInputs<'h, 'a> {
    pub recipe: &'h Recipe<'a>,
    pub intent: &'h [u8],
    pub outputs: &'h [u8],
}

impl HeldGuardInputs<'_, '_> {
    /// The calls around `built`, the intent's instructions.
    pub fn calls(&self, built: impl IntoIterator<Item = Meta>) -> Result<HeldGuards, GuardError> {
        let payer = *self.recipe.payers().rent;
        let guarded = guarded_addresses(built, &payer);
        let interface = self.recipe.interface().id();
        let implementation = self.recipe.implementation().id();
        let version = |kind, id| version_address(kind, id).ok_or(GuardError::Unresolved);
        let table_len = self.recipe.implementation().accounts().map_err(sdp_intents_engine::EngineError::from)?.len();
        let table = (0u8..)
            .take(table_len)
            .map(|account| self.recipe.address(account).copied().ok_or(GuardError::Unresolved))
            .collect::<Result<Vec<_>, _>>()?;

        let readonly = |address: Address| Meta { address, role: AccountRole::Readonly };
        let fixed = [
            Meta { address: payer, role: AccountRole::WritableSigner },
            Meta { address: memory_address(&payer).ok_or(GuardError::Unresolved)?, role: AccountRole::Writable },
            readonly(SYSTEM_PROGRAM),
            readonly(version(DocumentKind::Interface, interface)?),
            readonly(version(DocumentKind::Implementation, implementation)?),
        ];
        let accounts: Vec<Meta> = fixed.into_iter().chain(table.into_iter().chain(guarded).map(readonly)).collect();
        let bumps = self.recipe.bumps().map_err(GuardError::from)?;
        let arguments = [vec_bytes(self.intent)?, vec_bytes(self.outputs)?, vec_bytes(bumps.as_slice())?].concat();
        let call = |discriminator: [u8; 8]| GuardCall {
            program: REGISTRY_PROGRAM,
            accounts: accounts.clone(),
            data: [&discriminator[..], &arguments].concat(),
        };

        Ok(HeldGuards { remember: call(REMEMBER_GUARDS), check: call(CHECK_GUARDS) })
    }
}

/// The memory account of `payer`.
pub fn memory_address(payer: &Address) -> Option<Address> {
    find_program_address(&[HELD_GUARDS_SEED, &payer.0], &REGISTRY_PROGRAM)
}

fn vec_bytes(bytes: &[u8]) -> Result<Vec<u8>, GuardError> {
    let len = u32::try_from(bytes.len()).map_err(|_| GuardError::Overflow)?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}
