//! The outputs that a message names, in words, and their borsh form.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use crate::state::index::Index;
use crate::state::wire::SemverV1;
use anchor_lang::prelude::*;
use sdp_intents_builder::Build;
use sdp_intents_render::base58;
use sdp_intents_spec::wire::DocumentKind;

use crate::builder::accounts::Organization;
use crate::builder::refusal::Stop;

/// Adds a string output in borsh: a `u32` length, then the bytes.
pub fn output_text(build: &mut Build<'_>, text: &str) -> core::result::Result<(), Stop> {
    output_bytes(build, text.as_bytes())
}

pub fn output_bytes(build: &mut Build<'_>, bytes: &[u8]) -> core::result::Result<(), Stop> {
    let len = u32::try_from(bytes.len()).map_err(|_| ProgramError::InvalidArgument)?;
    build.output(&[&len.to_le_bytes()[..], bytes].concat());

    Ok(())
}

pub fn version_text(version: &SemverV1) -> String {
    format!("{}.{}.{}", version.major.get(), version.minor.get(), version.patch.get())
}

pub fn kind_text(kind: DocumentKind) -> &'static str {
    match kind {
        DocumentKind::Interface => "interface",
        DocumentKind::Implementation => "implementation",
        DocumentKind::Circuit => "circuit",
        DocumentKind::Intent => "intent",
    }
}

/// The versions of an implementation that its interface approves when the interface lists it,
/// after `change` applies to each entry's approval. `none` when no version stays approved.
pub fn approved_text(implementation: &Index<'_>, listed: bool, change: impl Fn(&SemverV1, bool) -> bool) -> String {
    let approved: Vec<String> = implementation
        .versions
        .iter()
        .filter(|entry| listed && !entry.removed.get() && change(&entry.version, entry.approved.get()))
        .map(|entry| version_text(&entry.version))
        .collect();

    match approved.is_empty() {
        true => "none".into(),
        false => approved.join(", "),
    }
}

/// What the interface's approval policy does for an implementation that it approves.
pub fn later_versions_text(approve_new_versions: bool) -> &'static str {
    match approve_new_versions {
        true => "the interface approves its later versions when they are published, unless their trust tier is worse",
        false => "each later version needs its own approval",
    }
}

/// An interface's approval policy.
pub fn policy_text(approve_new_versions: bool) -> &'static str {
    match approve_new_versions {
        true => {
            "approve each later version of an approved implementation when it is published, unless its tier is worse"
        }
        false => "approve each version by hand",
    }
}

/// An authority as an index stores it. `Address::default()` names the organization authority,
/// which the index follows when it changes.
pub fn authority_text(stored: &Address, organization: &Organization<'_>) -> core::result::Result<String, Stop> {
    match *stored == Address::default() {
        true => Ok(format!("the organization authority, now {}", address_text(&organization.authority()?))),
        false => Ok(address_text(stored)),
    }
}

pub fn address_text(address: &Address) -> String {
    base58(&sdp_intents_spec::Address(address.to_bytes()))
}

/// The id of `name` under `organization`, such as `solana.org/bpf-upgrade@1.1.0`.
pub fn id_text(organization: &[u8], name: &[u8], version: Option<&SemverV1>) -> String {
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    let version = version.map(|version| format!("@{}", version_text(version))).unwrap_or_default();

    format!("{}/{}{version}", text(organization), text(name))
}
