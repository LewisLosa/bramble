//! The command line: every command, its flags and short forms, and the request each one sends to
//! the agent. See docs/cli.md, "Commands (v1)".

use std::{ffi::OsString, path::PathBuf};

use clap::{
    builder::styling::{Ansi256Color, Color, RgbColor, Style, Styles},
    Args, CommandFactory, FromArgMatches, Parser, Subcommand, ValueEnum, ValueHint,
};
use serde_json::{json, Value};

use crate::{
    en,
    header::{self, Palette},
    i18n::{tr, tr_with},
    protocol::Request,
};

/// The options every command takes come after a command's own in its `--help`.
const SHARED: usize = 100;

#[derive(Parser)]
#[command(
    name = "bramble",
    version,
    about = "The password manager you own.",
    disable_help_subcommand = true
)]
pub struct Cli {
    /// Print the result as one JSON object, {"success": true, ...} or {"success": false, ...}
    #[arg(long, global = true, display_order = SHARED)]
    pub json: bool,

    /// Use this vault (its number, name or id) instead of the selected one
    #[arg(long, global = true, value_name = "VAULT", display_order = SHARED)]
    pub vault: Option<String>,

    /// For scripts; shows in `ps`, so prefer BRAMBLE_MASTER_PASSWORD or the option below
    #[arg(
        long,
        global = true,
        value_name = "PASSWORD",
        env = "BRAMBLE_MASTER_PASSWORD",
        hide_env = true,
        display_order = SHARED
    )]
    pub master_password: Option<String>,

    /// Read the master password from the first line of standard input
    #[arg(
        long,
        global = true,
        conflicts_with = "master_password",
        display_order = SHARED
    )]
    pub master_password_stdin: bool,

    /// Left out in a terminal, the command menu; otherwise this help.
    #[command(subcommand)]
    pub command: Option<Command>,
}

/// The commands as `--help` groups them and the command menu lists them, in that order.
pub const GROUPS: &[(&str, &[&str])] = &[
    (
        en!("Entries"),
        &[
            "get", "totp", "search", "list", "add", "edit", "rm", "generate",
        ],
    ),
    (
        en!("Vaults"),
        &[
            "vaults", "unlock", "lock", "status", "select", "init", "vault", "import", "export",
        ],
    ),
    (en!("Sync"), &["pair", "sync", "devices", "mailbox"]),
    (en!("Setup"), &["config", "completions"]),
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
        "{}\n\n{} {{usage}}\n\n",
        header::banner(palette),
        heading(styles, en!("Usage:"))
    );
    for (title, names) in GROUPS {
        out += &format!("{h}{}:{h:#}\n", tr(title));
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
    let literal = |text: &str| format!("{name}{text}{name:#}");
    out += &tr_with(
        "Run {bramble} on its own in a terminal to pick a command.",
        &[("bramble", &literal("bramble"))],
    );
    out += "\n";
    out += &tr_with(
        "Run {help} for a command's options.",
        &[("help", &literal("bramble <COMMAND> --help"))],
    );
    out += "\n\n";
    out + &format!(
        "{}\n{{options}}{{after-help}}",
        heading(styles, en!("Options:"))
    )
}

/// A heading in `--help`, in the terminal's language, styled as clap styles its own.
fn heading(styles: &Styles, english: &str) -> String {
    let h = styles.get_header();
    format!("{h}{}{h:#}", tr(english))
}

/// A command's own `--help`, laid out as clap lays it out, with the headings translated: clap's
/// own ("Usage:", "Options:") are English only.
fn command_template(command: &clap::Command, styles: &Styles) -> String {
    let mut out = format!(
        "{{before-help}}{{about-with-newline}}\n{} {{usage}}\n\n",
        heading(styles, en!("Usage:"))
    );
    if command.get_subcommands().any(|c| !c.is_hide_set()) {
        out += &format!("{}\n{{subcommands}}\n\n", heading(styles, en!("Commands:")));
    }
    if command.get_positionals().any(|a| !a.is_hide_set()) {
        out += &format!(
            "{}\n{{positionals}}\n\n",
            heading(styles, en!("Arguments:"))
        );
    }
    // Every command has --help, so this section is never empty.
    out + &format!(
        "{}\n{{options}}{{after-help}}",
        heading(styles, en!("Options:"))
    )
}

/// Each command's and argument's help in the terminal's language: the doc comments are the English,
/// and the key (src/i18n.rs). Before clap builds the command, so a global flag's copies in every
/// subcommand carry its translation.
fn localized(mut command: clap::Command, styles: &Styles, root: bool) -> clap::Command {
    if let Some(about) = command.get_about().map(|a| a.to_string()) {
        command = command.about(tr(&about).to_owned());
    }
    // `mut_arg` moves an argument to the end, and a positional's place is its index: pinned to
    // where it was, or `add login GitHub` would read GitHub as the type.
    let positions: Vec<String> = command
        .get_positionals()
        .map(|a| a.get_id().to_string())
        .collect();
    for (at, id) in positions.iter().enumerate() {
        command = command.mut_arg(id, |a| a.index(at + 1));
    }
    let helps: Vec<(String, String)> = command
        .get_arguments()
        .filter_map(|a| Some((a.get_id().to_string(), a.get_help()?.to_string())))
        .collect();
    for (id, help) in helps {
        let help = tr(&help).to_owned();
        command = command.mut_arg(id, |a| a.help(help));
    }
    if !root {
        let template = command_template(&command, styles);
        command = command.help_template(template);
    }
    let names: Vec<String> = command
        .get_subcommands()
        .map(|c| c.get_name().to_owned())
        .collect();
    for name in names {
        command = command.mut_subcommand(name, |sub| localized(sub, styles, false));
    }
    command
}

/// clap's own `--help` and `--version`, which exist once it has built the command, their text
/// in the terminal's language ("Print help", and its two forms where a command has a long help).
fn localized_flags(mut command: clap::Command) -> clap::Command {
    for id in ["help", "version"] {
        let Some(flag) = command.get_arguments().find(|a| a.get_id() == id) else {
            continue;
        };
        let help = flag.get_help().map(|h| tr(&h.to_string()).to_owned());
        let long = flag.get_long_help().map(|h| tr(&h.to_string()).to_owned());
        command = command.mut_arg(id, |a| {
            let a = match help {
                Some(help) => a.help(help),
                None => a,
            };
            match long {
                Some(long) => a.long_help(long),
                None => a,
            }
        });
    }
    let names: Vec<String> = command
        .get_subcommands()
        .map(|c| c.get_name().to_owned())
        .collect();
    for name in names {
        command = command.mut_subcommand(name, localized_flags);
    }
    command
}

/// The command line as clap reads it, with the styles and the help this terminal gets.
pub fn command() -> clap::Command {
    let palette = header::palette();
    let styles = styles(palette);
    let base = localized(Cli::command(), &styles, true).styles(styles.clone());
    let template = help_template(&base, &styles, palette);
    let mut built = base.help_template(template);
    built.build();
    localized_flags(built)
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

    /// Show an entry, or print one of its fields with --password, --username, --website, ...
    #[command(visible_alias = "show")]
    Get {
        /// A name, the start of one, or an id (pick one in a terminal when left out)
        entry: Option<String>,
        /// Print only the password
        #[arg(long, short, group = "one_field")]
        password: bool,
        /// Print only the username
        #[arg(long, short, group = "one_field")]
        username: bool,
        /// Print only the website, one per line when there are several
        #[arg(long, group = "one_field")]
        website: bool,
        /// Print only the current 2FA code
        #[arg(long, group = "one_field")]
        totp: bool,
        /// Print only the notes
        #[arg(long, group = "one_field")]
        notes: bool,
        /// Print only this field: a card's number, a custom field's name, ...
        #[arg(long, short, group = "one_field")]
        field: Option<String>,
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

    /// Add the entries from another password manager's export, or a Bramble or KeePass file
    Import(ImportArgs),

    /// Save the vault as a backup file, or as a KeePass database
    Export(ExportArgs),

    /// Show or change this app's settings: `config`, `config language`, `config idle-lock 30`
    Config {
        /// A setting's name (idle-lock, language)
        key: Option<String>,
        /// Its new value
        value: Option<String>,
    },

    /// Join a vault another device has, by the code it shows; --invite adds a device to this one
    Pair {
        /// The 16-digit code your other device shows
        code: Option<String>,
        /// `@ relay.example.org` after a short code: the relay it was made on
        #[arg(hide = true)]
        at: Vec<String>,
        /// Add another device to the open vault instead: it enters the code shown here
        #[arg(long, conflicts_with = "code")]
        invite: bool,
        /// The relay to pair over, when it isn't the default
        #[arg(long, value_name = "URL")]
        relay: Option<String>,
        /// What this device is called in the vault's list of devices
        #[arg(long, value_name = "NAME")]
        device_name: Option<String>,
        /// The joined vault's name on this device
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
    },

    /// Where the open vault's sync stands; --now syncs with every device again
    Sync {
        /// Sync with every device again, and wait a moment for one to answer
        #[arg(long)]
        now: bool,
    },

    /// The devices the open vault syncs with
    Devices,

    /// Sync through a mailbox, for devices that are rarely online together: `mailbox`, `mailbox account`, `mailbox off`
    Mailbox {
        #[command(subcommand)]
        command: Option<MailboxCommand>,
    },

    /// Print the script that completes `bramble` commands in a shell
    Completions {
        /// bash, zsh, fish, powershell or elvish; the one in $SHELL when left out
        #[arg(value_enum)]
        shell: Option<clap_complete::Shell>,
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

#[derive(Subcommand)]
#[command(disable_help_subcommand = true)]
pub enum MailboxCommand {
    /// Use the mailbox hosted by Bramble, with an account number piped in or typed unseen
    Account {
        /// Read from standard input, never from the command line
        #[arg(skip)]
        number: Option<String>,
    },
    /// Use a mailbox server of your own; its access token, if it has one, is piped in or asked for
    Server {
        /// The server's address, like https://mailbox.example.com
        url: Option<String>,
        #[arg(skip)]
        token: Option<String>,
    },
    /// Use the mailbox on this device
    On,
    /// Stop using the mailbox on this device; your other devices keep using it
    Off,
    /// Stop using the mailbox on every device
    Stop {
        /// Don't ask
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
    #[arg(long, value_name = "FILE", value_hint = ValueHint::FilePath)]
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
    /// The website; repeat for more than one
    #[arg(long, visible_alias = "website")]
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

#[derive(Args)]
pub struct ImportArgs {
    /// The export file. Asked for in a terminal when left out
    #[arg(value_hint = ValueHint::FilePath)]
    pub file: Option<PathBuf>,
    /// The app it came from; told by the file's name where it can be (.1pux, .kdbx, .bramble),
    /// picked from a list in a terminal otherwise
    #[arg(long, value_enum)]
    pub from: Option<ImportFrom>,
    /// A KeePass database's key file
    #[arg(long, value_name = "FILE", value_hint = ValueHint::FilePath)]
    pub key_file: Option<PathBuf>,
    /// The password a KeePass or Bramble file was saved with. Shows in `ps`: prefer being asked,
    /// or BRAMBLE_FILE_PASSWORD
    #[arg(
        long,
        value_name = "PASSWORD",
        env = "BRAMBLE_FILE_PASSWORD",
        hide_env_values = true
    )]
    pub file_password: Option<String>,
    /// Also add entries that look like ones already here (the same login in another shape),
    /// which are otherwise left out
    #[arg(long)]
    pub include_similar: bool,
}

#[derive(Args)]
pub struct ExportArgs {
    /// Where to save it. Asked for in a terminal when left out
    #[arg(value_hint = ValueHint::FilePath)]
    pub file: Option<PathBuf>,
    /// bramble: a backup, opened with the vault's master password (the default). kdbx: a
    /// KeePass database under a password chosen for it (the default for a .kdbx name)
    #[arg(long, value_enum)]
    pub format: Option<ExportFormat>,
    /// Replace the file if it exists
    #[arg(long, short)]
    pub force: bool,
    /// The KeePass file's password. Shows in `ps`: prefer being asked, or BRAMBLE_FILE_PASSWORD
    #[arg(
        long,
        value_name = "PASSWORD",
        env = "BRAMBLE_FILE_PASSWORD",
        hide_env_values = true
    )]
    pub file_password: Option<String>,
}

/// Where an import comes from: core's import providers (packages/core/src/import), by the names
/// people know them by.
#[derive(Clone, Copy, ValueEnum)]
pub enum ImportFrom {
    Bitwarden,
    #[value(name = "1password")]
    OnePassword,
    ProtonPass,
    Lastpass,
    Dashlane,
    Enpass,
    Roboform,
    Msecure,
    Aliasvault,
    #[value(help = tr("A KeePass database (.kdbx)").to_owned())]
    Keepass,
    #[value(help = tr("KeePass's XML export").to_owned())]
    KeepassXml,
    Apple,
    Google,
    Firefox,
    #[value(help = tr("A Bramble export or backup (.bramble)").to_owned())]
    Bramble,
}

impl ImportFrom {
    /// The TypeScript side's provider id.
    pub fn name(self) -> &'static str {
        match self {
            ImportFrom::Bitwarden => "bitwarden",
            ImportFrom::OnePassword => "onepassword",
            ImportFrom::ProtonPass => "protonpass",
            ImportFrom::Lastpass => "lastpass",
            ImportFrom::Dashlane => "dashlane",
            ImportFrom::Enpass => "enpass",
            ImportFrom::Roboform => "roboform",
            ImportFrom::Msecure => "msecure",
            ImportFrom::Aliasvault => "aliasvault",
            ImportFrom::Keepass => "keepass-kdbx",
            ImportFrom::KeepassXml => "keepass",
            ImportFrom::Apple => "apple",
            ImportFrom::Google => "google",
            ImportFrom::Firefox => "firefox",
            ImportFrom::Bramble => "bramble",
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
pub enum ExportFormat {
    Bramble,
    Kdbx,
}

impl ExportFormat {
    fn name(self) -> &'static str {
        match self {
            ExportFormat::Bramble => "bramble",
            ExportFormat::Kdbx => "kdbx",
        }
    }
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
/// The files a command may touch, by absolute path: the only ones its JavaScript can reach.
#[derive(Default)]
pub struct Files {
    pub reads: Vec<PathBuf>,
    /// Created or replaced: `export`'s file.
    pub writes: Vec<PathBuf>,
}

fn absolute(path: &std::path::Path) -> Result<PathBuf, String> {
    std::path::absolute(path).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn request(command: Command) -> Result<(String, Value, Files), String> {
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
            let reads = backup.iter().cloned().collect();
            (
                "vault.create".into(),
                json!({ "name": args.name, "backupFile": backup }),
                Files {
                    reads,
                    ..Files::default()
                },
            )
        }
        Command::Vaults | Command::Vault { command: None } => {
            ("vault.list".into(), none, Files::default())
        }
        Command::Vault {
            command: Some(VaultCommand::Remove { vault, yes }),
        } => (
            "vault.remove".into(),
            json!({ "vault": vault, "yes": yes }),
            Files::default(),
        ),
        Command::Select { vault } => ("select".into(), json!({ "vault": vault }), Files::default()),
        Command::Unlock { vault } => ("unlock".into(), json!({ "vault": vault }), Files::default()),
        Command::Lock => ("lock".into(), none, Files::default()),
        Command::Status => ("status".into(), none, Files::default()),
        Command::List { kind } => (
            "list".into(),
            json!({ "type": kind.map(EntryType::name) }),
            Files::default(),
        ),
        Command::Search { query, kind } => (
            "search".into(),
            json!({ "query": query, "type": kind.map(EntryType::name) }),
            Files::default(),
        ),
        Command::Get {
            entry,
            password,
            username,
            website,
            totp,
            notes,
            field,
        } => {
            let flagged = [
                (password, "password"),
                (username, "username"),
                (website, "urls"),
                (totp, "totp"),
                (notes, "notes"),
            ]
            .into_iter()
            .find_map(|(on, name)| on.then(|| name.to_string()));
            (
                "get".into(),
                json!({ "entry": entry, "field": field.or(flagged) }),
                Files::default(),
            )
        }
        Command::Totp { entry } => ("totp".into(), json!({ "entry": entry }), Files::default()),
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
            Files::default(),
        ),
        Command::Edit { entry, set } => (
            "edit".into(),
            json!({ "entry": entry, "set": set }),
            Files::default(),
        ),
        Command::Rm { entry, yes } => (
            "rm".into(),
            json!({ "entry": entry, "yes": yes }),
            Files::default(),
        ),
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
            Files::default(),
        ),
        Command::Config { key, value } => (
            "config".into(),
            json!({ "key": key, "value": value }),
            Files::default(),
        ),
        Command::Pair {
            code,
            at,
            invite,
            relay,
            device_name,
            name,
        } => {
            // `4821-0937-5562-1847 @ relay.example.org`, as the other device shows it.
            let named = match at.as_slice() {
                [] => None,
                [at, relay] if at == "@" => Some(relay.clone()),
                [one] if one.starts_with('@') && one.len() > 1 => Some(one[1..].to_string()),
                _ => {
                    return Err(tr_with(
                        "\"{given}\" isn't \"@ relay\" after the code",
                        &[("given", &at.join(" "))],
                    ))
                }
            };
            if named.is_some() && relay.is_some() {
                return Err("Name the relay once: after the code with @, or with --relay".into());
            }
            (
                "pair".into(),
                json!({
                    "code": code,
                    "invite": invite,
                    "relay": named.or(relay),
                    "deviceName": device_name,
                    "name": name,
                }),
                Files::default(),
            )
        }
        Command::Sync { now } => ("sync".into(), json!({ "now": now }), Files::default()),
        Command::Devices => ("devices".into(), json!({}), Files::default()),
        Command::Mailbox { command } => {
            let (name, args) = match command {
                None => ("mailbox", json!({})),
                Some(MailboxCommand::Account { number }) => {
                    ("mailbox.account", json!({ "number": number }))
                }
                Some(MailboxCommand::Server { url, token }) => {
                    ("mailbox.server", json!({ "url": url, "token": token }))
                }
                Some(MailboxCommand::On) => ("mailbox.on", json!({})),
                Some(MailboxCommand::Off) => ("mailbox.off", json!({})),
                Some(MailboxCommand::Stop { yes }) => ("mailbox.stop", json!({ "yes": yes })),
            };
            (name.into(), args, Files::default())
        }
        Command::Import(a) => {
            let file = absolute(a.file.as_deref().ok_or("no file named")?)?;
            let key = a.key_file.as_deref().map(absolute).transpose()?;
            let reads = std::iter::once(file.clone()).chain(key.clone()).collect();
            (
                "import".into(),
                json!({
                    "file": file,
                    "from": a.from.map(ImportFrom::name),
                    "keyFile": key,
                    "filePassword": a.file_password,
                    "similar": a.include_similar,
                }),
                Files {
                    reads,
                    ..Files::default()
                },
            )
        }
        Command::Export(a) => {
            let file = absolute(a.file.as_deref().ok_or("no file named")?)?;
            (
                "export".into(),
                json!({
                    "file": file,
                    "format": a.format.map(ExportFormat::name),
                    "force": a.force,
                    "filePassword": a.file_password,
                }),
                Files {
                    writes: vec![file],
                    ..Files::default()
                },
            )
        }
        Command::Agent | Command::Selftest | Command::Completions { .. } => {
            return Err("not a request".into())
        }
    })
}

/// A path as typed at a prompt, as a shell would take it: `~/` for home, and the quotes or
/// backslashes a terminal adds to a dragged-in file's path with spaces.
pub fn typed_path(typed: &str) -> PathBuf {
    let t = typed.trim();
    let unquoted = ['\'', '"']
        .iter()
        .find_map(|q| t.strip_prefix(*q).and_then(|r| r.strip_suffix(*q)))
        .map(str::to_string)
        .unwrap_or_else(|| t.replace("\\ ", " "));
    match unquoted.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME")
            .map_or(PathBuf::from(&unquoted), |h| PathBuf::from(h).join(rest)),
        None => PathBuf::from(unquoted),
    }
}

/// `import` and `export` name their file on the command line: the agent may touch only what the
/// request grants. Left out at a terminal it is asked for here, before the request goes, with
/// `ask`; otherwise it is an error that says what to pass.
pub fn with_file(
    command: Command,
    pickers: bool,
    ask: impl FnOnce(&str) -> Result<String, String>,
) -> Result<Command, String> {
    let (prompt, usage) = match &command {
        Command::Import(a) if a.file.is_none() => (tr("File to import:"), "bramble import <file>"),
        Command::Export(a) if a.file.is_none() => (tr("Save to:"), "bramble export <file>"),
        _ => return Ok(command),
    };
    if !pickers {
        return Err(tr_with("Name the file: `{usage}`.", &[("usage", usage)]));
    }
    let path = typed_path(&ask(prompt)?);
    if path.as_os_str().is_empty() {
        return Err(tr("No file was named.").into());
    }
    Ok(match command {
        Command::Import(mut a) => {
            a.file = Some(path);
            Command::Import(a)
        }
        Command::Export(mut a) => {
            a.file = Some(path);
            Command::Export(a)
        }
        other => other,
    })
}

/// Whether `command` takes a line from standard input when one is piped in: the mailbox's account
/// number, or its server's access token. A secret, so never an argument, which shells keep.
pub fn reads_stdin(command: &Command) -> bool {
    matches!(
        command,
        Command::Mailbox {
            command: Some(MailboxCommand::Account { .. } | MailboxCommand::Server { .. })
        }
    )
}

/// `command` with the line piped in to it.
pub fn with_piped(command: Command, line: String) -> Command {
    match command {
        Command::Mailbox {
            command: Some(MailboxCommand::Account { .. }),
        } => Command::Mailbox {
            command: Some(MailboxCommand::Account { number: Some(line) }),
        },
        Command::Mailbox {
            command: Some(MailboxCommand::Server { url, .. }),
        } => Command::Mailbox {
            command: Some(MailboxCommand::Server {
                url,
                // An empty line is no token.
                token: Some(line).filter(|t| !t.trim().is_empty()),
            }),
        },
        other => other,
    }
}

/// `bramble completions`: the script for `shell`, or for the one $SHELL names.
pub fn completions(
    shell: Option<clap_complete::Shell>,
    out: &mut dyn std::io::Write,
) -> Result<(), String> {
    let shell = shell
        .or_else(clap_complete::Shell::from_env)
        .ok_or_else(|| {
            tr("Name a shell: `bramble completions <bash|zsh|fish|powershell|elvish>`.").to_owned()
        })?;
    // Into memory first: clap_complete panics on a failed write, as when `| head` stops reading.
    let mut script = Vec::new();
    clap_complete::generate(shell, &mut shown(command()), "bramble", &mut script);
    match out.write_all(&script).and_then(|()| out.flush()) {
        Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// The command line without its hidden commands (`agent`, `selftest`), which clap_complete would
/// otherwise offer beside the rest.
fn shown(full: clap::Command) -> clap::Command {
    let subcommands: Vec<clap::Command> = full
        .get_subcommands()
        .filter(|c| !c.is_hide_set())
        .cloned()
        .collect();
    // Built, so its --help and --version (translated) are among them: none of clap's own besides.
    let args: Vec<clap::Arg> = full.get_arguments().cloned().collect();
    clap::Command::new("bramble")
        .version(env!("CARGO_PKG_VERSION"))
        .about(tr(header::TAGLINE).to_owned())
        .disable_help_flag(true)
        .disable_version_flag(true)
        .args(args)
        .subcommands(subcommands)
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
    let (command, args, files) = request(command)?;
    Ok(Request {
        command,
        args: without_nulls(args),
        interactive,
        vault,
        password,
        grants: files.reads,
        writes: files.writes,
        // As `vp` does: a picker only for a person at a terminal, never for `--json`.
        pickers: interactive && !json,
        program: crate::protocol::program_id(),
        locale: crate::i18n::request_tag(json),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completions_cover_the_commands_and_values_but_not_the_hidden_ones() {
        let script = |shell| {
            let mut out = Vec::new();
            completions(Some(shell), &mut out).unwrap();
            String::from_utf8(out).unwrap()
        };
        let zsh = script(clap_complete::Shell::Zsh);
        assert!(zsh.starts_with("#compdef bramble"));
        for word in [
            "import",
            "export",
            "vaults",
            "1password",
            "keepass-xml",
            "idle-lock",
        ] {
            assert!(zsh.contains(word), "{word}");
        }
        for hidden in ["selftest", "'agent:"] {
            assert!(!zsh.contains(hidden), "{hidden}");
        }
        assert!(script(clap_complete::Shell::Bash).contains("complete -F"));
        assert!(script(clap_complete::Shell::Fish).contains("complete -c bramble"));
    }

    #[test]
    fn get_shows_the_whole_entry_or_the_one_field_a_flag_names() {
        let args = |line: &[&str]| {
            let cli = parse_from(std::iter::once("bramble").chain(line.iter().copied())).unwrap();
            request(cli.command.unwrap()).unwrap().1
        };
        assert_eq!(args(&["get", "gh"])["entry"], "gh");
        assert!(args(&["get", "gh"])["field"].is_null());
        assert_eq!(args(&["get", "gh", "--password"])["field"], "password");
        assert_eq!(args(&["show", "gh", "-p"])["field"], "password");
        assert_eq!(args(&["get", "gh", "-u"])["field"], "username");
        assert_eq!(args(&["get", "gh", "--website"])["field"], "urls");
        assert_eq!(args(&["get", "gh", "--totp"])["field"], "totp");
        assert_eq!(args(&["get", "gh", "--notes"])["field"], "notes");
        assert_eq!(args(&["get", "gh", "-f", "PIN"])["field"], "PIN");
        assert!(parse_from(["bramble", "get", "gh", "--password", "--username"]).is_err());
        assert!(parse_from(["bramble", "get", "gh", "-p", "--field", "PIN"]).is_err());
        assert!(parse_from(["bramble", "get", "gh", "--full"]).is_err());
        assert_eq!(
            args(&[
                "add",
                "login",
                "gh",
                "--website",
                "a.example",
                "--url",
                "b.example"
            ])["urls"],
            json!(["a.example", "b.example"])
        );
    }

    #[test]
    fn pair_takes_the_relay_after_an_at_as_the_other_device_shows_it() {
        let args = |line: &[&str]| {
            let cli = parse_from(std::iter::once("bramble").chain(line.iter().copied())).unwrap();
            request(cli.command.unwrap())
        };
        let code = "4821-0937-5562-1847";
        let spaced = args(&["pair", code, "@", "relay.example.org"]).unwrap().1;
        assert_eq!(spaced["code"], code);
        assert_eq!(spaced["relay"], "relay.example.org");
        assert_eq!(
            args(&["pair", code, "@relay.example.org"]).unwrap().1["relay"],
            "relay.example.org"
        );
        assert_eq!(
            args(&["pair", code, "--relay", "ws://localhost:7400"])
                .unwrap()
                .1["relay"],
            "ws://localhost:7400"
        );
        assert!(args(&["pair", code, "@", "a", "--relay", "b"]).is_err());
        assert!(args(&["pair", code, "relay.example.org"]).is_err());
        assert_eq!(args(&["pair", "--invite"]).unwrap().1["invite"], true);
        assert!(parse_from(["bramble", "pair", code, "--invite"]).is_err());
        assert_eq!(args(&["sync", "--now"]).unwrap().1["now"], true);
        assert_eq!(args(&["devices"]).unwrap().0, "devices");
    }

    #[test]
    fn the_mailbox_takes_its_secrets_from_a_pipe_never_from_the_command_line() {
        let parsed = |line: &[&str]| {
            parse_from(std::iter::once("bramble").chain(line.iter().copied()))
                .unwrap()
                .command
                .unwrap()
        };
        // Neither takes the secret as an argument.
        assert!(parse_from(["bramble", "mailbox", "account", "1234"]).is_err());
        assert!(parse_from(["bramble", "mailbox", "server", "https://m.example", "tok"]).is_err());

        let account = parsed(&["mailbox", "account"]);
        assert!(reads_stdin(&account));
        let piped = request(with_piped(account, "1234 5678".into())).unwrap();
        assert_eq!(piped.0, "mailbox.account");
        assert_eq!(piped.1["number"], "1234 5678");

        let server = parsed(&["mailbox", "server", "https://m.example"]);
        assert!(reads_stdin(&server));
        let with_token = request(with_piped(server, "t".repeat(16))).unwrap().1;
        assert_eq!(with_token["url"], "https://m.example");
        assert_eq!(with_token["token"], "t".repeat(16));
        // An empty line is no token.
        let server = parsed(&["mailbox", "server", "https://m.example"]);
        assert_eq!(
            request(with_piped(server, "  ".into())).unwrap().1["token"],
            Value::Null
        );

        for line in [
            &["mailbox"][..],
            &["mailbox", "on"],
            &["mailbox", "off"],
            &["mailbox", "stop"],
        ] {
            assert!(!reads_stdin(&parsed(line)), "{line:?}");
        }
        assert_eq!(request(parsed(&["mailbox"])).unwrap().0, "mailbox");
        assert_eq!(
            request(parsed(&["mailbox", "stop", "--yes"])).unwrap().1["yes"],
            true
        );
    }

    #[test]
    fn a_typed_path_reads_as_a_shell_would() {
        let home = std::env::var("HOME").unwrap();
        assert_eq!(
            typed_path("  ~/Downloads/a.csv "),
            PathBuf::from(format!("{home}/Downloads/a.csv"))
        );
        assert_eq!(
            typed_path("'/tmp/my export.csv'"),
            PathBuf::from("/tmp/my export.csv")
        );
        assert_eq!(
            typed_path("\"/tmp/my export.csv\""),
            PathBuf::from("/tmp/my export.csv")
        );
        assert_eq!(
            typed_path("/tmp/my\\ export.csv"),
            PathBuf::from("/tmp/my export.csv")
        );
        assert_eq!(typed_path("plain.json"), PathBuf::from("plain.json"));
    }

    #[test]
    fn a_file_left_out_is_asked_for_at_a_terminal_and_named_otherwise() {
        let parse = |line: &[&str]| {
            parse_from(std::iter::once("bramble").chain(line.iter().copied()))
                .unwrap()
                .command
                .unwrap()
        };
        let asked = with_file(parse(&["import"]), true, |prompt| {
            assert_eq!(prompt, "File to import:");
            Ok("/tmp/bw.json".into())
        })
        .unwrap();
        let (_, args, files) = request(asked).unwrap();
        assert_eq!(args["file"], "/tmp/bw.json");
        assert_eq!(files.reads, [PathBuf::from("/tmp/bw.json")]);
        let err = with_file(parse(&["export"]), false, |_| unreachable!())
            .err()
            .unwrap();
        assert_eq!(err, "Name the file: `bramble export <file>`.");
        // Named already: nothing asked, and an export's file is granted for writing only.
        let named = with_file(parse(&["export", "/tmp/v.kdbx"]), true, |_| unreachable!()).unwrap();
        let (_, _, files) = request(named).unwrap();
        assert!(files.reads.is_empty() && files.writes == [PathBuf::from("/tmp/v.kdbx")]);
    }
}
