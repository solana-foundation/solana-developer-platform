//! Resolves the extra accounts of a transfer hook, as Token-2022 resolves them when it calls the
//! hook. A meta can name the key of an earlier account, which the builder already knows, or bytes in
//! the data of an earlier account. For data, the builder asks for that account with `MoreAccounts`,
//! and the next round reads it. So a hook takes one round for its meta list, and one more round for
//! each level of data that its metas read from other extra accounts.
//!
//! Each round resolves the metas again from the start. Resolution depends only on chain state, so
//! every round asks for the same accounts in the same order, as `require_accounts` needs.
//!
//! A destination that the transfer creates has no data before the transaction. The resolver reads
//! the bytes that the ATA program writes there instead, which the caller passes as
//! [`AccountBytes::Projected`].

use alloc::vec::Vec;

use pinocchio::account::{AccountView, Ref};
use pinocchio::address::Address;
use sdp_intents_builder::{Build, BuildError, Meta};

use crate::extra_metas::{
    extra_account_metas, AddressConfig, ExtraAccountMetaV1, PdaProgram, Seed, EXECUTE_DISCRIMINATOR,
    EXTRA_ACCOUNT_METAS_SEED,
};
use crate::preconditions::TransferAccounts;
use crate::refusal::{Refusal, Stop};

/// The source, the mint, the destination, the authority, and the meta list come before the extra
/// accounts of `Execute`.
const EXECUTE_BASE_ACCOUNTS: usize = 5;

/// An account of the hook's `Execute`, in the order that a meta's index counts.
struct ExecuteAccount<'v> {
    address: Address,
    writable: bool,
    bytes: AccountBytes<'v>,
}

/// The data of an `Execute` account, as the hook reads it when the transfer runs.
#[derive(Clone, Copy)]
pub enum AccountBytes<'v> {
    /// The builder does not have the account. Extra accounts that no meta reads the data of are
    /// never passed.
    Unfetched,
    Chain(&'v AccountView),
    /// An account that an earlier instruction of the build creates, with the bytes that it holds then.
    Projected(&'v [u8]),
}

/// Data borrowed from the chain, or the projected bytes of a new account.
enum Data<'v> {
    Chain(Ref<'v, [u8]>),
    Projected(&'v [u8]),
}

impl Data<'_> {
    fn as_slice(&self) -> &[u8] {
        match self {
            Self::Chain(data) => data,
            Self::Projected(bytes) => bytes,
        }
    }
}

impl<'v> AccountBytes<'v> {
    fn data(self) -> Result<Option<Data<'v>>, Stop> {
        match self {
            Self::Unfetched => Ok(None),
            Self::Chain(view) => Ok(Some(Data::Chain(view.try_borrow()?))),
            Self::Projected(bytes) => Ok(Some(Data::Projected(bytes))),
        }
    }
}

enum Resolution {
    Address(Address),
    /// The meta reads the data of these accounts, which the builder does not have yet.
    NeedsData(Vec<usize>),
}

/// How far one builder round gets through the metas.
enum Progress {
    Resolved,
    AskedForAccounts,
}

struct Resolver<'p, 'v> {
    program: &'p Address,
    instruction_data: Vec<u8>,
    accounts: Vec<ExecuteAccount<'v>>,
}

/// The accounts that `transferChecked` adds after its own for the hook: the extra accounts, the
/// hook program, and the meta list. `destination` is the destination's data when the transfer
/// runs. `None` means that the builder asked for accounts.
pub fn hook_accounts<'a: 'v, 'v>(
    build: &mut Build<'a>,
    accounts: &TransferAccounts<'v>,
    destination: AccountBytes<'v>,
    program: &Address,
    amount: u64,
) -> Result<Option<Vec<Meta>>, Stop> {
    let seeds: [&[u8]; 2] = [EXTRA_ACCOUNT_METAS_SEED, accounts.mint.address().as_ref()];
    let meta_list_address = build.program_address(&seeds, program)?;

    let Some(given) = build.require_accounts(&[meta_list_address])? else {
        return Ok(None);
    };

    let meta_list = given.first().ok_or(BuildError::WrongAccounts)?;

    if !meta_list.owned_by(program) {
        return Err(Refusal::HookUnresolvable.into());
    }

    let meta_list_data = meta_list.try_borrow()?;
    let metas = extra_account_metas(&meta_list_data)?;
    let chain = |view: &'v AccountView| (*view.address(), AccountBytes::Chain(view));
    let base = [
        chain(accounts.source),
        chain(accounts.mint),
        (*accounts.destination.address(), destination),
        chain(accounts.from),
        chain(meta_list),
    ];
    let mut resolver = Resolver {
        program,
        instruction_data: [&EXECUTE_DISCRIMINATOR[..], &amount.to_le_bytes()].concat(),
        accounts: base.into_iter().map(|(address, bytes)| ExecuteAccount { address, writable: false, bytes }).collect(),
    };

    if let Progress::AskedForAccounts = resolver.resolve_all(build, metas)? {
        return Ok(None);
    }

    let extras = resolver.accounts.get(EXECUTE_BASE_ACCOUNTS..).unwrap_or_default();
    let hook_accounts = [Meta::readonly(program), Meta::readonly(&meta_list_address)];

    Ok(Some(
        extras
            .iter()
            .map(|account| Meta::new(&account.address, false, account.writable))
            .chain(hook_accounts)
            .collect(),
    ))
}

impl<'v> Resolver<'_, 'v> {
    fn resolve_all<'a: 'v>(&mut self, build: &mut Build<'a>, metas: &[ExtraAccountMetaV1]) -> Result<Progress, Stop> {
        let mut unresolved = metas.iter().peekable();

        while let Some(meta) = unresolved.peek() {
            match self.resolve(meta, build)? {
                Resolution::Address(address) => {
                    self.push(meta, address)?;
                    unresolved.next();
                }
                Resolution::NeedsData(indexes) => {
                    let addresses: Vec<Address> = indexes
                        .iter()
                        .filter_map(|index| self.accounts.get(*index))
                        .map(|account| account.address)
                        .collect();

                    let Some(views) = build.require_accounts(&addresses)? else {
                        return Ok(Progress::AskedForAccounts);
                    };

                    indexes.iter().zip(views).for_each(|(index, view)| self.attach(*index, view));
                }
            }
        }

        Ok(Progress::Resolved)
    }

    fn resolve(&self, meta: &ExtraAccountMetaV1, build: &mut Build<'_>) -> Result<Resolution, Stop> {
        match meta.address_config()? {
            AddressConfig::Fixed(address) => Ok(Resolution::Address(address)),
            AddressConfig::Pda { program, seeds } => self.pda(program, &seeds, build),
            AddressConfig::InAccountData { account_index, data_index } => {
                self.address_in_account_data(account_index, data_index)
            }
            AddressConfig::InInstructionData { index } => {
                let bytes = self.instruction_data.get(usize::from(index)..).and_then(|rest| rest.first_chunk::<32>());

                Ok(Resolution::Address(Address::new_from_array(*bytes.ok_or(Refusal::HookUnresolvable)?)))
            }
        }
    }

    /// Derives the address only once the seeds' data is present, so each meta derives once, in
    /// order, and takes the next bump.
    fn pda(&self, program: PdaProgram, seeds: &[Seed<'_>], build: &mut Build<'_>) -> Result<Resolution, Stop> {
        let program = match program {
            PdaProgram::Hook => self.program,
            PdaProgram::AtAccount(index) => &self.account(index)?.address,
        };

        let missing = self.missing_data(seeds)?;

        if !missing.is_empty() {
            return Ok(Resolution::NeedsData(missing));
        }

        let data: Vec<Option<Data<'_>>> = seeds.iter().map(|seed| self.seed_data(seed)).collect::<Result<_, _>>()?;
        let bytes: Vec<&[u8]> = seeds
            .iter()
            .zip(&data)
            .map(|(seed, data)| self.seed_bytes(seed, data.as_ref().map(Data::as_slice)))
            .collect::<Result<_, _>>()?;

        let address = build.program_address(&bytes, program)?;

        Ok(Resolution::Address(address))
    }

    /// The accounts whose data the seeds read and the builder does not have, each once.
    fn missing_data(&self, seeds: &[Seed<'_>]) -> Result<Vec<usize>, Refusal> {
        seeds.iter().try_fold(Vec::new(), |mut missing, seed| {
            if let Seed::AccountData { account_index, .. } = seed {
                let index = usize::from(*account_index);

                let unfetched = matches!(self.account(*account_index)?.bytes, AccountBytes::Unfetched);

                if unfetched && !missing.contains(&index) {
                    missing.push(index);
                }
            }

            Ok(missing)
        })
    }

    fn seed_data(&self, seed: &Seed<'_>) -> Result<Option<Data<'v>>, Stop> {
        let Seed::AccountData { account_index, .. } = seed else {
            return Ok(None);
        };

        let data = self.account(*account_index)?.bytes.data()?;

        Ok(Some(data.ok_or(Refusal::HookUnresolvable)?))
    }

    fn seed_bytes<'s>(&'s self, seed: &Seed<'s>, data: Option<&'s [u8]>) -> Result<&'s [u8], Refusal> {
        let bytes = match *seed {
            Seed::Literal(bytes) => Some(bytes),
            Seed::InstructionData { index, length } => self.instruction_data.get(range(index, length)),
            Seed::AccountKey { index } => Some(self.account(index)?.address.as_ref()),
            Seed::AccountData { data_index, length, .. } => data.and_then(|data| data.get(range(data_index, length))),
        };

        bytes.ok_or(Refusal::HookUnresolvable)
    }

    fn address_in_account_data(&self, account_index: u8, data_index: u8) -> Result<Resolution, Stop> {
        let Some(data) = self.account(account_index)?.bytes.data()? else {
            return Ok(Resolution::NeedsData([usize::from(account_index)].into()));
        };

        let bytes = data.as_slice().get(usize::from(data_index)..).and_then(|rest| rest.first_chunk::<32>());

        Ok(Resolution::Address(Address::new_from_array(*bytes.ok_or(Refusal::HookUnresolvable)?)))
    }

    fn account(&self, index: u8) -> Result<&ExecuteAccount<'v>, Refusal> {
        self.accounts.get(usize::from(index)).ok_or(Refusal::HookUnresolvable)
    }

    /// Token-2022 passes one extra account readonly when an earlier account of `Execute` with the
    /// same address is readonly. A meta that asks for a signer is refused, so the build never relies
    /// on Token-2022 to drop a signature that the transaction holds.
    fn push(&mut self, meta: &ExtraAccountMetaV1, address: Address) -> Result<(), Refusal> {
        if meta.is_signer != 0 {
            return Err(Refusal::HookNeedsSigner);
        }

        let mut same_address = self.accounts.iter().filter(|account| account.address == address).peekable();
        let demoted = same_address.peek().is_some() && !same_address.any(|account| account.writable);
        let writable = meta.is_writable != 0 && !demoted;
        self.accounts.push(ExecuteAccount { address, writable, bytes: AccountBytes::Unfetched });

        Ok(())
    }

    fn attach(&mut self, index: usize, view: &'v AccountView) {
        if let Some(account) = self.accounts.get_mut(index) {
            account.bytes = AccountBytes::Chain(view);
        }
    }
}

fn range(start: u8, length: u8) -> core::ops::Range<usize> {
    let start = usize::from(start);

    start..start.saturating_add(usize::from(length))
}
