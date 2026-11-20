use pinocchio::address::Address;
use sdp_intents_spec::builder::PAYER_RENT_PLACEHOLDER;
use sdp_intents_spec::AccountRole;

/// The rent payer in a built instruction. In staged mode the result holds it, and the service puts
/// the intent's rent payer in its place. In hashed mode the library writes the rent payer that the
/// caller passes.
///
/// The registry's builders still name this constant, and the crate exports it until they call
/// [`crate::payer::payer_for`]. `Build::instruction` refuses it outside a funder slot either way.
pub(crate) const RENT_PAYER: Address = Address::new_from_array(PAYER_RENT_PLACEHOLDER.0);

/// An account of a built instruction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Meta {
    address: Address,
    role: AccountRole,
    funds_a_create: bool,
}

impl Meta {
    pub fn readonly(address: &Address) -> Self {
        Self::new(address, false, false)
    }

    pub fn writable(address: &Address) -> Self {
        Self::new(address, false, true)
    }

    pub fn signer(address: &Address) -> Self {
        Self::new(address, true, false)
    }

    pub fn writable_signer(address: &Address) -> Self {
        Self::new(address, true, true)
    }

    /// An account meta from the flags that instruction crates use, such as those of `spl-token-2022`.
    pub fn new(address: &Address, is_signer: bool, is_writable: bool) -> Self {
        Self { address: *address, role: AccountRole::new(is_writable, is_signer), funds_a_create: false }
    }

    /// The rent payer in the funder slot of a System or ATA create that the library writes.
    pub(crate) fn create_funder() -> Self {
        Self { funds_a_create: true, ..Self::writable_signer(&RENT_PAYER) }
    }

    pub fn address(&self) -> &Address {
        &self.address
    }

    pub fn role(&self) -> AccountRole {
        self.role
    }

    pub(crate) fn funds_a_create(&self) -> bool {
        self.funds_a_create
    }
}
