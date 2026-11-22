use sdp_intents_compiler::Catalog;
use sdp_intents_registry_client::{self as registry};

use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::Address;

use crate::labels::LabelsList;
use crate::tree::Kind;

use super::labels::list_address;
use super::{all, organization_names, place, sorted_circuits, sorted_implementations, sorted_interfaces, Step, Sync};
impl Sync<'_> {
    /// Every account that the steps read: each organization, index, and version account.
    pub fn addresses(catalog: &Catalog) -> Result<Vec<Address>, String> {
        let interfaces = sorted_interfaces(catalog)
            .into_iter()
            .map(|interface| place(DocumentKind::Interface, &interface.id, &interface.version));
        let implementations = sorted_implementations(catalog)
            .into_iter()
            .map(|implementation| place(DocumentKind::Implementation, &implementation.id, &implementation.version));
        let circuits = sorted_circuits(catalog)
            .into_iter()
            .map(|circuit| place(DocumentKind::Circuit, &circuit.id, &circuit.version));
        let places = circuits.chain(interfaces).chain(implementations).collect::<Result<Vec<_>, _>>()?;

        let config = registry::config_address().map_err(|error| error.to_string())?;

        Ok(places.iter().flat_map(|at| [at.organization, at.index, at.version]).fold(
            vec![config],
            |mut unique, address| {
                if !unique.contains(&address) {
                    unique.push(address);
                }

                unique
            },
        ))
    }

    /// The account of each labels list.
    pub fn list_addresses(lists: &[LabelsList]) -> Result<Vec<Address>, String> {
        lists.iter().map(list_address).collect()
    }

    pub fn steps(&self) -> Result<Vec<Step>, String> {
        let circuits = sorted_circuits(self.catalog);
        let interfaces = sorted_interfaces(self.catalog);
        let implementations = sorted_implementations(self.catalog);
        let names = organization_names(&circuits, &interfaces, &implementations);

        let created = names.iter().filter_map(|name| self.create_organization(name)).collect::<Result<Vec<_>, _>>()?;
        let circuit_steps = all(circuits.iter().map(|circuit| self.circuit_steps(circuit)))?;
        let circuit_tails = all(circuits.iter().map(|circuit| self.index_tail(Kind::Circuit, &circuit.id)))?;
        let interface_steps = all(interfaces.iter().map(|interface| self.interface_steps(interface)))?;
        let policies = all(interfaces.iter().map(|interface| self.policy_step(&interface.id)))?;
        let indexes = all(implementations.iter().map(|implementation| self.implementation_index_step(implementation)))?;
        let approvals = all(interfaces.iter().map(|interface| self.approval_steps(&interface.id)))?;
        let versions =
            all(implementations.iter().map(|implementation| self.implementation_version_step(implementation)))?;
        let version_approvals = all(interfaces.iter().map(|interface| self.version_approval_steps(&interface.id)))?;
        let deprecations =
            all(interfaces.iter().map(|interface| self.deprecation_step(Kind::Interface, &interface.id)).chain(
                implementations
                    .iter()
                    .map(|implementation| self.deprecation_step(Kind::Implementation, &implementation.id)),
            ))?;
        let interface_tails = all(interfaces.iter().map(|interface| self.index_tail(Kind::Interface, &interface.id)))?;
        let implementation_tails = all(implementations
            .iter()
            .map(|implementation| self.index_tail(Kind::Implementation, &implementation.id)))?;

        let lists = all(self.lists.iter().map(|list| self.list_steps(list)))?;
        let moved =
            names.iter().filter_map(|name| self.move_organization_authority(name)).collect::<Result<Vec<_>, _>>()?;

        let groups = [
            created,
            circuit_steps,
            circuit_tails,
            interface_steps,
            policies,
            indexes,
            approvals,
            versions,
            version_approvals,
            deprecations,
            interface_tails,
            implementation_tails,
            lists,
            moved,
        ];

        let steps: Vec<Step> = groups.into_iter().flatten().collect();

        if !steps.is_empty() {
            names.iter().try_for_each(|name| self.check_signer(name))?;
        }

        Ok(steps)
    }
}
