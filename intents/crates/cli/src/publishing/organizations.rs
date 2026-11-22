use sdp_intents_client::json::base58;
use sdp_intents_registry_client::{self as registry, OrganizationView};

use crate::lint::publisher;

use super::{step, Step, StepSigner, StepTransaction, Sync};
impl Sync<'_> {
    /// Each step signs as the organization authority, so an organization that the registry holds
    /// must have that authority.
    pub(super) fn check_signer(&self, name: &str) -> Result<(), String> {
        let Some(account) = self.accounts.get(&publisher(name)) else { return Ok(()) };
        let organization = OrganizationView::parse(&account.data).map_err(|error| format!("{name}: {error}"))?;

        match *organization.authority() == self.authority {
            true => Ok(()),
            false => Err(format!(
                "the authority of {name} is {}, not {}",
                base58(organization.authority()),
                base58(&self.authority)
            )),
        }
    }

    /// An organization that the registry does not hold is created with the authority. The writer
    /// creates it, unless the registry gates organizations to an admin. Then the admin must be the
    /// writer or the authority.
    pub(super) fn create_organization(&self, name: &str) -> Option<Result<Step, String>> {
        let Some(account) = self.accounts.get(&publisher(name)) else {
            return Some(self.creation(name));
        };

        OrganizationView::parse(&account.data).err().map(|error| Err(format!("{name}: {error}")))
    }

    pub(super) fn creation(&self, name: &str) -> Result<Step, String> {
        let signer = self.organization_creator(name)?;
        let creator = if signer == StepSigner::Writer { self.writer } else { self.authority };
        let instruction = registry::create_organization(&creator, &creator, name, &self.authority)
            .map_err(|error| error.to_string())?;

        Ok(Step {
            description: format!("create the organization {name}"),
            transactions: vec![StepTransaction { signer, instructions: vec![instruction] }],
        })
    }

    pub(super) fn organization_creator(&self, name: &str) -> Result<StepSigner, String> {
        let config_address = registry::config_address().map_err(|error| error.to_string())?;
        let account = self
            .accounts
            .get(&config_address)
            .ok_or("the registry has no config. Its upgrade authority runs `sdp-intents init-registry` first.")?;

        let config =
            registry::ConfigView::parse(&account.data).map_err(|error| format!("the registry config: {error}"))?;

        match (config.organizations_gated(), *config.admin()) {
            (false, _) => Ok(StepSigner::Writer),
            (true, admin) if admin == self.writer => Ok(StepSigner::Writer),
            (true, admin) if admin == self.authority => Ok(StepSigner::Authority),
            (true, admin) => Err(format!(
                "only the registry admin {} creates organizations. Ask it to create {name} with the authority {}.",
                base58(&admin),
                base58(&self.authority)
            )),
        }
    }

    pub(super) fn move_organization_authority(&self, name: &str) -> Option<Result<Step, String>> {
        let wanted = self.organizations.iter().find(|settings| settings.organization == name)?.authority?;
        let current = match self.accounts.get(&publisher(name)) {
            None => self.authority,
            Some(account) => match OrganizationView::parse(&account.data) {
                Ok(view) => *view.authority(),
                Err(error) => return Some(Err(format!("{name}: {error}"))),
            },
        };

        (current != wanted).then(|| {
            let instruction = registry::set_organization_authority(&publisher(name), &current, &wanted);

            Ok(step(format!("move the authority of {name} to {}", base58(&wanted)), vec![instruction]))
        })
    }
}
