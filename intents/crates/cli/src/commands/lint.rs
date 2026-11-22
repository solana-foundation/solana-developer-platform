//! `sdp-intents lint`: compiles every definition under the root, and reports the findings.
//!
//! Interfaces compile first, so that implementations can name them. Until the registry exists,
//! every organization gets a placeholder address, which changes no finding.

use std::path::{Path, PathBuf};

use serde_json::Value;

use sdp_intents_compiler::diagnostic::{Code, Diagnostic, Report};
use sdp_intents_compiler::Catalog;
use sdp_intents_spec::Address;

use crate::labels::LabelsList;
use crate::output::{self, Format};
use crate::settings::{check_references, read_index, read_organization, read_settings, TreeSettings};
use crate::tree::{Definition, Kind, Tree};

#[derive(clap::Args)]
pub struct LintArgs {
    /// Files or folders to report on. Every definition under the root still compiles, so that an
    /// implementation can name an interface outside these paths.
    paths: Vec<PathBuf>,

    /// The folder that holds `<organization>/<kind>/<name folders>.json`.
    #[arg(long, default_value = "definitions")]
    root: PathBuf,

    #[arg(long, value_enum, default_value_t = Format::Human)]
    format: Format,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Clean,
    Findings,
}

/// The findings for one file. A file with no findings has no `FileReport`.
pub struct FileReport<'t> {
    pub path: &'t Path,
    pub text: &'t str,
    pub report: Report,
}

pub fn run(args: &LintArgs) -> Result<Outcome, String> {
    let tree = Tree::read(&args.root)?;
    let scope = Scope::new(&args.root, &args.paths)?;

    let reports: Vec<FileReport<'_>> = lint(&tree).into_iter().filter(|report| scope.contains(report.path)).collect();
    let strays: Vec<&Path> = tree.strays.iter().map(PathBuf::as_path).filter(|path| scope.contains(path)).collect();
    let checked = tree.definitions.iter().filter(|definition| scope.contains(&definition.path)).count();
    let is_definition = |path: &Path| tree.definitions.iter().any(|definition| definition.path == path);
    let failed = reports.iter().filter(|report| is_definition(report.path)).count();

    print!("{}", output::render(args.format, &reports, &strays));
    eprintln!("{} of {checked} definitions compiled", checked.saturating_sub(failed));

    Ok(if reports.is_empty() && strays.is_empty() { Outcome::Clean } else { Outcome::Findings })
}

/// The findings of every definition, organization file, and index file of the tree.
pub fn lint(tree: &Tree) -> Vec<FileReport<'_>> {
    let compiled = compile_tree(tree);
    let settings = settings_reports(tree, &compiled.catalog);

    compiled.reports.into_iter().chain(settings).collect()
}

/// A tree that passes every check of `lint`, with what a publish reads from it. Only [`check`]
/// builds one, so a command that publishes runs the same checks as `lint`.
pub struct CheckedTree {
    catalog: Catalog,
    settings: TreeSettings,
    lists: Vec<LabelsList>,
}

impl CheckedTree {
    pub fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    pub fn settings(&self) -> &TreeSettings {
        &self.settings
    }

    pub fn lists(&self) -> &[LabelsList] {
        &self.lists
    }
}

/// What `lint` reports about a tree that [`check`] refuses, or a file that passed `lint` and does
/// not read.
pub enum Findings<'t> {
    Files { reports: Vec<FileReport<'t>>, strays: Vec<&'t Path> },
    Unread(String),
}

impl Findings<'_> {
    pub fn render(&self, format: Format) -> String {
        match self {
            Self::Files { reports, strays } => output::render(format, reports, strays),
            Self::Unread(message) => format!("{message}\n"),
        }
    }
}

/// The tree, when `lint` reports nothing about it: no finding in a definition, an organization
/// file, an index, or a labels list, and no file at a place that holds no definition.
pub fn check(tree: &Tree) -> Result<CheckedTree, Findings<'_>> {
    let compiled = compile_tree(tree);
    let reports: Vec<FileReport<'_>> =
        compiled.reports.into_iter().chain(settings_reports(tree, &compiled.catalog)).collect();
    let strays: Vec<&Path> = tree.strays.iter().map(PathBuf::as_path).collect();

    if !reports.is_empty() || !strays.is_empty() {
        return Err(Findings::Files { reports, strays });
    }

    let settings = read_settings(tree).map_err(Findings::Unread)?;
    let lists = tree
        .labels
        .iter()
        .map(|file| {
            crate::labels::read_list(file)
                .map_err(|_| Findings::Unread(format!("`{}` does not read", file.path.display())))
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok(CheckedTree { catalog: compiled.catalog, settings, lists })
}

/// Every definition of a tree, compiled into one catalog, with the findings of the files that did
/// not compile.
pub struct CompiledTree<'t> {
    pub catalog: Catalog,
    pub reports: Vec<FileReport<'t>>,
}

/// The organization's registry account, which publishes its documents. A name that has no address
/// gets the default one, and the registry refuses it.
pub fn publisher(organization: &str) -> Address {
    sdp_intents_registry_client::organization_address(organization).unwrap_or_default()
}

pub fn compile_tree(tree: &Tree) -> CompiledTree<'_> {
    let mut catalog = tree.organizations().into_iter().fold(Catalog::default(), |catalog, organization| {
        catalog.with_publisher(organization, publisher(organization))
    });

    let mut reports = Vec::new();

    for definition in tree.of_kind(Kind::Circuit) {
        let report = catalog.compile_circuit(&definition.text).err().unwrap_or_default();
        reports.push(with_position_findings(definition, report));
    }

    for definition in tree.of_kind(Kind::Interface) {
        let report = catalog.compile_interface(&definition.text).err().unwrap_or_default();
        reports.push(with_position_findings(definition, report));
    }

    // A flow names other implementations, so it compiles after them.
    let (flows, others): (Vec<&Definition>, Vec<&Definition>) =
        tree.of_kind(Kind::Implementation).partition(|definition| is_flow(&definition.text));

    for definition in others.into_iter().chain(flows) {
        let report = catalog.compile_implementation(&definition.text).err().unwrap_or_default();
        reports.push(with_position_findings(definition, report));
    }

    CompiledTree { catalog, reports: reports.into_iter().filter(|report| !report.report.is_empty()).collect() }
}

fn is_flow(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .is_some_and(|value| value.pointer("/recipe/kind").and_then(serde_json::Value::as_str) == Some("flow"))
}

fn with_position_findings(definition: &Definition, mut report: Report) -> FileReport<'_> {
    report.diagnostics.extend(position_findings(definition));

    FileReport { path: &definition.path, text: &definition.text, report }
}

/// The findings of each organization file and each document's `index`: its own, and for an index,
/// the versions and the implementations that it names. An index finding points into the file that
/// holds `index`.
fn settings_reports<'t>(tree: &'t Tree, catalog: &Catalog) -> Vec<FileReport<'t>> {
    let organizations = tree.organizations.iter().filter_map(|file| {
        read_organization(file).err().map(|report| FileReport { path: &file.path, text: &file.text, report })
    });
    let indexes = tree.indexes.iter().filter_map(|file| {
        let report = match read_index(file) {
            Ok(settings) => Report { diagnostics: check_references(&settings, catalog), syntax: None },
            Err(report) => report,
        };

        let holder = tree.definitions.iter().find(|definition| definition.path == file.path)?;
        let diagnostics = report.diagnostics.into_iter().map(|finding| Diagnostic {
            pointer: match finding.pointer.as_str() {
                "/head" => "/version".to_owned(),
                pointer => format!("/index{pointer}"),
            },
            ..finding
        });
        let report = Report { diagnostics: diagnostics.collect(), syntax: report.syntax };

        (!report.is_empty()).then_some(FileReport { path: &file.path, text: &holder.text, report })
    });
    let problems = tree.index_problems.iter().map(|problem| FileReport {
        path: &problem.path,
        text: &problem.text,
        report: Report {
            diagnostics: vec![Diagnostic::new(Code::InvalidValue, "", problem.message.clone())],
            syntax: None,
        },
    });

    let lists = tree.labels.iter().filter_map(|file| {
        crate::labels::read_list(file).err().map(|report| FileReport { path: &file.path, text: &file.text, report })
    });

    organizations.chain(indexes).chain(problems).chain(lists).collect()
}

/// The registry names a document by its place in the tree, so the `id` and `version` in the file
/// must match the place. A file that is not JSON has no finding here, because the compile reports it.
fn position_findings(definition: &Definition) -> Vec<Diagnostic> {
    let Ok(value) = serde_json::from_str::<Value>(&definition.text) else {
        return Vec::new();
    };

    let position = &definition.position;
    let id = position.id();
    let stated = |key: &str| value.get(key).and_then(Value::as_str);

    let id_finding = stated("id").filter(|stated| *stated != id).map(|stated| {
        Diagnostic::new(
            Code::PathMismatch,
            "/id",
            format!("the id is `{stated}`, but `{}` is the place of `{id}`", position.place()),
        )
        .help(format!("change the id to `{id}`, or move the file to the place of `{stated}`"))
    });

    let named_version = position.version.as_deref();
    let version_finding =
        stated("version").filter(|stated| named_version.is_some_and(|named| named != *stated)).map(|stated| {
            let named = named_version.unwrap_or_default();

            Diagnostic::new(
                Code::PathMismatch,
                "/version",
                format!("the version is `{stated}`, but the file is `{named}.json`"),
            )
            .help(format!("rename the file to `{stated}.json`, or change the version to `{named}`"))
        });

    id_finding.into_iter().chain(version_finding).collect()
}

/// The paths to report on. No paths means the whole root.
struct Scope {
    paths: Vec<PathBuf>,
}

impl Scope {
    fn new(root: &Path, paths: &[PathBuf]) -> Result<Self, String> {
        let root = canonical(root)?;
        let paths = paths.iter().map(|path| canonical(path)).collect::<Result<Vec<_>, _>>()?;

        if let Some(outside) = paths.iter().find(|path| !path.starts_with(&root)) {
            return Err(format!("`{}` is not under the root `{}`", outside.display(), root.display()));
        }

        Ok(Self { paths })
    }

    fn contains(&self, path: &Path) -> bool {
        self.paths.is_empty()
            || canonical(path).is_ok_and(|path| self.paths.iter().any(|scope| path.starts_with(scope)))
    }
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    path.canonicalize().map_err(|error| format!("cannot find `{}`: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN_TRANSFER: &str = include_str!("../../../../definitions/solana.org/interfaces/token/transfer.json");
    const SYSTEM_TRANSFER: &str =
        include_str!("../../../../definitions/solana.org/implementations/system/token/transfer.json");

    fn tree(definitions: Vec<Definition>) -> Tree {
        Tree {
            definitions,
            indexes: Vec::new(),
            organizations: Vec::new(),
            labels: Vec::new(),
            strays: Vec::new(),
            index_problems: Vec::new(),
        }
    }

    /// Before `plan` and `apply` took a checked tree, they refused only compile findings, so a
    /// document whose index did not read published with none of its settings.
    #[test]
    fn a_publish_takes_only_a_tree_that_lint_passes() {
        let interface = || vec![Definition::at("solana.org/interfaces/token/transfer.json", TOKEN_TRANSFER)];
        assert!(check(&tree(interface())).is_ok());

        let mut broken_index = tree(interface());
        broken_index.index_problems.push(crate::indexes::IndexProblem {
            path: PathBuf::from("solana.org/interfaces/token/transfer.json"),
            text: TOKEN_TRANSFER.to_owned(),
            message: "two versions hold `index`".to_owned(),
        });
        assert!(compile_tree(&broken_index).reports.is_empty());
        assert!(!lint(&broken_index).is_empty());
        assert!(check(&broken_index).is_err());

        let mut stray = tree(interface());
        stray.strays.push(PathBuf::from("solana.org/interfaces/token.json"));
        assert!(check(&stray).is_err());
    }

    #[test]
    fn the_definitions_in_this_repository_have_no_findings() {
        let tree = Tree::read(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../definitions")).unwrap();

        assert!(lint(&tree).is_empty());
    }

    #[test]
    fn the_id_and_version_match_the_place_of_the_file() {
        let tree = tree(vec![
            Definition::at("solana.org/interfaces/token/transfer.json", TOKEN_TRANSFER),
            Definition::at("solana.org/implementations/sol/transfer/1.0.1.json", SYSTEM_TRANSFER),
        ]);

        let reports = lint(&tree);
        let report = &reports.first().unwrap().report;

        assert_eq!(reports.len(), 1);
        assert_eq!(report.codes(), [Code::PathMismatch, Code::PathMismatch]);
        assert_eq!(
            report.diagnostics.first().unwrap().message,
            "the id is `solana.org/system.token.transfer`, but `solana.org/implementations/sol/transfer/` is the place of \
             `solana.org/sol.transfer`"
        );
    }

    #[test]
    fn an_implementation_of_a_failed_interface_says_so() {
        let broken = TOKEN_TRANSFER.replacen("\"type\": \"address\"", "\"type\": \"adress\"", 1);
        let tree = tree(vec![
            Definition::at("solana.org/interfaces/token/transfer.json", &broken),
            Definition::at("solana.org/implementations/system/token/transfer.json", SYSTEM_TRANSFER),
        ]);

        let codes: Vec<Vec<Code>> = lint(&tree).iter().map(|report| report.report.codes()).collect();

        assert_eq!(codes, [vec![Code::InvalidValue], vec![Code::InterfaceFailed]]);
    }
}
