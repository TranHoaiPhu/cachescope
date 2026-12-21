use std::env;
use std::io::{self, IsTerminal, Write};

use crate::analyzer::{analyze_sessions, DEFAULT_NOISE_FLOOR_TOKENS, LONG_TTL_MS, SHORT_TTL_MS};
use crate::format::format_report;
use crate::mcp::start_mcp_server;
use crate::parsers::{discover_session_files, parse_discovered_file};
use crate::time::{now_epoch_ms, parse_since};
use crate::types::{AuditOptions, ParsedSession};

pub const VERSION: &str = "0.2.0";

const HELP_TEXT: &str = "cachescope v0.2.0
Prompt cache forensics, waste attribution, and 5m vs 1h TTL break-even analysis
for Claude Code, Pi, and OpenAI Codex CLI sessions.

Usage:
  cachescope [paths...] [options]

Options:
  --source <claude-code|pi|codex|all>  Session source to scan (default: all)
  --since <duration|date>              Only scan files modified since (e.g. 24h, 7d, 30d, 2026-11-01)
  --project <substring>                Filter sessions by project name
  --top <n>                            Number of top projects/misses to display (default: 5)
  --ttl <5m|1h>                        Default assumed cache TTL (default: 5m)
  --noise-floor <tokens>               Ignore misses <= tokens (default: 1024)
  --max-waste <usd>                    Exit with code 2 if total cache waste exceeds USD
  --json                               Emit full report as JSON
  --mcp                                Run as a stdio MCP server
  --no-color                           Disable ANSI colors
  -v, --version                        Print version
  -h, --help                           Show this help

Examples:
  cachescope
  cachescope --source claude-code --since 7d
  cachescope --source codex --since 30d
  cachescope --source pi --json
  cachescope --mcp";

#[derive(Debug, Clone)]
pub struct CliArgs {
    pub source: String,
    pub since_ms: Option<f64>,
    pub project: Option<String>,
    pub paths: Vec<String>,
    pub top: usize,
    pub ttl_ms: f64,
    pub noise_floor: f64,
    pub json: bool,
    pub mcp: bool,
    pub no_color: bool,
    pub max_waste: Option<f64>,
    pub help: bool,
    pub version: bool,
}

pub fn parse_cli_args(argv: &[String], now_ms: f64) -> Result<CliArgs, String> {
    let mut args = CliArgs {
        source: "all".to_string(),
        since_ms: None,
        project: None,
        paths: Vec::new(),
        top: 5,
        ttl_ms: SHORT_TTL_MS,
        noise_floor: DEFAULT_NOISE_FLOOR_TOKENS,
        json: false,
        mcp: false,
        no_color: false,
        max_waste: None,
        help: false,
        version: false,
    };

    let mut i = 0;
    while i < argv.len() {
        let token = argv[i].as_str();
        match token {
            "-h" | "--help" => args.help = true,
            "-v" | "--version" => args.version = true,
            "--json" => args.json = true,
            "--mcp" => args.mcp = true,
            "--no-color" => args.no_color = true,
            "--source" => {
                i += 1;
                let val = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                if !matches!(val, "claude-code" | "pi" | "codex" | "all") {
                    return Err(format!("Invalid --source value: {val}"));
                }
                args.source = val.to_string();
            }
            "--since" => {
                i += 1;
                let val = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                if val.is_empty() {
                    return Err("--since requires a value".to_string());
                }
                args.since_ms = Some(parse_since(val, now_ms)?);
            }
            "--project" => {
                i += 1;
                let val = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                if val.is_empty() {
                    return Err("--project requires a value".to_string());
                }
                args.project = Some(val.to_string());
            }
            "--top" => {
                i += 1;
                let raw = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                let val: usize = raw
                    .parse()
                    .map_err(|_| "--top must be a positive integer".to_string())?;
                if val < 1 {
                    return Err("--top must be a positive integer".to_string());
                }
                args.top = val;
            }
            "--ttl" => {
                i += 1;
                let val = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                match val {
                    "5m" => args.ttl_ms = SHORT_TTL_MS,
                    "1h" => args.ttl_ms = LONG_TTL_MS,
                    _ => return Err(format!("Invalid --ttl value: {val} (expected 5m or 1h)")),
                }
            }
            "--noise-floor" => {
                i += 1;
                let raw = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                let val: i64 = raw
                    .parse()
                    .map_err(|_| "--noise-floor must be a non-negative integer".to_string())?;
                if val < 0 {
                    return Err("--noise-floor must be a non-negative integer".to_string());
                }
                args.noise_floor = val as f64;
            }
            "--max-waste" => {
                i += 1;
                let raw = argv.get(i).map(|s| s.as_str()).unwrap_or("");
                let val: f64 = raw
                    .parse()
                    .map_err(|_| "--max-waste must be a non-negative number".to_string())?;
                if !val.is_finite() || val < 0.0 {
                    return Err("--max-waste must be a non-negative number".to_string());
                }
                args.max_waste = Some(val);
            }
            _ if token.starts_with('-') => {
                return Err(format!("Unknown option: {token}"));
            }
            _ => {
                args.paths.push(token.to_string());
            }
        }
        i += 1;
    }

    Ok(args)
}

pub fn run_cli_with_io<O: Write, E: Write>(
    argv: &[String],
    stdout: &mut O,
    stderr: &mut E,
    is_tty: bool,
) -> i32 {
    let args = match parse_cli_args(argv, now_epoch_ms()) {
        Ok(a) => a,
        Err(err) => {
            let _ = writeln!(stderr, "cachescope: {err}");
            return 1;
        }
    };

    if args.help {
        let _ = writeln!(stdout, "{HELP_TEXT}");
        return 0;
    }
    if args.version {
        let _ = writeln!(stdout, "{VERSION}");
        return 0;
    }
    if args.mcp {
        start_mcp_server();
        return 0;
    }

    let discovered = discover_session_files(&args.source, &args.paths, args.since_ms, None);
    let project_needle = args.project.as_ref().map(|p| p.to_ascii_lowercase());
    let mut sessions: Vec<ParsedSession> = Vec::new();
    for file in &discovered {
        let Some(parsed) = parse_discovered_file(file) else {
            continue;
        };
        if let Some(ref needle) = project_needle {
            if !parsed.project.to_ascii_lowercase().contains(needle) {
                continue;
            }
        }
        sessions.push(parsed);
    }

    let report = analyze_sessions(
        &sessions,
        AuditOptions {
            noise_floor_tokens: args.noise_floor,
            default_ttl_ms: args.ttl_ms,
            top_limit: args.top,
        },
        discovered.len(),
    );

    if args.json {
        match serde_json::to_string_pretty(&report) {
            Ok(text) => {
                let _ = writeln!(stdout, "{text}");
            }
            Err(err) => {
                let _ = writeln!(stderr, "cachescope: {err}");
                return 1;
            }
        }
    } else {
        let no_color_env = env::var_os("NO_COLOR")
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        let color = !args.no_color && !no_color_env && is_tty;
        let _ = writeln!(stdout, "{}", format_report(&report, color, args.top));
    }

    if let Some(max_waste) = args.max_waste {
        if report.total_wasted_cost > max_waste {
            return 2;
        }
    }
    0
}

pub fn run_cli(argv: &[String]) -> i32 {
    let is_tty = io::stdout().is_terminal();
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    run_cli_with_io(argv, &mut stdout, &mut stderr, is_tty)
}
