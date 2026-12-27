use crate::process::{cmd, err, run, Res};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
fn cli(codex: bool) -> Res<PathBuf> {
    let name = if codex { "codex" } else { "claude" };
    let mut dirs =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect::<Vec<_>>();
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        dirs.push(PathBuf::from(home).join(".local/bin"))
    }
    #[cfg(windows)]
    if let Some(roaming) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(roaming).join("npm"));
    }
    for dir in dirs.into_iter().filter(|d| d.is_absolute()) {
        let p = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        if p.is_file() {
            return Ok(p);
        }
        if cfg!(windows) && codex {
            let p=dir.join("node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe");
            if p.is_file() {
                return Ok(p);
            }
        }
    }
    Err(format!(
        "Install {name} and restart teomastro content studio."
    ))
}
// Each CLI can use the plan login already in the user's terminal or API
// billing. These are separate choices and never switch silently.
#[derive(Clone, Copy, PartialEq)]
enum Provider {
    CodexPlan,
    CodexApi,
    ClaudePlan,
    ClaudeApi,
}
impl Provider {
    fn parse(name: Option<&str>) -> Res<Self> {
        match name {
            Some("codex") => Ok(Self::CodexPlan),
            Some("codex-api") => Ok(Self::CodexApi),
            Some("claude") => Ok(Self::ClaudePlan),
            Some("claude-api") => Ok(Self::ClaudeApi),
            _ => Err("Choose an assistant".into()),
        }
    }
    fn codex(self) -> bool {
        matches!(self, Self::CodexPlan | Self::CodexApi)
    }
    // Credentials the child must not see, so it cannot bill another account.
    fn hidden_env(self) -> &'static [&'static str] {
        match self {
            Self::CodexPlan => &["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"],
            Self::CodexApi => &[],
            Self::ClaudePlan => &[
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX",
                "CLAUDE_CODE_USE_FOUNDRY",
            ],
            Self::ClaudeApi => &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
        }
    }
}
fn has_env(name: &str) -> bool {
    std::env::var(name).is_ok_and(|v| !v.trim().is_empty())
}
fn assistant_cmd(exe: &Path, provider: Provider) -> Command {
    let mut c = cmd(exe);
    for k in provider.hidden_env() {
        c.env_remove(k);
    }
    c
}
fn status(exe: &Path, provider: Provider, dir: &Path) -> Res<String> {
    // Codex reads this variable for a single run, without a saved login.
    if provider == Provider::CodexApi && has_env("CODEX_API_KEY") {
        return Ok("Ready".into());
    }
    let mut c = assistant_cmd(exe, provider);
    c.current_dir(dir);
    if provider.codex() {
        c.args(["login", "status"]);
    } else {
        c.args(["auth", "status"]);
    }
    // A CLI waiting on the network or a prompt must not leave the check
    // pending forever. Its output is a few lines, so the pipes cannot fill.
    let mut child = c
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(err)?;
    let start = Instant::now();
    while child.try_wait().map_err(err)?.is_none() {
        if start.elapsed().as_secs() > 30 {
            let _ = child.kill();
            let _ = child.wait();
            return Ok("Login check timed out. Check again.".into());
        }
        std::thread::sleep(Duration::from_millis(45));
    }
    let o = child.wait_with_output().map_err(err)?;
    if !o.status.success() {
        return Ok(if provider == Provider::ClaudeApi {
            "No Anthropic API key found. Follow the steps above, then check again."
        } else {
            "Sign in from your terminal, then check again."
        }
        .into());
    }
    if !provider.codex() {
        let info: Value = serde_json::from_slice(&o.stdout).map_err(err)?;
        return Ok(match provider {
            Provider::ClaudePlan if claude_plan(&info) => "Ready",
            Provider::ClaudePlan => "Claude Code is not signed in with a Claude plan. Sign in, or choose the API key option.",
            _ if claude_api(&info, has_env) => "Ready",
            _ => "Claude Code has no Anthropic API key. Follow the steps above, or choose the Claude plan option.",
        }
        .into());
    }
    let text = format!(
        "{} {}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
    .to_lowercase();
    Ok(match provider {
        Provider::CodexPlan if chatgpt_login(&text) => "Ready",
        Provider::CodexPlan => "Codex is not signed in with ChatGPT. Sign in, or choose the API key option.",
        _ if codex_api_login(&text) => "Ready",
        _ => "Codex is not signed in with an API key. Follow the steps above, or choose the ChatGPT option.",
    }
    .into())
}
fn claude_plan(info: &Value) -> bool {
    info["loggedIn"] == true
        && info["authMethod"] == "claude.ai"
        && info["subscriptionType"]
            .as_str()
            .is_some_and(|v| !v.is_empty())
}
// Requests skip the user's Claude settings files, but this status includes
// them. Accept a key or cloud provider only if the request will see it too.
// Otherwise the CLI could fall back to a claude.ai plan login.
fn claude_api(info: &Value, env: impl Fn(&str) -> bool) -> bool {
    info["loggedIn"] == true
        && match info["authMethod"].as_str() {
            Some("api_key") => match info["apiKeySource"].as_str() {
                Some("ANTHROPIC_API_KEY") => env("ANTHROPIC_API_KEY"),
                Some("apiKeyHelper") | None => false,
                Some(_) => true, // Saved by `claude auth login --console`.
            },
            Some("third_party") => [
                "CLAUDE_CODE_USE_BEDROCK",
                "CLAUDE_CODE_USE_VERTEX",
                "CLAUDE_CODE_USE_FOUNDRY",
            ]
            .into_iter()
            .any(env),
            _ => false,
        }
}
fn codex_api_login(text: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim();
        line.starts_with("logged in using an api key") || line.starts_with("api key configured")
    })
}
fn chatgpt_login(text: &str) -> bool {
    !text.contains("api key")
        && text.lines().any(|line| {
            let line = line.trim();
            ["logged in using chatgpt", "logged in with chatgpt"]
                .iter()
                .any(|prefix| {
                    line.strip_prefix(prefix).is_some_and(|tail| {
                        tail.is_empty() || tail.starts_with(' ') || tail.starts_with('.')
                    })
                })
        })
}
#[test]
fn detects_subscription_only() {
    assert!(chatgpt_login("  logged in using chatgpt\r\n"));
    assert!(chatgpt_login("logged in with chatgpt (plus)"));
    assert!(!chatgpt_login("not logged in using chatgpt"));
    assert!(!chatgpt_login("logged in using an api key"));
}
#[test]
fn api_billing_only_when_the_request_uses_it() {
    assert!(codex_api_login(
        "warning: x\nlogged in using an api key - sk-***"
    ));
    assert!(codex_api_login("api key configured - sk-***\n"));
    assert!(!codex_api_login("logged in using chatgpt"));
    assert!(!codex_api_login("not logged in"));
    let set = |_: &str| true;
    let unset = |_: &str| false;
    let key = |source: &str| json!({"loggedIn":true,"authMethod":"api_key","apiKeySource":source});
    assert!(claude_api(&key("ANTHROPIC_API_KEY"), set));
    // The key exists only in a settings file that requests do not load.
    assert!(!claude_api(&key("ANTHROPIC_API_KEY"), unset));
    assert!(!claude_api(&key("apiKeyHelper"), set));
    assert!(claude_api(&key("/login managed key"), unset));
    let cloud = json!({"loggedIn":true,"authMethod":"third_party"});
    assert!(claude_api(&cloud, set));
    assert!(!claude_api(&cloud, unset));
    for method in ["claude.ai", "oauth_token", "none"] {
        assert!(!claude_api(
            &json!({"loggedIn":true,"authMethod":method}),
            set
        ));
    }
    let plan = json!({"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"});
    assert!(claude_plan(&plan));
    assert!(!claude_api(&plan, set));
    assert!(!claude_plan(&key("ANTHROPIC_API_KEY")));
    // A plan choice must never see an API key from the environment.
    let provider = Provider::parse(Some("claude")).unwrap();
    assert!(!provider.codex() && provider.hidden_env().contains(&"ANTHROPIC_API_KEY"));
}
fn instructions(context: &Value) -> String {
    format!(
        "{}\n\nInput JSON\n{context}",
        include_str!("../skills/dialogue-editing/SKILL.md")
    )
}
// Copy and paste mode. The user carries the text to a chat app and back, so
// nothing here contacts a provider or touches a login.
pub fn manual(action: &str, arg: Value) -> Res<Value> {
    if action == "prompt" {
        return Ok(json!(format!(
            "{}\n\nReply with one JSON object and nothing else, in this form, with times in integer milliseconds. Use an empty edits array if nothing should change.\n{}",
            instructions(&arg["context"]),
            r#"{"message":"short summary","edits":[{"start":0,"end":0,"reason":"why"}]}"#
        )));
    }
    let text = arg["reply"].as_str().ok_or("Paste the reply first.")?;
    let result: Value = text
        .find('{')
        .zip(text.rfind('}'))
        .filter(|(a, b)| a < b)
        .and_then(|(a, b)| serde_json::from_str(&text[a..=b]).ok())
        .ok_or("No usable JSON in this reply. Copy the assistant's whole answer.")?;
    validate(&result, &arg["context"])
        .map_err(|why| format!("The reply does not fit this timeline. {why}."))?;
    Ok(result)
}
#[test]
fn manual_reply_is_validated() {
    let context = json!({"from":300,"to":900,"joins":[]});
    let prompt = manual("prompt", json!({"context":context})).unwrap();
    assert!(prompt.as_str().unwrap().contains("\"from\":300"));
    let reply = |text: &str| manual("reply", json!({"context":context,"reply":text}));
    let good = "Sure:\n```json\n{\"message\":\"ok\",\"edits\":[{\"start\":300,\"end\":500,\"reason\":\"Cut\"}]}\n```";
    assert_eq!(reply(good).unwrap()["edits"][0]["end"], 500);
    assert!(reply("I cannot help").is_err());
    assert!(reply("} {").is_err());
    assert!(reply(&good.replace("500", "5000")).is_err());
}
pub fn handle(action: &str, arg: Value) -> Res<Value> {
    let provider = Provider::parse(arg["provider"].as_str())?;
    let codex = provider.codex();
    let exe = cli(codex)?;
    let tmp = tempfile::tempdir().map_err(err)?;
    let state = status(&exe, provider, tmp.path())?;
    if action == "status" {
        return Ok(json!(state));
    }
    if state != "Ready" {
        return Err(state);
    }
    let schema=json!({"type":"object","additionalProperties":false,"required":["message","edits"],"properties":{
 "message":{"type":"string"},"edits":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["start","end","reason"],"properties":{"start":{"type":"integer"},"end":{"type":"integer"},"reason":{"type":"string"}}}}}}).to_string();
    let prompt = instructions(&arg["context"]);
    let mut c = assistant_cmd(&exe, provider);
    c.current_dir(tmp.path());
    let file = tmp.path().join("schema.json");
    if codex {
        fs::write(&file, schema).map_err(err)?;
        c.args([
            "exec",
            "--ignore-user-config",
            "--ephemeral",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--disable",
            "shell_tool",
            "--disable",
            "hooks",
            "--disable",
            "plugins",
            "--disable",
            "multi_agent",
            "--output-schema",
        ])
        .arg(file)
        .arg("-");
    } else {
        c.args([
            "-p",
            "--output-format",
            "json",
            "--json-schema",
            &schema,
            "--tools",
            "",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--setting-sources",
            "",
            "--disable-slash-commands",
        ]);
    }
    let output = run(&mut c, &prompt, 240).map_err(|why| {
        if why == "Cancelled." {
            why
        } else {
            "Assistant stopped. Check login, CLI version, connection, usage limits and API credit."
                .into()
        }
    })?;
    let data: Value = serde_json::from_slice(&output).map_err(|_| "Invalid assistant response")?;
    let result = if codex {
        &data
    } else {
        &data["structured_output"]
    };
    validate(result, &arg["context"])?;
    Ok(result.clone())
}
fn validate(result: &Value, ctx: &Value) -> Res<()> {
    result["message"].as_str().ok_or("Missing message")?;
    let edits = result["edits"].as_array().ok_or("Missing edits")?;
    let mut ranges = vec![];
    for e in edits {
        let a = e["start"].as_u64().ok_or("Missing start")?;
        let b = e["end"].as_u64().ok_or("Missing end")?;
        let restore = e["reason"]
            .as_str()
            .ok_or("Missing reason")?
            .starts_with("RESTORE");
        if b <= a
            || a < ctx["from"].as_u64().ok_or("Missing selection")?
            || a > ctx["to"].as_u64().ok_or("Missing selection")?
            || ranges.iter().any(|&(x, y)| a < y && b > x)
        {
            return Err("Conflicting or out-of-range suggestion".into());
        }
        if restore {
            if !ctx["joins"]
                .as_array()
                .ok_or("Missing joins")?
                .iter()
                .any(|j| j["at"] == a && b - a <= j["max"].as_u64().unwrap_or(0))
            {
                return Err("Invalid restore".into());
            }
        } else if b > ctx["to"].as_u64().unwrap() {
            return Err("Outside selection".into());
        }
        ranges.push((a, b));
    }
    Ok(())
}
#[test]
fn validate_assistant_output() {
    let ctx = json!({"from":300,"to":900,"joins":[{"at":450,"max":100}]});
    for (a, b, reason, valid) in [
        (300, 900, "Cut", true),
        (250, 500, "Cut", false),
        (450, 550, "RESTORE", true),
        (450, 570, "RESTORE", false),
        (600, 700, "RESTORE", false),
    ] {
        let response = json!({"message":"Review","edits":[{"start":a,"end":b,"reason":reason}]});
        assert_eq!(validate(&response, &ctx).is_ok(), valid);
    }
    assert!(validate(&json!({"message":"invalid"}), &ctx).is_err());
}
