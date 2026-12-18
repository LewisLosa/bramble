//! The command line: every command, its flags and short forms, and the request each one sends to
//! the agent. See docs/cli.md, "Commands (v1)".

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use serde_json::{json, Value};

use crate::protocol::Request;

#[derive(Parser)]
#[command(
    name = "bramble",
    version,
    about = "Bramble password manager, on the command line"
)]
pub struct Cli {
    /// Print one JSON object: {"success": true, ...} or {"success": false, "error": ...}.
    #[arg(long, global = true)]
    pub json: bool,

    /// The vault for this command (a name, the start of one, or an id), instead of the selected one.
    #[arg(long, global = true, value_name = "VAULT")]
    pub vault: Option<String>,

    /// The master password, for scripts. Visible to other users in `ps` on most systems: prefer
    /// --master-password-stdin or BRAMBLE_MASTER_PASSWORD.
    #[arg(
        long,
        global = true,
        value_name = "PASSWORD",
        env = "BRAMBLE_MASTER_PASSWORD",
        hide_env_values = true
    )]
    pub master_password: Option<String>,

    /// Read the master password from the first line of standard input.
    #[arg(long, global = true, conflicts_with = "master_password")]
    pub master_password_stdin: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Create a vault on this device (same as `vault create`)
    Init(CreateArgs),

    /// Create, list and remove vaults
    #[command(subcommand)]
    Vault(VaultCommand),

    /// Choose the vault later commands use (pick one in a terminal when left out)
    Select { vault: Option<String> },

    /// Unlock a vault: the one named, or the selected one
    Unlock { vault: Option<String> },

    /// Lock now
    Lock,

    /// Which vault is selected and whether it is unlocked
    Status,

    /// List entries
    #[command(visible_alias = "ls")]
    List {
        #[arg(long = "type", value_enum)]
        kind: Option<EntryType>,
    },

    /// Search entries by name, username, address, notes or #tag
    #[command(visible_alias = "find")]
    Search {
        query: String,
        #[arg(long = "type", value_enum)]
        kind: Option<EntryType>,
    },

    /// Print an entry's password, or another field
    #[command(visible_alias = "show")]
    Get {
        /// A name, the start of one, or an id (pick one in a terminal when left out)
        entry: Option<String>,
        /// username, url, notes, totp, a custom field's name, ...
        #[arg(long, short)]
        field: Option<String>,
        /// Every field
        #[arg(long, conflicts_with = "field")]
        full: bool,
    },

    /// Print an entry's current 2FA code
    Totp { entry: Option<String> },

    /// Add an entry
    #[command(visible_alias = "new")]
    Add(AddArgs),

    /// Change an entry's fields
    Edit {
        entry: Option<String>,
        /// field=value; repeat for more. A name that isn't one of the type's fields sets a custom field.
        #[arg(long = "set", value_name = "FIELD=VALUE", required = true)]
        set: Vec<String>,
    },

    /// Delete an entry
    #[command(visible_aliases = ["remove", "delete"])]
    Rm {
        entry: Option<String>,
        /// Don't ask
        #[arg(long, short)]
        yes: bool,
    },

    /// Generate a password or passphrase
    #[command(visible_alias = "gen")]
    Generate {
        #[arg(long, short)]
        length: Option<u32>,
        /// A passphrase of this many words instead
        #[arg(long, short, conflicts_with = "length")]
        words: Option<u32>,
        #[arg(long)]
        no_symbols: bool,
        /// Leave out characters that read alike (0/O, 1/l/I)
        #[arg(long)]
        avoid_ambiguous: bool,
    },

    /// Runs in the background, holding the open vault (started by the other commands)
    #[command(hide = true)]
    Agent,

    /// Checks this build: creates, saves, locks and reopens a vault in a temporary folder
    #[command(hide = true)]
    Selftest,
}

#[derive(Subcommand)]
pub enum VaultCommand {
    /// Create a vault, or one from a backup file
    Create(CreateArgs),
    /// List the vaults on this device
    #[command(visible_alias = "ls")]
    List,
    /// Remove a vault from this device (other devices keep it)
    #[command(visible_alias = "rm")]
    Remove {
        vault: Option<String>,
        /// Don't ask for the vault's name
        #[arg(long, short)]
        yes: bool,
    },
}

#[derive(Args)]
pub struct CreateArgs {
    /// The vault's name
    #[arg(long)]
    pub name: Option<String>,
    /// Create it from this backup, opened with the master password it was backed up with
    #[arg(long, value_name = "FILE")]
    pub backup_file: Option<PathBuf>,
}

#[derive(Args)]
pub struct AddArgs {
    #[arg(value_enum)]
    pub kind: AddType,
    pub name: String,
    #[arg(long, short)]
    pub username: Option<String>,
    /// Repeat for more than one
    #[arg(long)]
    pub url: Vec<String>,
    /// Visible to other users in `ps`; leave it out to be asked, or use --generate
    #[arg(long, short)]
    pub password: Option<String>,
    /// Generate the password
    #[arg(long, short, conflicts_with = "password")]
    pub generate: bool,
    #[arg(long)]
    pub notes: Option<String>,
    /// A 2FA key or otpauth:// address
    #[arg(long)]
    pub totp: Option<String>,
    /// Repeat for more than one
    #[arg(long)]
    pub tag: Vec<String>,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum EntryType {
    Login,
    Card,
    Note,
    SshKey,
    Identity,
}

impl EntryType {
    fn name(self) -> &'static str {
        match self {
            EntryType::Login => "login",
            EntryType::Card => "card",
            EntryType::Note => "note",
            EntryType::SshKey => "ssh-key",
            EntryType::Identity => "identity",
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
pub enum AddType {
    Login,
    Note,
}

/// What the client sends for a command other than `agent` and `selftest`.
pub fn request(command: Command) -> Result<(String, Value, Vec<PathBuf>), String> {
    let none = json!({});
    Ok(match command {
        Command::Init(args) | Command::Vault(VaultCommand::Create(args)) => {
            let backup = match args.backup_file {
                Some(path) => Some(
                    std::path::absolute(&path).map_err(|e| format!("{}: {e}", path.display()))?,
                ),
                None => None,
            };
            let grants = backup.iter().cloned().collect();
            (
                "vault.create".into(),
                json!({ "name": args.name, "backupFile": backup }),
                grants,
            )
        }
        Command::Vault(VaultCommand::List) => ("vault.list".into(), none, vec![]),
        Command::Vault(VaultCommand::Remove { vault, yes }) => (
            "vault.remove".into(),
            json!({ "vault": vault, "yes": yes }),
            vec![],
        ),
        Command::Select { vault } => ("select".into(), json!({ "vault": vault }), vec![]),
        Command::Unlock { vault } => ("unlock".into(), json!({ "vault": vault }), vec![]),
        Command::Lock => ("lock".into(), none, vec![]),
        Command::Status => ("status".into(), none, vec![]),
        Command::List { kind } => (
            "list".into(),
            json!({ "type": kind.map(EntryType::name) }),
            vec![],
        ),
        Command::Search { query, kind } => (
            "search".into(),
            json!({ "query": query, "type": kind.map(EntryType::name) }),
            vec![],
        ),
        Command::Get { entry, field, full } => (
            "get".into(),
            json!({ "entry": entry, "field": field, "full": full }),
            vec![],
        ),
        Command::Totp { entry } => ("totp".into(), json!({ "entry": entry }), vec![]),
        Command::Add(a) => (
            "add".into(),
            json!({
                "type": match a.kind { AddType::Login => "login", AddType::Note => "note" },
                "name": a.name,
                "username": a.username,
                "urls": a.url,
                "password": a.password,
                "generate": a.generate,
                "notes": a.notes,
                "totp": a.totp,
                "tags": a.tag,
            }),
            vec![],
        ),
        Command::Edit { entry, set } => {
            ("edit".into(), json!({ "entry": entry, "set": set }), vec![])
        }
        Command::Rm { entry, yes } => ("rm".into(), json!({ "entry": entry, "yes": yes }), vec![]),
        Command::Generate {
            length,
            words,
            no_symbols,
            avoid_ambiguous,
        } => (
            "generate".into(),
            json!({
                "length": length,
                "words": words,
                "symbols": if no_symbols { Some(false) } else { None },
                "avoidAmbiguous": avoid_ambiguous.then_some(true),
            }),
            vec![],
        ),
        Command::Agent | Command::Selftest => return Err("not a request".into()),
    })
}

/// Drops null fields: the TypeScript side's argument schemas read a missing field as absent, and a
/// null as a wrong type.
pub fn without_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| (k, without_nulls(v)))
                .collect(),
        ),
        other => other,
    }
}

/// Builds the request for a parsed command line.
pub fn to_request(
    command: Command,
    vault: Option<String>,
    password: Option<String>,
    interactive: bool,
    json: bool,
) -> Result<Request, String> {
    let (command, args, grants) = request(command)?;
    Ok(Request {
        command,
        args: without_nulls(args),
        interactive,
        vault,
        password,
        grants,
        // As `vp` does: a picker only for a person at a terminal, never for `--json`.
        pickers: interactive && !json,
    })
}
