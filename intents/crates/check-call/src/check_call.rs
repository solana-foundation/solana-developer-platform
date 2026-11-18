//! A plan's one intent as the registry's `check_intent` or `check_intent_message` call, for a
//! program that runs the intent's instructions by CPI (`DESIGN.md`, 4.7). The plan's
//! `verify_intent` already holds every argument, so the call is that instruction's data and
//! accounts, with the segment's instructions passed as data
//! (`sdp_intents_spec::builder::IndexedInstructions`).

use sdp_intents_planner::{AccountMeta, Instruction, Plan};
use sdp_intents_spec::{AccountRole, Address};

use crate::bunker::{discriminator, meta, vec_bytes};

/// `verify_intent`'s instructions sysvar, fee payer, rent payer, two indexes, and two versions.
const VERIFY_FIXED_ACCOUNTS: usize = 7;
const LAYOUT_LEN: usize = 8 + 4 + 8;

/// The registry instruction that checks the intent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckInstruction {
    CheckIntent,
    /// `check_intent`, then the intent's part of the message as the return data.
    CheckIntentMessage,
    /// `check_intent`, then the SHA-256 of the intent's part of the message as the return data.
    CheckIntentDigest,
}

impl CheckInstruction {
    fn name(self) -> &'static str {
        match self {
            Self::CheckIntent => "global:check_intent",
            Self::CheckIntentMessage => "global:check_intent_message",
            Self::CheckIntentDigest => "global:check_intent_digest",
        }
    }
}

/// The call's data and accounts. The fee payer is the only signer, and `extra` ends the accounts,
/// such as the mints and the organization that `check_intent_message` renders.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckCall {
    pub data: Vec<u8>,
    pub accounts: Vec<AccountMeta>,
    pub expires_at: u64,
}

impl CheckCall {
    pub fn from_plan(plan: &Plan, instruction: CheckInstruction, extra: &[Address]) -> Result<Self, String> {
        let [intent] = plan.intents.as_slice() else { return Err("the plan holds one intent".to_owned()) };
        let position = intent.verify.ok_or("the intent keeps no verify_intent")?;
        let instructions = &plan.transaction.instructions;
        let verify = instructions.get(position).ok_or("no verify_intent")?;
        let arguments = VerifyArguments::read(&verify.data)?;

        let fixed = verify.accounts.get(1..VERIFY_FIXED_ACCOUNTS).ok_or("verify_intent has too few accounts")?;
        let tail = verify.accounts.get(VERIFY_FIXED_ACCOUNTS..).ok_or("verify_intent has too few accounts")?;
        let witness_start = tail.len().checked_sub(arguments.witness_accounts()?).ok_or("the witnesses are wrong")?;
        let (tail, witness_accounts) = tail.split_at(witness_start);
        let chain_len = tail.len().checked_sub(usize::from(arguments.guarded)).ok_or("the guarded count is wrong")?;
        let built = arguments.built_span(position)?;
        let segment = instructions.get(built).ok_or("the segment is past the transaction")?;

        let mut indexed = Indexed {
            addresses: tail.iter().map(|meta| meta.address).collect(),
            bytes: vec![u8::try_from(segment.len()).map_err(text)?],
        };
        segment.iter().try_for_each(|instruction| indexed.push(instruction))?;

        let data = [
            &discriminator(instruction.name())[..],
            &vec_bytes(arguments.intent)?,
            &vec_bytes(arguments.outputs)?,
            &vec_bytes(arguments.bumps)?,
            &vec_bytes(arguments.builder_bumps)?,
            &arguments.layout_without_lighthouse(),
            &[u8::try_from(chain_len).map_err(text)?],
            &vec_bytes(&indexed.bytes)?,
            &vec_bytes(arguments.nested)?,
        ]
        .concat();

        let fee_payer = plan.transaction.fee_payer;
        let named = fixed.iter().map(|meta| meta.address).chain(indexed.addresses.iter().copied());
        let named: Vec<Address> = named.collect();
        let extra = extra.iter().filter(|address| !named.contains(address)).copied().collect::<Vec<_>>();
        let accounts = named
            .into_iter()
            .map(|address| {
                let writable = roles(segment, &address).0 || address == fee_payer;
                let role = match (writable, address == fee_payer) {
                    (_, true) => AccountRole::WritableSigner,
                    (true, false) => AccountRole::Writable,
                    (false, false) => AccountRole::Readonly,
                };

                meta(address, role)
            })
            .chain(extra.into_iter().map(|address| meta(address, AccountRole::Readonly)))
            .chain(witness_accounts.iter().map(|witness| meta(witness.address, AccountRole::Readonly)))
            .collect::<Vec<_>>();

        if accounts.first().map(|meta| meta.address) != Some(fee_payer) {
            return Err("the plan's fee payer is not the check's".to_owned());
        }

        Ok(Self { data, accounts, expires_at: arguments.expires_at()? })
    }
}

/// `verify_intent`'s arguments in order (`crates/planner/src/registry.rs`).
struct VerifyArguments<'a> {
    intent: &'a [u8],
    outputs: &'a [u8],
    bumps: &'a [u8],
    builder_bumps: &'a [u8],
    layout: &'a [u8],
    guarded: u8,
    counts: [u8; 3],
    /// The witnesses of the intent outputs (`programs/registry/src/verify/nested.rs`).
    nested: &'a [u8],
}

impl<'a> VerifyArguments<'a> {
    fn read(data: &'a [u8]) -> Result<Self, String> {
        let mut rest = data.get(8..).ok_or("verify_intent's data is short")?;
        let mut vec = || -> Result<&'a [u8], String> {
            let (len, tail) = rest.split_first_chunk::<4>().ok_or("verify_intent's data is short")?;
            let len = usize::try_from(u32::from_le_bytes(*len)).map_err(text)?;
            let (bytes, tail) = tail.split_at_checked(len).ok_or("verify_intent's data is short")?;
            rest = tail;

            Ok(bytes)
        };
        let intent = vec()?;
        vec()?;
        let outputs = vec()?;
        let bumps = vec()?;
        let builder_bumps = vec()?;
        let (layout, tail) = rest.split_at_checked(LAYOUT_LEN).ok_or("verify_intent's data is short")?;
        rest = tail;
        let [guarded, snapshots, built, checks] =
            *layout.get(8..12).and_then(|bytes| bytes.first_chunk::<4>()).ok_or("no layout")?;
        let mut vec = || -> Result<&'a [u8], String> {
            let (len, tail) = rest.split_first_chunk::<4>().ok_or("verify_intent's data is short")?;
            let len = usize::try_from(u32::from_le_bytes(*len)).map_err(text)?;
            let (bytes, tail) = tail.split_at_checked(len).ok_or("verify_intent's data is short")?;
            rest = tail;

            Ok(bytes)
        };
        vec()?;
        let nested = vec()?;

        Ok(Self { intent, outputs, bumps, builder_bumps, layout, guarded, counts: [snapshots, built, checks], nested })
    }

    /// The accounts of the nested intents, which end `verify_intent`'s accounts: each witness's
    /// header starts with its account count, and six `Vec<u8>` follow the header. Two indexes for
    /// each stated intent, a stated flow's steps included, come last.
    fn witness_accounts(&self) -> Result<usize, String> {
        let Some((&count, mut rest)) = self.nested.split_first() else { return Ok(0) };

        let witnesses = (0..count).try_fold(0usize, |total, _| {
            let ([accounts, _, _], tail) =
                rest.split_first_chunk::<3>().map(|(header, tail)| (*header, tail)).ok_or("the witnesses are short")?;
            rest = (0..6).try_fold(tail, |tail, _| {
                let (len, tail) = tail.split_first_chunk::<4>().ok_or("the witnesses are short")?;
                let len = usize::try_from(u32::from_le_bytes(*len)).map_err(text)?;

                tail.get(len..).ok_or_else(|| "the witnesses are short".to_owned())
            })?;

            total.checked_add(usize::from(accounts)).ok_or_else(|| "overflow".to_owned())
        })?;
        let stated = match rest {
            [0] => 0,
            [stated_intents, build @ ..] if build.len() >= 4 => usize::from(*stated_intents).saturating_mul(2),
            _ => return Err("the nested intents do not parse".to_owned()),
        };

        witnesses.checked_add(stated).ok_or_else(|| "overflow".to_owned())
    }

    fn expires_at(&self) -> Result<u64, String> {
        let bytes = self.layout.get(12..).and_then(<[u8]>::first_chunk::<8>).ok_or("no expiry")?;

        Ok(u64::from_le_bytes(*bytes))
    }

    /// The built instructions, after the snapshots that follow `verify_intent` at `position`.
    /// Lighthouse refuses to run under CPI, so the call leaves the snapshots and the assertions out,
    /// and `check_intent_after` checks the postconditions in their place.
    fn built_span(&self, position: usize) -> Result<core::ops::Range<usize>, String> {
        let [snapshots, built, _] = self.counts.map(usize::from);
        let first = position.checked_add(1).and_then(|first| first.checked_add(snapshots)).ok_or("overflow")?;

        Ok(first..first.checked_add(built).ok_or("overflow")?)
    }

    /// The layout with no snapshots and no checks.
    fn layout_without_lighthouse(&self) -> Vec<u8> {
        let mut layout = self.layout.to_vec();
        [9, 11].iter().for_each(|position| {
            if let Some(count) = layout.get_mut(*position) {
                *count = 0;
            }
        });

        layout
    }
}

/// The instructions as `IndexedInstructions`, with each account's index in `addresses`, which
/// grows by each address that the chain and the guarded accounts do not hold.
struct Indexed {
    addresses: Vec<Address>,
    bytes: Vec<u8>,
}

impl Indexed {
    fn index(&mut self, address: Address) -> Result<u8, String> {
        let position = match self.addresses.iter().position(|known| *known == address) {
            Some(position) => position,
            None => {
                self.addresses.push(address);
                self.addresses.len().saturating_sub(1)
            }
        };

        u8::try_from(position).map_err(|_| "the call names more than 256 accounts".to_owned())
    }

    fn push(&mut self, instruction: &Instruction) -> Result<(), String> {
        let program = self.index(instruction.program)?;
        let num_accounts = u8::try_from(instruction.accounts.len()).map_err(text)?;
        let data_len = u16::try_from(instruction.data.len()).map_err(text)?;
        self.bytes.extend_from_slice(&[program, num_accounts]);
        self.bytes.extend_from_slice(&data_len.to_le_bytes());

        for meta in &instruction.accounts {
            let index = self.index(meta.address)?;
            self.bytes.extend_from_slice(&[index, u8::from(meta.role)]);
        }

        self.bytes.extend_from_slice(&instruction.data);

        Ok(())
    }
}

/// Whether any instruction of the segment names `address` writable, and a signer.
fn roles(segment: &[Instruction], address: &Address) -> (bool, bool) {
    let named = segment.iter().flat_map(|instruction| &instruction.accounts).filter(|meta| meta.address == *address);

    named.fold((false, false), |(writable, signer), meta| {
        (
            writable || meta.role.writable(),
            signer || matches!(meta.role, AccountRole::ReadonlySigner | AccountRole::WritableSigner),
        )
    })
}

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
