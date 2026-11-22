//! The definitions tree under one root. A dot in a name is a folder, and each part of a name starts
//! with a lowercase letter and holds only letters and digits, such as `proposeAddMember`.
//!
//! A document with one version is one file, `<organization>/<kind>/<name folders>.json`, such as
//! `solana.org/interfaces/vault/withdraw.json`. Its version is in the file, and it is the head.
//! A document with several versions is a folder of `<version>.json` files. The registry settings of
//! a document are in the `index` key of one file, which [`crate::indexes`] reads.

use std::path::{Path, PathBuf};

use crate::indexes::{index_files, IndexProblem};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Interface,
    Implementation,
    Circuit,
}

impl Kind {
    fn from_folder(folder: &str) -> Option<Self> {
        match folder {
            "interfaces" => Some(Self::Interface),
            "implementations" => Some(Self::Implementation),
            "circuits" => Some(Self::Circuit),
            _ => None,
        }
    }

    pub fn folder(self) -> &'static str {
        match self {
            Self::Interface => "interfaces",
            Self::Implementation => "implementations",
            Self::Circuit => "circuits",
        }
    }
}

/// Where a file sits in the tree. The registry names a document by these parts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Position {
    pub organization: String,
    pub kind: Kind,
    pub name: String,
    /// The version that the file name states, in a folder of versions. A file of a document with
    /// one version states its version only inside.
    pub version: Option<String>,
}

impl Position {
    /// Reads a path relative to the root. A file at any other place is `None`.
    pub fn parse(relative: &Path) -> Option<Self> {
        let parts = parts(relative)?;
        let [organization, kind, folders @ .., file] = parts.as_slice() else {
            return None;
        };
        // `index.json` held the settings before they moved into the documents.
        let stem = file.strip_suffix(".json").filter(|stem| *stem != "index")?;
        let kind = Kind::from_folder(kind)?;
        let organization = (*organization).to_owned();

        match stem.starts_with(|first: char| first.is_ascii_digit()) {
            true => Some(Self { organization, kind, name: name(folders)?, version: Some(stem.to_owned()) }),
            false => {
                let parts: Vec<&str> = folders.iter().copied().chain([stem]).collect();

                Some(Self { organization, kind, name: name(&parts)?, version: None })
            }
        }
    }

    pub fn id(&self) -> String {
        format!("{}/{}", self.organization, self.name)
    }

    /// The file or the folder that holds the document, such as `solana.org/interfaces/vault/withdraw.json`.
    pub fn place(&self) -> String {
        let folders = self.name.replace('.', "/");

        match self.version {
            Some(_) => format!("{}/{}/{folders}/", self.organization, self.kind.folder()),
            None => format!("{}/{}/{folders}.json", self.organization, self.kind.folder()),
        }
    }
}

fn parts(relative: &Path) -> Option<Vec<&str>> {
    relative.components().map(|component| component.as_os_str().to_str()).collect()
}

/// The dotted name of a document's parts, such as `kamino.vault.withdraw`.
fn name(parts: &[&str]) -> Option<String> {
    let is_part = |part: &&str| {
        part.starts_with(|first: char| first.is_ascii_lowercase()) && part.chars().all(|c| c.is_ascii_alphanumeric())
    };

    (!parts.is_empty() && parts.iter().all(is_part)).then(|| parts.join("."))
}

pub struct Definition {
    pub path: PathBuf,
    pub position: Position,
    pub text: String,
}

#[cfg(test)]
impl Definition {
    pub fn at(path: &str, text: &str) -> Self {
        Self { path: PathBuf::from(path), position: Position::parse(Path::new(path)).unwrap(), text: text.to_owned() }
    }
}

/// The registry settings of one document, from the `index` key of the file that holds them. `text`
/// is that object as JSON, with the head's version as `head`.
pub struct IndexFile {
    pub path: PathBuf,
    pub organization: String,
    pub kind: Kind,
    pub name: String,
    pub text: String,
}

/// A labels list of an organization, `<organization>/labels/<name folders>.json`, which suggests
/// values to UIs (`crate::labels`).
pub struct LabelsFile {
    pub path: PathBuf,
    pub organization: String,
    pub name: String,
    pub text: String,
}

/// The `organization.json` of an organization, which states its authority.
pub struct OrganizationFile {
    pub path: PathBuf,
    pub organization: String,
    pub text: String,
}

/// Every JSON file under the root. A stray is a JSON file at no definition's place, which lint
/// reports so that a misplaced file never goes unchecked.
pub struct Tree {
    pub definitions: Vec<Definition>,
    pub indexes: Vec<IndexFile>,
    pub organizations: Vec<OrganizationFile>,
    pub labels: Vec<LabelsFile>,
    pub strays: Vec<PathBuf>,
    /// The documents whose files do not say which one holds the settings or is the head.
    pub index_problems: Vec<IndexProblem>,
}

impl Tree {
    pub fn read(root: &Path) -> Result<Self, String> {
        let mut definitions = Vec::new();
        let mut organizations = Vec::new();
        let mut labels = Vec::new();
        let mut strays = Vec::new();

        for path in json_files(root)? {
            let place = path.strip_prefix(root).ok().map(Place::parse).unwrap_or(Place::Stray);

            match place {
                Place::Organization { organization } => {
                    organizations.push(OrganizationFile { text: read(&path)?, path, organization });
                }
                Place::Labels { organization, name } => {
                    labels.push(LabelsFile { text: read(&path)?, path, organization, name });
                }
                Place::Definition(position) => definitions.push(Definition { text: read(&path)?, path, position }),
                Place::Stray => strays.push(path),
            }
        }

        let found = index_files(&definitions);

        Ok(Self { definitions, indexes: found.files, organizations, labels, strays, index_problems: found.problems })
    }

    pub fn of_kind(&self, kind: Kind) -> impl Iterator<Item = &Definition> {
        self.definitions.iter().filter(move |definition| definition.position.kind == kind)
    }

    pub fn organizations(&self) -> Vec<&str> {
        let mut organizations: Vec<&str> =
            self.definitions.iter().map(|definition| definition.position.organization.as_str()).collect();
        organizations.dedup();

        organizations
    }
}

/// What a file is, from where it sits: `<organization>/organization.json`, a labels list, or a
/// definition.
enum Place {
    Organization { organization: String },
    Labels { organization: String, name: String },
    Definition(Position),
    Stray,
}

impl Place {
    fn parse(relative: &Path) -> Self {
        match parts(relative).as_deref() {
            Some([organization, "organization.json"]) => {
                Self::Organization { organization: (*organization).to_owned() }
            }
            Some([organization, "labels", folders @ .., file]) => {
                let parts: Vec<&str> = folders.iter().copied().chain(file.strip_suffix(".json")).collect();

                match name(&parts) {
                    Some(name) => Self::Labels { organization: (*organization).to_owned(), name },
                    None => Self::Stray,
                }
            }
            _ => Position::parse(relative).map_or(Self::Stray, Self::Definition),
        }
    }
}

/// The JSON files under `root`, in path order. Hidden entries, such as `.git`, are skipped.
fn json_files(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut folders = vec![root.to_path_buf()];
    let mut files = Vec::new();

    while let Some(folder) = folders.pop() {
        for path in entries(&folder)? {
            if path.is_dir() {
                folders.push(path);
            } else if path.extension().is_some_and(|extension| extension == "json") {
                files.push(path);
            }
        }
    }

    files.sort();

    Ok(files)
}

fn entries(folder: &Path) -> Result<Vec<PathBuf>, String> {
    let unreadable = |error: std::io::Error| format!("cannot read `{}`: {error}", folder.display());
    let paths = std::fs::read_dir(folder)
        .map_err(unreadable)?
        .map(|entry| entry.map(|entry| entry.path()).map_err(unreadable))
        .collect::<Result<Vec<_>, _>>()?;

    Ok(paths.into_iter().filter(|path| !is_hidden(path)).collect())
}

fn is_hidden(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.'))
}

fn read(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|error| format!("cannot read `{}`: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_position_from_the_path() {
        let one = Position::parse(Path::new("solana.org/implementations/system/token/transfer.json")).unwrap();
        let folder = Position::parse(Path::new("solana.org/interfaces/vault/withdraw/1.1.0.json")).unwrap();

        assert_eq!(one.id(), "solana.org/system.token.transfer");
        assert_eq!(one.kind, Kind::Implementation);
        assert_eq!(one.version, None);
        assert_eq!(one.place(), "solana.org/implementations/system/token/transfer.json");
        assert_eq!(folder.id(), "solana.org/vault.withdraw");
        assert_eq!(folder.version.as_deref(), Some("1.1.0"));
        assert_eq!(folder.place(), "solana.org/interfaces/vault/withdraw/");
    }

    #[test]
    fn a_file_at_another_place_has_no_position() {
        [
            "solana.org/token.json",
            "solana.org/intents/token/transfer.json",
            "solana.org/interfaces/1.0.0.json",
            "solana.org/interfaces/token.transfer.json",
            "solana.org/implementations/system-transfer.json",
            "solana.org/implementations/System/transfer.json",
            "solana.org/interfaces/token/transfer/index.json",
            "solana.org/organization.json",
        ]
        .iter()
        .for_each(|path| assert_eq!(Position::parse(Path::new(path)), None, "{path}"));
    }

    /// The document files under `<root>/<organization>/<kind>`, at any depth.
    fn document_files(root: &Path, kind: &str) -> usize {
        let organizations = std::fs::read_dir(root).unwrap().map(|organization| organization.unwrap().path());
        let mut folders: Vec<PathBuf> = organizations.map(|organization| organization.join(kind)).collect();
        let mut count: usize = 0;

        while let Some(folder) = folders.pop() {
            for path in std::fs::read_dir(&folder).into_iter().flatten().map(|entry| entry.unwrap().path()) {
                match path.is_dir() {
                    true => folders.push(path),
                    false => count = count.saturating_add(usize::from(path.extension().is_some_and(|e| e == "json"))),
                }
            }
        }

        count
    }

    #[test]
    fn reads_the_definitions_in_this_repository() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../definitions");
        let tree = Tree::read(&root).unwrap();
        let interfaces = document_files(&root, "interfaces");

        let others = document_files(&root, "implementations") + document_files(&root, "circuits");

        assert_eq!(tree.definitions.len(), interfaces + others);
        assert_eq!(tree.of_kind(Kind::Interface).count(), interfaces);
        assert_eq!(tree.indexes.len(), tree.definitions.len());
        assert!(tree.organizations().contains(&"solana.org"));
        assert!(tree.strays.is_empty());
        assert!(tree.index_problems.is_empty());
    }
}
