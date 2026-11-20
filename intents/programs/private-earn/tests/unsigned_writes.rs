//! An `Accounts` struct that writes an account and takes no `Signer` lets anyone change that state
//! for free, as a replayed `register` once did. Each such struct in the ring program and the bunker
//! names its reason in an `allow-unsigned-write:` comment.

use std::path::{Path, PathBuf};

const MARKER: &str = "allow-unsigned-write:";
const SOURCES: [&str; 2] = ["src", "../bunker/src"];

type Tested<T = ()> = Result<T, String>;

fn rust_files(dir: &Path) -> Tested<Vec<PathBuf>> {
    let mut entries = std::fs::read_dir(dir).map_err(|error| format!("{}: {error}", dir.display()))?;

    entries.try_fold(Vec::new(), |mut files, entry| {
        let path = entry.map_err(|error| error.to_string())?.path();
        match path.is_dir() {
            true => files.extend(rust_files(&path)?),
            false if path.extension().is_some_and(|extension| extension == "rs") => files.push(path),
            false => {}
        }

        Ok(files)
    })
}

/// Each `Accounts` struct of `source`, from its derive to its closing brace.
fn accounts_structs(source: &str) -> Vec<&str> {
    source
        .match_indices("#[derive(Accounts)]")
        .filter_map(|(start, _)| {
            let rest = source.get(start..)?;
            let end = rest.find("\n}")?;

            rest.get(..end)
        })
        .collect()
}

/// Whether the struct writes an account with no signer and no reason.
fn writes_unsigned(accounts: &str) -> bool {
    let writes =
        accounts.lines().map(str::trim).filter(|line| line.starts_with("#[account(")).any(|line| {
            line.split(|c: char| !c.is_alphanumeric() && c != '_').any(|word| word == "mut" || word == "init")
        });
    let signed = accounts.contains(": Signer");

    writes && !signed && !accounts.contains(MARKER)
}

#[test]
fn every_unsigned_write_names_its_reason() -> Tested {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let files = SOURCES.iter().map(|dir| rust_files(&manifest.join(dir))).collect::<Tested<Vec<_>>>()?;
    let sources = files
        .into_iter()
        .flatten()
        .map(|path| std::fs::read_to_string(&path).map(|source| (path, source)).map_err(|error| error.to_string()))
        .collect::<Tested<Vec<_>>>()?;

    let structs: Vec<(&PathBuf, &str)> = sources
        .iter()
        .flat_map(|(path, source)| accounts_structs(source).into_iter().map(move |item| (path, item)))
        .collect();
    assert!(structs.len() >= 9, "found {} `Accounts` structs", structs.len());

    let unsigned: Vec<String> = structs
        .iter()
        .filter(|(_, accounts)| writes_unsigned(accounts))
        .map(|(path, accounts)| format!("{}: {}", path.display(), accounts.lines().nth(1).unwrap_or_default()))
        .collect();
    assert!(unsigned.is_empty(), "these write an account with no signer:\n{}", unsigned.join("\n"));

    Ok(())
}

#[test]
fn the_check_finds_an_unsigned_write() {
    let unsigned = "#[derive(Accounts)]\npub struct Register {\n    #[account(mut, seeds = [USERS_SEED], bump)]\n    pub users: Users,\n}";
    let signed = "#[derive(Accounts)]\npub struct Register {\n    #[account(mut)]\n    pub payer: Signer,\n}";
    let marked = "#[derive(Accounts)]\npub struct Execute {\n    // allow-unsigned-write: a reason.\n    #[account(mut)]\n    pub bunker: Account<BunkerV1>,\n}";

    assert_eq!(accounts_structs(unsigned).len(), 1);
    assert!(writes_unsigned(accounts_structs(unsigned)[0]));
    assert!(!writes_unsigned(accounts_structs(signed)[0]));
    assert!(!writes_unsigned(accounts_structs(marked)[0]));
}
