//! A proposal stores a check before the intent's instructions (`DESIGN.md`, 4.7.1), and Squads runs
//! it whenever it executes the transaction, through intents or not. Each test changes one part of a
//! stored transaction that the propose builder wrote and stores it again, as anyone who can propose
//! could.

use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_engine::{squads_message, ExpandedCheck, LookupTable, MessageInstruction, MessageKey, StoredSegment};
use sdp_intents_spec::{AccountRole, Address as SpecAddress};
use sdp_intents_squads::{VaultTransaction, ALL_PERMISSIONS};

use super::lookup::TABLE_HEADER;
use super::*;
use crate::svm::send_plan;

/// A member proposes the transfer of 1 SOL at the next index, and the stored message that the
/// proposal holds.
fn proposed(setup: &mut Setup, member: &Keypair) -> Result<Compact, Failure> {
    let plan = propose_plan(setup, &member.pubkey())?;
    send_plan(&mut setup.svm, &plan, &[member])?;

    Compact::of_plan(&plan)
}

/// The proposer stores `message` at `index` with one ephemeral signer, and approves it.
fn store_and_approve(setup: &mut Setup, index: u64, message: &Compact) -> Result<(), Failure> {
    let multisig = spec_address(&setup.multisig);
    let proposer = spec_address(&setup.proposer.pubkey());
    let stored = VaultTransaction { multisig: &multisig, index, proposer: &proposer, instructions: &[] };
    let encoded = message.encode(&[spec_address(&setup.vault), message.binding(index, setup)?])?;
    let mut instructions = stored.create_encoded(&encoded, 1).map_err(failure)?;
    instructions.push(squads::approve(&multisig, index, &proposer).map_err(failure)?);
    let signer = setup.proposer.insecure_clone();

    send(&mut setup.svm, &signer, &instructions, &[&signer])
}

/// Executes the transaction at `index` directly through Squads, with no intent.
fn execute_directly(setup: &mut Setup, index: u64, message: &Compact, member: &Keypair) -> Result<(), Failure> {
    let keys = message.keys_for(&[spec_address(&setup.vault), message.binding(index, setup)?])?;
    let execute = squads::execute(&spec_address(&setup.multisig), index, &spec_address(&member.pubkey()), &keys)
        .map_err(failure)?;

    send(&mut setup.svm, member, &[execute], &[member])
}

/// The intent that the stored transaction at `index` holds for a vote's witness, with the keys of
/// each lookup table that its message loads from.
pub(super) fn stored_intent(setup: &Setup, index: u64) -> Result<Vec<u8>, Failure> {
    let transaction = squads::transaction_address(&spec_address(&setup.multisig), index).map_err(failure)?;
    let account = setup.svm.get_account(&solana(&transaction)).ok_or_else(|| failure("no transaction".to_owned()))?;
    let reason = |reason: squads::NoStoredIntent| failure(format!("{reason:?}"));
    let addresses = squads::stored_tables(&account.data).map_err(reason)?;
    let held: Vec<(SpecAddress, Vec<SpecAddress>)> = addresses
        .iter()
        .map(|table| {
            let account = setup.svm.get_account(&solana(table)).ok_or_else(|| failure("no table".to_owned()))?;
            let keys = account.data.get(TABLE_HEADER..).unwrap_or_default().as_chunks::<32>().0;

            Ok((*table, keys.iter().copied().map(SpecAddress).collect()))
        })
        .collect::<Result<_, Failure>>()?;
    let tables: Vec<LookupTable<'_>> =
        held.iter().map(|(address, addresses)| LookupTable { address: *address, addresses }).collect();

    squads::stored_intent(&account.data, &tables).map_err(reason)
}

/// The registry and the Squads builder both number their errors from 6000, so a test names the
/// program whose error it expects. The failure's text holds the program logs.
fn failed_in(failed: &Failure, program: &Address) -> bool {
    failed.to_string().contains(&format!("Program {program} failed"))
}

#[test]
fn a_vote_says_that_the_registry_checks_a_proposed_transaction_when_it_runs() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    proposed(&mut setup, &member).unwrap();

    let witness = witness_documents(&setup, Transfer::Static, SOL).unwrap();
    assert_eq!(stored_intent(&setup, NEXT_INDEX).unwrap(), witness.intent);

    let vote = vote_plan(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey()).unwrap();
    let expected = format!("transfer 1 SOL from {VAULT_LABEL} to {}; {CHECKED}", setup.to);
    assert!(vote.message.contains(&expected), "{}", vote.message);
}

/// Squads runs the check when a member executes from any client.
#[test]
fn squads_runs_the_check_when_a_member_executes_directly() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let message = proposed(&mut setup, &member).unwrap();
    let vote = vote_plan(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &vote, &[&member]).unwrap();

    execute_directly(&mut setup, NEXT_INDEX, &message, &member).unwrap();
    assert_eq!(lamports(&setup.svm, &setup.to), SOL);
}

/// The stored transfer sends 2 SOL, and its check states the intent of 1 SOL.
#[test]
fn the_check_refuses_an_instruction_that_its_intent_does_not_build() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let mut message = proposed(&mut setup, &member).unwrap();
    let transfer = |lamports: u64| [&2u32.to_le_bytes()[..], &lamports.to_le_bytes()].concat();
    let changed = message.instructions.iter_mut().filter(|instruction| instruction.data == transfer(SOL));
    changed.for_each(|instruction| instruction.data = transfer(2 * SOL));

    let message = message.at_index(NEXT_INDEX + 1, &setup).unwrap();
    store_and_approve(&mut setup, NEXT_INDEX + 1, &message).unwrap();
    let failed = execute_directly(&mut setup, NEXT_INDEX + 1, &message, &member).unwrap_err();

    assert!(failed.is(registry::RegistryError::WrongInstruction) && failed_in(&failed, &registry::ID), "{failed}");
    assert_eq!(lamports(&setup.svm, &setup.to), 0);
}

/// A second transaction of the vault stores the first one's check, which reads the first
/// transaction's account, and a transfer of 2 SOL. Only the second transaction's ephemeral signer
/// signs while it runs, so the check finds that it reads another transaction.
#[test]
fn a_check_cannot_read_another_transaction_of_the_vault() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let honest = proposed(&mut setup, &member).unwrap();
    let mut message = honest.clone();
    let transfer = |lamports: u64| [&2u32.to_le_bytes()[..], &lamports.to_le_bytes()].concat();
    message.instructions.iter_mut().filter(|instruction| instruction.data == transfer(SOL)).for_each(|instruction| {
        instruction.data = transfer(2 * SOL);
    });
    let substituted = message.with_binding(NEXT_INDEX + 1, &setup).unwrap();

    store_and_approve(&mut setup, NEXT_INDEX + 1, &substituted).unwrap();
    let failed = execute_directly(&mut setup, NEXT_INDEX + 1, &substituted, &member).unwrap_err();

    assert!(failed.is(squads_builder::VerifyError::NotBound) && failed_in(&failed, &squads_builder::ID), "{failed}");
    assert_eq!(lamports(&setup.svm, &setup.to), 0);
}

/// The check names another position, so it covers no segment: a vote to execute refuses the
/// transaction, and Squads cannot execute it.
#[test]
fn a_vote_and_the_execution_refuse_a_check_at_another_position() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let message = proposed(&mut setup, &member).unwrap();
    let moved = message.with_check(|check| check.at = 1).unwrap().at_index(NEXT_INDEX + 1, &setup).unwrap();
    store_and_approve(&mut setup, NEXT_INDEX + 1, &moved).unwrap();

    let refused = vote_plan(&setup, Vote::Execute, NEXT_INDEX + 1, &member.pubkey()).unwrap_err();
    assert!(refused.to_string().contains("uncovered"), "{refused}");

    let failed = execute_directly(&mut setup, NEXT_INDEX + 1, &moved, &member).unwrap_err();
    assert!(failed.is(squads_builder::VerifyError::Uncovered) && failed_in(&failed, &squads_builder::ID), "{failed}");
}

/// The check states the recipient as readonly, which the transfer's builder does not, so the
/// registry refuses the instruction.
#[test]
fn the_check_refuses_roles_that_differ_from_the_builders() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let message = proposed(&mut setup, &member).unwrap();
    let readonly = message.with_check(|check| check.roles[1] = u8::from(AccountRole::Readonly)).unwrap();
    let readonly = readonly.at_index(NEXT_INDEX + 1, &setup).unwrap();
    store_and_approve(&mut setup, NEXT_INDEX + 1, &readonly).unwrap();

    let failed = execute_directly(&mut setup, NEXT_INDEX + 1, &readonly, &member).unwrap_err();
    assert!(failed.is(registry::RegistryError::WrongInstruction) && failed_in(&failed, &registry::ID), "{failed}");
    assert_eq!(lamports(&setup.svm, &setup.to), 0);
}

/// The proposer's expiry: the proposal and a vote name it, and once it passes a vote refuses the
/// transaction and the registry refuses its check.
#[test]
fn the_check_refuses_to_run_after_the_proposers_expiry() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let now = u64::try_from(setup.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp).unwrap();
    let expires_at = now + 3_600;
    let refuses = format!("{CHECKED}, and refuses it after {}", sdp_intents_render::utc_time(expires_at));

    let options = ProposalOptions { expires_at: Some(expires_at), ..ProposalOptions::default() };
    let plan = propose_transfer(&setup, &member.pubkey(), Transfer::Static, &options).unwrap();
    assert!(plan.message.contains(&format!("to {}; {refuses}", setup.to)), "{}", plan.message);
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();
    let message = Compact::of_plan(&plan).unwrap();

    let vote = vote_plan(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey()).unwrap();
    assert!(vote.message.contains(&refuses), "{}", vote.message);
    send_plan(&mut setup.svm, &vote, &[&member]).unwrap();

    let mut clock = setup.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp = i64::try_from(expires_at + 1).unwrap();
    setup.svm.set_sysvar(&clock);

    let refused = vote_plan(&setup, Vote::Execute, NEXT_INDEX, &member.pubkey()).unwrap_err();
    assert!(refused.to_string().contains("expired"), "{refused}");

    let failed = execute_directly(&mut setup, NEXT_INDEX, &message, &member).unwrap_err();
    assert!(failed.is(registry::RegistryError::IntentExpired) && failed_in(&failed, &registry::ID), "{failed}");
    assert_eq!(lamports(&setup.svm, &setup.to), 0);
}

#[test]
fn the_builder_refuses_an_expiry_that_has_passed() {
    let (setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let now = u64::try_from(setup.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp).unwrap();

    let options = ProposalOptions { expires_at: Some(now), ..ProposalOptions::default() };
    let refused = propose_transfer(&setup, &member.pubkey(), Transfer::Static, &options).unwrap_err();
    assert!(refused.to_string().contains("expired"), "{refused}");
}

/// The paid transfer's implementation states no stable build, so a check could fail when the
/// transaction runs, and the builder refuses to store it.
#[test]
fn the_builder_refuses_a_build_that_is_not_stable() {
    let (setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();

    let refused = propose_plan_of(&setup, &member.pubkey(), Transfer::UnstableBuilder).unwrap_err();
    assert!(refused.to_string().contains("unstableBuild"), "{refused}");
}

/// A vault transaction's message in Squads' compact form, as `vault_transaction_create` takes it.
#[derive(Clone)]
pub(super) struct Compact {
    keys: Vec<MessageKey>,
    instructions: Vec<CompactInstruction>,
}

#[derive(Clone)]
struct CompactInstruction {
    program: u8,
    accounts: Vec<u8>,
    data: Vec<u8>,
}

/// A stored check's fields, owned so a test can change them.
struct OwnedCheck {
    at: u8,
    roles: Vec<u8>,
}

impl Compact {
    /// The message that the proposal's `vault_transaction_create` holds: the vault index, the
    /// ephemeral signers, the message's length, then the message.
    pub(super) fn of_plan(plan: &Plan) -> Result<Self, Failure> {
        Self::parse(Self::stored_bytes(plan)?).ok_or_else(|| failure("the stored message does not parse".to_owned()))
    }

    /// The bytes of the message, which can load keys from tables.
    pub(super) fn stored_bytes(plan: &Plan) -> Result<&[u8], Failure> {
        let create = sdp_intents_registry_client::instruction_discriminator("vault_transaction_create");
        let data = plan
            .transaction
            .instructions
            .iter()
            .find(|instruction| instruction.data.starts_with(&create))
            .map(|instruction| &instruction.data)
            .ok_or_else(|| failure("the proposal creates no vault transaction".to_owned()))?;
        // The create ends with an absent memo.
        let message = data.get(8 + 2 + 4..).and_then(|rest| rest.split_last()).map(|(_, message)| message);
        message.ok_or_else(|| failure("short create".to_owned()))
    }

    /// The static keys of the message, which loads no keys from tables.
    pub(super) fn keys(&self) -> &[MessageKey] {
        &self.keys
    }

    fn parse(bytes: &[u8]) -> Option<Self> {
        let [signers, writable_signers, writable_non_signers, count, rest @ ..] = bytes else { return None };
        let (keys, mut rest) = rest.split_at_checked(usize::from(*count) * 32)?;
        let keys = keys
            .as_chunks::<32>()
            .0
            .iter()
            .enumerate()
            .map(|(index, address)| {
                let signer = index < usize::from(*signers);
                let writable = match index.checked_sub(usize::from(*signers)) {
                    None => index < usize::from(*writable_signers),
                    Some(non_signer) => non_signer < usize::from(*writable_non_signers),
                };

                MessageKey { address: SpecAddress(*address), role: AccountRole::new(writable, signer) }
            })
            .collect();
        let (&count, tail) = rest.split_first()?;
        rest = tail;
        let instructions = (0..count)
            .map(|_| {
                let (&program, tail) = rest.split_first()?;
                let (&accounts_len, tail) = tail.split_first()?;
                let (accounts, tail) = tail.split_at_checked(usize::from(accounts_len))?;
                let (len, tail) = tail.split_first_chunk::<2>()?;
                let (data, tail) = tail.split_at_checked(usize::from(u16::from_le_bytes(*len)))?;
                rest = tail;

                Some(CompactInstruction { program, accounts: accounts.to_vec(), data: data.to_vec() })
            })
            .collect::<Option<Vec<_>>>()?;

        (rest == [0]).then_some(Self { keys, instructions })
    }

    /// The message with the keys in the order that `squads_message` gives them.
    fn encode(&self, signers: &[SpecAddress]) -> Result<Vec<u8>, Failure> {
        let resolved = self.resolved()?;

        squads_message(&resolved, signers).map(|message| message.bytes).map_err(|error| failure(format!("{error:?}")))
    }

    fn keys_for(&self, signers: &[SpecAddress]) -> Result<Vec<MessageKey>, Failure> {
        let resolved = self.resolved()?;

        squads_message(&resolved, signers).map(|message| message.keys).map_err(|error| failure(format!("{error:?}")))
    }

    fn resolved(&self) -> Result<Vec<Resolved>, Failure> {
        let key = |index: &u8| self.keys.get(usize::from(*index)).copied().ok_or_else(|| failure("no key".to_owned()));

        self.instructions
            .iter()
            .map(|instruction| {
                let accounts = instruction.accounts.iter().map(|index| key(index).map(|key| (key.address, key.role)));

                Ok(Resolved {
                    program: key(&instruction.program)?.address,
                    accounts: accounts.collect::<Result<_, _>>()?,
                    data: instruction.data.clone(),
                })
            })
            .collect()
    }

    /// The binding signer of the transaction at `index`.
    fn binding(&self, index: u64, setup: &Setup) -> Result<SpecAddress, Failure> {
        let transaction = squads::transaction_address(&spec_address(&setup.multisig), index).map_err(failure)?;

        squads::ephemeral_signer_address(&transaction, 0).map_err(failure)
    }

    /// The message with each check reading the transaction at `index`, and its binding signer.
    fn at_index(&self, index: u64, setup: &Setup) -> Result<Self, Failure> {
        let multisig = spec_address(&setup.multisig);
        let [from, to] = [NEXT_INDEX, index].map(|index| squads::transaction_address(&multisig, index));
        let [from, to] = [from.map_err(failure)?, to.map_err(failure)?];
        self.renamed(&from, &to)?.with_binding(index, setup)
    }

    /// The message with the binding signer of the proposal's transaction replaced by the one of the
    /// transaction at `index`, so Squads signs for it there.
    fn with_binding(&self, index: u64, setup: &Setup) -> Result<Self, Failure> {
        self.renamed(&self.binding(NEXT_INDEX, setup)?, &self.binding(index, setup)?)
    }

    fn renamed(&self, from: &SpecAddress, to: &SpecAddress) -> Result<Self, Failure> {
        let rename = |address: SpecAddress| if address == *from { *to } else { address };
        let keys = self.keys.iter().map(|key| MessageKey { address: rename(key.address), ..*key }).collect();

        self.rewritten(keys, |_| {})
    }

    /// The message with `change` applied to each check.
    fn with_check(&self, change: impl Fn(&mut OwnedCheck)) -> Result<Self, Failure> {
        self.rewritten(self.keys.clone(), change)
    }

    /// The message with `keys`, and each check changed by `change` and written again against its
    /// accounts, which it references.
    fn rewritten(&self, keys: Vec<MessageKey>, change: impl Fn(&mut OwnedCheck)) -> Result<Self, Failure> {
        let addresses = |keys: &[MessageKey], instruction: &CompactInstruction| -> Result<Vec<SpecAddress>, Failure> {
            let address = |index: &u8| keys.get(usize::from(*index)).map(|key| key.address);

            instruction.accounts.iter().map(address).collect::<Option<_>>().ok_or_else(|| failure("no key".to_owned()))
        };
        let bad = |error: sdp_intents_engine::BadStoredCheck| failure(format!("{error:?}"));
        let instructions = self
            .instructions
            .iter()
            .map(|instruction| {
                if StoredSegment::of(&instruction.data).is_none() {
                    return Ok(instruction.clone());
                }

                let expanded =
                    ExpandedCheck::read(&instruction.data, &addresses(&self.keys, instruction)?).map_err(bad)?;
                let mut check = expanded.check().map_err(bad)?;
                let mut owned = OwnedCheck { at: check.at, roles: check.roles.to_vec() };
                change(&mut owned);
                check.at = owned.at;
                check.roles = &owned.roles;
                let data = check.write(&addresses(&keys, instruction)?).map_err(bad)?;

                Ok(CompactInstruction { data, ..instruction.clone() })
            })
            .collect::<Result<_, Failure>>()?;

        Ok(Self { keys, instructions })
    }
}

struct Resolved {
    program: SpecAddress,
    accounts: Vec<(SpecAddress, AccountRole)>,
    data: Vec<u8>,
}

impl MessageInstruction for Resolved {
    fn program(&self) -> SpecAddress {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(SpecAddress, AccountRole)> {
        self.accounts.get(index).copied()
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}
