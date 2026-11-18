//! A proposal of the intent that the signer states. The builder reads the intent's interface and
//! implementation from the registry's version accounts, resolves its accounts over `MoreAccounts`
//! rounds, builds its instructions with the engine, and compiles them into Squads' compact message:
//! the counts of signers, writable signers, and writable non-signers, the keys in that order, each
//! instruction with a one-byte account count and a two-byte data length, and no lookup tables.
//! Each key takes the union of its roles, as the message form does. A static recipe builds here,
//! and a program recipe's build comes from the planner (`stated_build.rs`).

use alloc::vec::Vec;

use pinocchio::account::{AccountView, Ref};
use sdp_intents_engine::{AccountData, Chain, MessageInstruction, Payers, Recipe, Resolution};
use sdp_intents_spec::{AccountRole, Address, RecipeKind, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::refusal::{Refusal, Stop};
use crate::stated_build::{checked, extra_accounts};
use sdp_intents_lighthouse::{GuardCall, HeldGuardInputs, Meta};
use sdp_intents_spec::builder::StatedBuild;

/// One instruction that the engine built, held whole for the compile.
pub struct BuiltInstruction {
    program: Address,
    accounts: Vec<(Address, AccountRole)>,
    data: Vec<u8>,
}

impl BuiltInstruction {
    pub fn new(program: Address, accounts: Vec<(Address, AccountRole)>, data: Vec<u8>) -> Self {
        Self { program, accounts, data }
    }
}

impl MessageInstruction for BuiltInstruction {
    fn program(&self) -> Address {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        self.accounts.get(index).copied()
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}

/// The engine's chain over the builder's accounts, each with a shared borrow of its data.
pub struct ViewChain<'a> {
    views: &'a [AccountView],
    data: Vec<Ref<'a, [u8]>>,
}

impl<'a> ViewChain<'a> {
    pub fn borrow(views: &'a [AccountView]) -> Result<Self, Stop> {
        let data = views.iter().map(AccountView::try_borrow).collect::<Result<Vec<_>, _>>()?;

        Ok(Self { views, data })
    }

    pub fn view(&self, address: &Address) -> Option<&'a AccountView> {
        self.views.iter().find(|view| view.address().as_ref() == address.0)
    }

    /// The document in a version account that the registry owns.
    pub fn version(&self, address: &pinocchio::address::Address) -> Result<&[u8], Refusal> {
        let position = self.views.iter().position(|view| view.address() == address).ok_or(Refusal::NotAVersion)?;
        let view = self.views.get(position).ok_or(Refusal::NotAVersion)?;

        if view.owner().as_array() != &REGISTRY_PROGRAM.0 {
            return Err(Refusal::NotAVersion);
        }

        self.data.get(position).and_then(|data| data.get(VERSION_HEADER_LEN..)).ok_or(Refusal::NotAVersion)
    }
}

impl Chain for ViewChain<'_> {
    fn account(&self, address: &Address) -> Option<AccountData<'_>> {
        let position = self.views.iter().position(|view| view.address().as_ref() == address.0)?;
        let view = self.views.get(position)?;

        Some(AccountData {
            owner: bytemuck::try_from_bytes(view.owner().as_ref()).ok()?,
            data: self.data.get(position)?,
            lamports: view.lamports(),
        })
    }
}

/// What a resolve of the stated intent found: its instructions, or the accounts of the next round.
pub enum Resolved {
    Built(Vec<BuiltInstruction>),
    MoreAccounts(Vec<Address>),
}

/// Builds the stated intent with `vault` as both payers, from the planner's build of it
/// (`sdp_intents_spec::builder::StatedBuild`). A stated flow builds each step (`flow.rs`).
pub fn build_stated(
    chain: &ViewChain<'_>,
    documents: [&[u8]; 2],
    intent: &[u8],
    vault: &Address,
    stated_build: &[u8],
) -> Result<Resolved, Stop> {
    let [_, implementation] = documents;
    let kind = sdp_intents_spec::Implementation::parse(implementation).and_then(|parsed| parsed.recipe());

    match kind.map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Flow => crate::flow::build_flow(chain, documents, intent, vault, stated_build),
        _ => {
            build_one(chain, documents, intent, vault, &StatedBuild::read(stated_build).map_err(|_| Refusal::BadBuild)?)
        }
    }
}

/// Builds one stated intent, or a step of a stated flow. A static recipe builds here, and its build
/// holds only its outputs.
pub fn build_one(
    chain: &ViewChain<'_>,
    documents: [&[u8]; 2],
    intent: &[u8],
    vault: &Address,
    build: &StatedBuild<'_>,
) -> Result<Resolved, Stop> {
    let [interface, implementation] = documents;
    let payers = Payers { fee: vault, rent: vault };
    let mut recipe =
        Recipe::parse_published(interface, implementation, intent, payers).map_err(|_| Refusal::BadIntent)?;

    if let Resolution::Missing(missing) = recipe.resolve(chain).map_err(|_| Refusal::BadIntent)? {
        return Ok(Resolved::MoreAccounts(missing.addresses().copied().collect()));
    }

    let inner = match recipe.implementation().recipe().map_err(|_| Refusal::BadIntent)? {
        RecipeKind::Static => {
            let only_outputs = build.section.is_empty() && build.bumps.is_empty() && build.extra_accounts.is_empty();
            let outputs = static_outputs(&recipe)?;

            if !only_outputs || outputs != build.outputs {
                return Err(Refusal::BadBuild.into());
            }

            Inner { instructions: static_instructions(&recipe, chain)?, outputs }
        }
        RecipeKind::Program => {
            recipe.state_builder_bumps(build.bumps).map_err(|_| Refusal::BadBuild)?;

            let extra = extra_accounts(build);
            let call = recipe.builder_call(chain, &extra).map_err(|_| Refusal::BadIntent)?;
            let named = call.accounts().map(|account| account.map(|account| *account.address));
            let named = named.collect::<Result<Vec<_>, _>>().map_err(|_| Refusal::BadIntent)?;
            let needed: Vec<Address> = named
                .iter()
                .chain([call.program, vault])
                .filter(|address| chain.view(address).is_none())
                .fold(Vec::new(), |mut needed, address| {
                    if !needed.contains(address) {
                        needed.push(*address);
                    }

                    needed
                });

            if !needed.is_empty() {
                return Ok(Resolved::MoreAccounts(needed));
            }

            let vault_view = chain.view(vault).ok_or(Refusal::BadIntent)?;

            checked(build, &recipe, chain, vault_view)?
        }
        _ => return Err(Refusal::NotBuildable.into()),
    };

    Ok(Resolved::Built(held(&recipe, intent, inner)?))
}

/// A stated intent's instructions and its outputs, in borsh.
pub struct Inner {
    pub instructions: Vec<BuiltInstruction>,
    pub outputs: Vec<u8>,
}

/// The instructions between the registry's held guards when the intent asks for assertions, so the
/// stored transaction checks the intent's postconditions whoever executes it.
fn held(recipe: &Recipe<'_>, intent: &[u8], inner: Inner) -> Result<Vec<BuiltInstruction>, Refusal> {
    if !recipe.intent().options().map_err(|_| Refusal::BadIntent)?.assertions {
        return Ok(inner.instructions);
    }

    let named = inner.instructions.iter().flat_map(|instruction| instruction.accounts.iter());
    let named = named.map(|(address, role)| Meta { address: *address, role: *role });
    let calls =
        HeldGuardInputs { recipe, intent, outputs: &inner.outputs }.calls(named).map_err(|_| Refusal::BadIntent)?;
    let instruction = |call: GuardCall| {
        let accounts = call.accounts.iter().map(|meta| (meta.address, meta.role)).collect();

        BuiltInstruction { program: call.program, accounts, data: call.data }
    };

    Ok([instruction(calls.remember)].into_iter().chain(inner.instructions).chain([instruction(calls.check)]).collect())
}

/// A static recipe binds each output to an account, and an address in borsh is its 32 bytes.
fn static_outputs(recipe: &Recipe<'_>) -> Result<Vec<u8>, Refusal> {
    let count = recipe.interface().outputs().map_err(|_| Refusal::BadIntent)?.len();
    let outputs = (0u8..).take(count).map(|output| recipe.output_address(output).map(|address| address.0));

    outputs.collect::<Result<Vec<_>, _>>().map(|outputs| outputs.concat()).map_err(|_| Refusal::BadIntent)
}

fn static_instructions(recipe: &Recipe<'_>, chain: &ViewChain<'_>) -> Result<Vec<BuiltInstruction>, Refusal> {
    let built = recipe.instructions(chain).map_err(|_| Refusal::BadIntent)?;

    built
        .map(|instruction| {
            let instruction = instruction.map_err(|_| Refusal::BadIntent)?;
            let accounts = instruction
                .accounts()
                .map(|account| account.map(|account| (*account.address, account.role)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| Refusal::BadIntent)?;
            let data = instruction.data().try_fold(Vec::new(), |mut data, segment| {
                data.extend_from_slice(segment.map_err(|_| Refusal::BadIntent)?.as_slice());

                Ok::<Vec<u8>, Refusal>(data)
            })?;

            Ok(BuiltInstruction { program: *instruction.program, accounts, data })
        })
        .collect()
}

/// A key of the message and the union of its roles. A program is a readonly key.
struct Key {
    address: Address,
    role: AccountRole,
}

/// The compact message of `instructions`. Every signer must be `vault`, the only account that the
/// multisig signs for.
pub fn compile(instructions: &[BuiltInstruction], vault: &Address) -> Result<Vec<u8>, Refusal> {
    let named = instructions.iter().flat_map(|instruction| {
        instruction.accounts.iter().copied().chain([(instruction.program, AccountRole::Readonly)])
    });
    let mut keys = named.fold(Vec::<Key>::new(), |mut keys, (address, role)| {
        match keys.iter_mut().find(|key| key.address == address) {
            Some(key) => {
                key.role = AccountRole::new(key.role.writable() || role.writable(), key.role.signer() || role.signer())
            }
            None => keys.push(Key { address, role }),
        }

        keys
    });

    if keys.iter().any(|key| key.role.signer() && key.address != *vault) {
        return Err(Refusal::NotVaultSigner);
    }

    keys.sort_by_key(|key| match (key.role.signer(), key.role.writable()) {
        (true, true) => 0,
        (true, false) => 1,
        (false, true) => 2,
        (false, false) => 3,
    });

    let count = |predicate: fn(&Key) -> bool| u8::try_from(keys.iter().filter(|key| predicate(key)).count());
    let header = [
        count(|key| key.role.signer()).map_err(|_| Refusal::TooLarge)?,
        count(|key| key.role.signer() && key.role.writable()).map_err(|_| Refusal::TooLarge)?,
        count(|key| !key.role.signer() && key.role.writable()).map_err(|_| Refusal::TooLarge)?,
    ];
    let index = |address: &Address| {
        keys.iter().position(|key| key.address == *address).and_then(|position| u8::try_from(position).ok())
    };

    let mut message = header.to_vec();
    message.push(u8::try_from(keys.len()).map_err(|_| Refusal::TooLarge)?);
    keys.iter().for_each(|key| message.extend_from_slice(&key.address.0));
    message.push(u8::try_from(instructions.len()).map_err(|_| Refusal::TooLarge)?);

    for instruction in instructions {
        message.push(index(&instruction.program).ok_or(Refusal::TooLarge)?);
        message.push(u8::try_from(instruction.accounts.len()).map_err(|_| Refusal::TooLarge)?);

        for (address, _) in &instruction.accounts {
            message.push(index(address).ok_or(Refusal::TooLarge)?);
        }

        let data_len = u16::try_from(instruction.data.len()).map_err(|_| Refusal::TooLarge)?;
        message.extend_from_slice(&data_len.to_le_bytes());
        message.extend_from_slice(&instruction.data);
    }

    message.push(0);

    Ok(message)
}
