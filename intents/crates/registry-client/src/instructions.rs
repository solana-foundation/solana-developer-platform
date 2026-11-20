//! The registry's instructions in Anchor v2's layout: the first 8 bytes of the SHA-256 of
//! `global:<instruction>`, then each argument in borsh, with each account at the place and in the role
//! that the registry's account struct gives it.

use sha2::{Digest as _, Sha256};

use sdp_intents_spec::wire::SemverV1;
use sdp_intents_spec::{AccountRole, Address};

use crate::{
    config_address, organization_address, program_data_address, Meta, RegistryError, RegistryInstruction,
    REGISTRY_PROGRAM,
};

pub(crate) const SYSTEM_PROGRAM: Address = Address([0; 32]);
/// A registry buffer holds a document of at most 10,000 bytes.
const MAX_DOCUMENT_LEN: usize = 10_000;

/// Creates the config with `admin`, with organizations gated. The program's upgrade authority
/// signs.
pub fn initialize_config(
    payer: &Address,
    upgrade_authority: &Address,
    admin: &Address,
) -> Result<RegistryInstruction, RegistryError> {
    let accounts = vec![
        writable_signer(payer),
        signer(upgrade_authority),
        readonly(&program_data_address()?),
        writable(&config_address()?),
        readonly(&SYSTEM_PROGRAM),
    ];

    Ok(instruction("initialize_config", &[&admin.0], accounts))
}

/// Moves the registry admin to `new_admin`. The current admin signs.
pub fn set_registry_admin(admin: &Address, new_admin: &Address) -> Result<RegistryInstruction, RegistryError> {
    Ok(instruction("set_registry_admin", &[&new_admin.0], vec![writable(&config_address()?), signer(admin)]))
}

/// Gates organization creation to the admin, or opens it to anyone. The admin signs.
pub fn set_organizations_gated(admin: &Address, gated: bool) -> Result<RegistryInstruction, RegistryError> {
    Ok(instruction("set_organizations_gated", &[&[u8::from(gated)]], vec![writable(&config_address()?), signer(admin)]))
}

/// Creates the organization `name` with `authority`. While the registry gates organizations, the
/// creator must be its admin.
pub fn create_organization(
    payer: &Address,
    creator: &Address,
    name: &str,
    authority: &Address,
) -> Result<RegistryInstruction, RegistryError> {
    let accounts = vec![
        writable_signer(payer),
        signer(creator),
        readonly(&config_address()?),
        writable(&organization_address(name)?),
        readonly(&SYSTEM_PROGRAM),
    ];

    Ok(instruction(
        "create_organization",
        &[&crate::name_hash(name), &borsh_bytes(name.as_bytes()).ok_or(RegistryError::DocumentTooLarge)?, &authority.0],
        accounts,
    ))
}

/// Moves the organization's authority to `new_authority`. Its current authority signs.
pub fn set_organization_authority(
    organization: &Address,
    authority: &Address,
    new_authority: &Address,
) -> RegistryInstruction {
    instruction("set_organization_authority", &[&new_authority.0], vec![writable(organization), signer(authority)])
}

/// The authorities of a new index. `Address::default()` follows the organization authority.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IndexAuthorities {
    pub update: Address,
    pub approve: Address,
}

/// The accounts that the index of an interface is created with.
pub struct NewInterface<'n> {
    pub payer: &'n Address,
    pub authority: &'n Address,
    pub organization: &'n Address,
    pub index: &'n Address,
}

/// Creates the index of an interface.
pub fn create_interface(
    new: &NewInterface<'_>,
    name_hash: &[u8; 32],
    authorities: IndexAuthorities,
) -> RegistryInstruction {
    let accounts = vec![
        writable_signer(new.payer),
        readonly(new.organization),
        signer(new.authority),
        writable(new.index),
        readonly(&SYSTEM_PROGRAM),
    ];

    instruction("create_interface", &[name_hash, &authorities.update.0, &authorities.approve.0], accounts)
}

/// The accounts that the index of an implementation is created with.
pub struct NewImplementation<'n> {
    pub payer: &'n Address,
    pub authority: &'n Address,
    pub organization: &'n Address,
    pub interface_index: &'n Address,
    pub index: &'n Address,
}

/// Creates the index of an implementation of the interface at `interface_index`, with
/// `update_authority`. `Address::default()` follows the organization authority.
pub fn create_implementation(
    new: &NewImplementation<'_>,
    name_hash: &[u8; 32],
    update_authority: &Address,
) -> RegistryInstruction {
    let accounts = vec![
        writable_signer(new.payer),
        readonly(new.organization),
        signer(new.authority),
        readonly(new.interface_index),
        writable(new.index),
        readonly(&SYSTEM_PROGRAM),
    ];

    instruction("create_implementation", &[name_hash, &update_authority.0], accounts)
}

/// The accounts that the index of a circuit is created with.
pub struct NewCircuit<'n> {
    pub payer: &'n Address,
    pub authority: &'n Address,
    pub organization: &'n Address,
    pub index: &'n Address,
}

/// Creates the index of a circuit, with `update_authority`. `Address::default()` follows the
/// organization authority.
pub fn create_circuit(new: &NewCircuit<'_>, name_hash: &[u8; 32], update_authority: &Address) -> RegistryInstruction {
    let accounts = vec![
        writable_signer(new.payer),
        readonly(new.organization),
        signer(new.authority),
        writable(new.index),
        readonly(&SYSTEM_PROGRAM),
    ];

    instruction("create_circuit", &[name_hash, &update_authority.0], accounts)
}

/// Writes `bytes` at `offset` of the buffer `buffer_id` of `writer`, which holds a document of
/// `document_len` bytes.
pub fn write_buffer(
    writer: &Address,
    buffer: &Address,
    buffer_id: u32,
    document_len: usize,
    offset: usize,
    bytes: &[u8],
) -> Result<RegistryInstruction, RegistryError> {
    if document_len > MAX_DOCUMENT_LEN {
        return Err(RegistryError::DocumentTooLarge);
    }

    let to_u16 = |value: usize| u16::try_from(value).map_err(|_| RegistryError::DocumentTooLarge);
    let accounts = vec![writable_signer(writer), writable(buffer), readonly(&SYSTEM_PROGRAM)];
    let args: [&[u8]; 4] = [
        &buffer_id.to_le_bytes(),
        &to_u16(document_len)?.to_le_bytes(),
        &to_u16(offset)?.to_le_bytes(),
        &borsh_bytes(bytes).ok_or(RegistryError::DocumentTooLarge)?,
    ];

    Ok(instruction("write_buffer", &args, accounts))
}

/// The signer, the organization that resolves its authority, and the index that changes.
pub struct IndexChange {
    pub authority: Address,
    pub organization: Address,
    pub index: Address,
}

impl IndexChange {
    pub fn set_approval_policy(&self, approve_new_versions: bool) -> RegistryInstruction {
        instruction("set_approval_policy", &[&[u8::from(approve_new_versions)]], self.accounts())
    }

    pub fn set_update_authority(&self, new_authority: &Address) -> RegistryInstruction {
        instruction("set_update_authority", &[&new_authority.0], self.accounts())
    }

    pub fn set_approve_authority(&self, new_authority: &Address) -> RegistryInstruction {
        instruction("set_approve_authority", &[&new_authority.0], self.accounts())
    }

    pub fn set_head(&self, version: &SemverV1) -> RegistryInstruction {
        instruction("set_head", &[&version.major.0, &version.minor.0, &version.patch.0], self.accounts())
    }

    /// `None` clears the mark. `end_of_life` is Unix seconds, or zero for none.
    pub fn set_deprecation(&self, deprecation: Option<&crate::Deprecation>) -> RegistryInstruction {
        let replacement = deprecation.and_then(|deprecation| deprecation.replaced_by).unwrap_or(REGISTRY_PROGRAM);
        let end_of_life = deprecation.and_then(|deprecation| deprecation.end_of_life).unwrap_or(0);
        let args: [&[u8]; 2] = [&[u8::from(deprecation.is_some())], &end_of_life.to_le_bytes()];

        instruction("set_deprecation", &args, [self.accounts(), vec![readonly(&replacement)]].concat())
    }

    fn accounts(&self) -> Vec<Meta> {
        vec![signer(&self.authority), readonly(&self.organization), writable(&self.index)]
    }
}

/// The accounts of `publish`. `interface_index` is set when `index` is an implementation's.
pub struct Publication {
    pub payer: Address,
    pub authority: Address,
    pub organization: Address,
    pub index: Address,
    pub buffer: Address,
    pub buffer_writer: Address,
    pub version: Address,
    pub interface_index: Option<Address>,
    /// For an interface, the version accounts of its live versions beside the new one in its
    /// major, which `publish` checks the new version against.
    pub lower_version: Option<Address>,
    pub higher_version: Option<Address>,
}

impl Publication {
    /// `publish` creates the version account from the buffer, which must hash to `document_hash`.
    /// Anchor names an absent optional account by the program's own address.
    pub fn instruction(&self, document_hash: &[u8; 32]) -> RegistryInstruction {
        let accounts = vec![
            writable_signer(&self.payer),
            signer(&self.authority),
            readonly(&self.organization),
            writable(&self.index),
            writable(&self.buffer),
            writable(&self.buffer_writer),
            writable(&self.version),
            readonly(&self.interface_index.unwrap_or(REGISTRY_PROGRAM)),
            readonly(&SYSTEM_PROGRAM),
            readonly(&self.lower_version.unwrap_or(REGISTRY_PROGRAM)),
            readonly(&self.higher_version.unwrap_or(REGISTRY_PROGRAM)),
        ];

        instruction("publish", &[document_hash], accounts)
    }
}

/// An approval by the interface's approve authority. `organization` is the interface's.
pub struct Approval {
    pub authority: Address,
    pub organization: Address,
    pub interface_index: Address,
    pub implementation_index: Address,
}

impl Approval {
    /// Adds the implementation to the interface's list of approved implementations.
    pub fn approve_implementation(&self, payer: &Address) -> RegistryInstruction {
        let accounts = vec![
            writable_signer(payer),
            signer(&self.authority),
            readonly(&self.organization),
            writable(&self.interface_index),
            readonly(&self.implementation_index),
            readonly(&SYSTEM_PROGRAM),
        ];

        instruction("approve_implementation", &[], accounts)
    }

    pub fn approve_version(&self, version: &SemverV1) -> RegistryInstruction {
        let accounts = vec![
            signer(&self.authority),
            readonly(&self.organization),
            readonly(&self.interface_index),
            writable(&self.implementation_index),
        ];

        instruction("approve_version", &[&version.major.0, &version.minor.0, &version.patch.0], accounts)
    }
}

pub(crate) fn instruction(name: &str, args: &[&[u8]], accounts: Vec<Meta>) -> RegistryInstruction {
    RegistryInstruction { accounts, data: [instruction_discriminator(name).as_slice(), &args.concat()].concat() }
}

/// The Anchor discriminator of the instruction `name`: the first 8 bytes of `sha256("global:<name>")`.
pub fn instruction_discriminator(name: &str) -> [u8; 8] {
    anchor_discriminator(&format!("global:{name}"))
}

/// The Anchor discriminator of the account type `name`: the first 8 bytes of `sha256("account:<name>")`.
pub fn account_discriminator(name: &str) -> [u8; 8] {
    anchor_discriminator(&format!("account:{name}"))
}

fn anchor_discriminator(preimage: &str) -> [u8; 8] {
    let digest: [u8; 32] = Sha256::digest(preimage.as_bytes()).into();
    let [a, b, c, d, e, f, g, h, ..] = digest;

    [a, b, c, d, e, f, g, h]
}

/// A borsh `Vec<u8>`: a `u32` length, then the bytes. `None` when the length does not fit a `u32`.
pub fn borsh_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let len = u32::try_from(bytes.len()).ok()?;

    Some([&len.to_le_bytes()[..], bytes].concat())
}

fn meta(address: &Address, role: AccountRole) -> Meta {
    Meta { address: *address, role }
}

pub(crate) fn readonly(address: &Address) -> Meta {
    meta(address, AccountRole::Readonly)
}

pub(crate) fn writable(address: &Address) -> Meta {
    meta(address, AccountRole::Writable)
}

pub(crate) fn signer(address: &Address) -> Meta {
    meta(address, AccountRole::ReadonlySigner)
}

pub(crate) fn writable_signer(address: &Address) -> Meta {
    meta(address, AccountRole::WritableSigner)
}
