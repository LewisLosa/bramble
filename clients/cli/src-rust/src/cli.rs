//! The command line: every command, its flags and short forms, and the request each one sends to
//! the agent. See docs/cli.md, "Commands (v1)".

use std::{ffi::OsString, path::PathBuf};

use clap::{
    builder::styling::{Ansi256Color, Color, RgbColor, Style, Styles},
    Args, CommandFactory, FromArgMatches, Parser, Subcommand, ValueEnum,
};
use serde_json::{json, Value};

use crate::{
    header::{self, Palette},
    protocol::Request,
};

#[derive(Parser)]
#[command(
    name = "bramble",
    version,
    about = "The password manager you own.",
    disable_help_subcommand = true
)]
pub struct Cli {
    /// Print the result as one JSON object, {"success": true, ...} or {"success": false, ...}
    #[arg(long, global = true)]
    pub json: bool,

    /// Use this vault (its number, name or id) instead of the selected one
    #[arg(long, global = true, value_name = "VAULT")]
    pub vault: Option<String>,

    /// For scripts; shows in `ps`, so prefer BRAMBLE_MASTER_PASSWORD or the option below
    #[arg(
        long,
        global = true,
        value_name = "PASSWORD",
        env = "BRAMBLE_MASTER_PASSWORD",
        hide_env = true
    )]
    pub master_password: Option<String>,

    /// Read the master password from the first line of standard input
    #[arg(long, global = true, conflicts_with = "master_password")]
    pub master_password_stdin: bool,

    /// Left out in a terminal, the command menu; otherwise this help.
    #[command(subcommand)]
    pub command: Option<Command>,
}

/// The commands as `--help` groups them and the command menu lists them, in that order.
pub const GROUPS: &[(&str, &[&str])] = &[
    (
        "Entries",
        &[
            "get", "totp", "search", "list", "add", "edit", "rm", "generate",
        ],
    ),
    (
        "Vaults",
        &[
            "vaults", "unlock", "lock", "status", "select", "init", "vault",
        ],
    ),
    ("Setup", &["config"]),
];

/// Old rose for headings, bold names, as `vp` styles its help; plain where colour is off.
fn styles(palette: Palette) -> Styles {
    let (r, g, b) = header::at(1.0);
    let rose = match palette {
        Palette::None => None,
        Palette::Ansi256 => Some(Color::Ansi256(Ansi256Color(header::ansi256((r, g, b))))),
        Palette::TrueColor => Some(Color::Rgb(RgbColor(r, g, b))),
    };
    let heading = Style::new().bold().fg_color(rose);
    Styles::styled()
        .header(heading)
        .usage(heading)
        .literal(Style::new().bold())
        .placeholder(Style::new())
}

/// `bramble --help`: the header, then the commands in their groups with their short forms beside
/// them, then the options, as `vp` lays out its own.
fn help_template(command: &clap::Command, styles: &Styles, palette: Palette) -> String {
    let (h, name) = (styles.get_header(), styles.get_literal());
    let mut out = format!(
        "{}\n\n{{usage-heading}} {{usage}}\n\n",
        header::banner(palette)
    );
    for (title, names) in GROUPS {
        out += &format!("{h}{title}:{h:#}\n");
        let rows: Vec<(String, String)> = names
            .iter()
            .map(|n| {
                let sub = command
                    .find_subcommand(n)
                    .unwrap_or_else(|| panic!("GROUPS names {n}, which isn't a command"));
                let names: Vec<&str> = std::iter::once(*n)
                    .chain(sub.get_visible_aliases())
                    .collect();
                let about = sub.get_about().map(|a| a.to_string()).unwrap_or_default();
                (names.join(", "), about)
            })
            .collect();
        let width = rows.iter().map(|(n, _)| n.len()).max().unwrap_or(0);
        for (names, about) in rows {
            let pad = " ".repeat(width - names.len());
            out += &format!("  {name}{names}{name:#}{pad}  {about}\n");
        }
        out += "\n";
    }
    out += &format!(
        "Run {name}bramble{name:#} on its own in a terminal to pick a command.\n\
         Run {name}bramble <COMMAND> --help{name:#} for a command's options.\n\n"
    );
    out + &format!("{h}Options:{h:#}\n{{options}}{{after-help}}")
}

/// The command line as clap reads it, with the styles and the help this terminal gets.
pub fn command() -> clap::Command {
    let palette = header::palette();
    let styles = styles(palette);
    let base = Cli::command().styles(styles.clone());
    let template = help_template(&base, &styles, palette);
    base.help_template(template)
}

pub fn parse_from<I, T>(args: I) -> Result<Cli, clap::Error>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let mut matches = command().try_get_matches_from(args)?;
    Cli::from_arg_matches_mut(&mut matches)
}

#[derive(Subcommand)]
pub enum Command {
    /// Create a vault on this device (same as `vault create`)
    Init(CreateArgs),

    /// List the vaults on this device, numbered
    Vaults,

    /// Create and remove vaults; on its own, lists them as `vaults` does
    Vault {
        #[command(subcommand)]
        command: Option<VaultCommand>,
    },

    /// Choose the vault later commands use
    Select {
        /// Its number from `bramble vaults`, its name, or its id
        vault: Option<String>,
    },

    /// Unlock a vault: the one named, or the selected one
    Unlock {
        /// Its number from `bramble vaults`, its name, or its id
        vault: Option<String>,
    },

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
        /// Asked for in a terminal when left out
        query: Option<String>,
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
        /// field=value; repeat for more. A name that isn't one of the type's fields sets a custom
        /// field. Left out in a terminal, you pick the field and type its value.
        #[arg(long = "set", value_name = "FIELD=VALUE")]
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

    /// Show or change this app's settings: `config`, `config idle-lock`, `config idle-lock 30`
    Config {
        /// A setting's name (idle-lock)
        key: Option<String>,
        /// Its new value
        value: Option<String>,
    },

    /// Runs in the background, holding the open vault (started by the other commands)
    #[command(hide = true)]
    Agent,

    /// Checks this build: creates, saves, locks and reopens a vault in a temporary folder
    #[command(hide = true)]
    Selftest,
}

#[derive(Subcommand)]
#[command(disable_help_subcommand = true)]
pub enum VaultCommand {
    /// Create a vault, or one from a backup file
    Create(CreateArgs),
    /// Remove a vault from this device (other devices keep it)
    #[command(visible_alias = "rm")]
    Remove {
        /// Its number from `bramble vaults`, its name, or its id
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
    /// Left out in a terminal, with the name, `add` asks for each field
    #[arg(value_enum)]
    pub kind: Option<AddType>,
    pub name: Option<String>,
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
        Command::Init(args)
        | Command::Vault {
            command: Some(VaultCommand::Create(args)),
        } => {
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
        Command::Vaults | Command::Vault { command: None } => ("vault.list".into(), none, vec![]),
        Command::Vault {
            command: Some(VaultCommand::Remove { vault, yes }),
        } => (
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
                "type": a.kind.map(|k| match k { AddType::Login => "login", AddType::Note => "note" }),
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
        Command::Config { key, value } => (
            "config".into(),
            json!({ "key": key, "value": value }),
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
