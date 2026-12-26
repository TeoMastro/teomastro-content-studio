use super::*;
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
    Err(format!("Install {name} and restart teomastro content studio."))
}
// API keys and provider overrides in the environment would move billing off
// the subscription. Drop them for the child only, so the CLI falls back to its
// own login, which `status` then verifies.
fn assistant_cmd(exe: &Path, codex: bool) -> Command {
    let keys: &[&str] = if codex {
        &["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]
    } else {
        &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
        ]
    };
    let mut c = cmd(exe);
    for k in keys {
        c.env_remove(k);
    }
    c
}
fn status(exe: &Path, codex: bool, dir: &Path) -> Res<String> {
    let mut c = assistant_cmd(exe, codex);
    c.current_dir(dir);
    if codex {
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
        return Ok("Sign in from your terminal, then check again.".into());
    }
    let ready = if codex {
        let text = format!(
            "{} {}",
            String::from_utf8_lossy(&o.stdout),
            String::from_utf8_lossy(&o.stderr)
        )
        .to_lowercase();
        chatgpt_login(&text)
    } else {
        let info: Value = serde_json::from_slice(&o.stdout).map_err(err)?;
        info["loggedIn"] == true
            && info["authMethod"] == "claude.ai"
            && info["subscriptionType"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
    };
    Ok(if ready {
        "Ready"
    } else {
        "Subscription login not verified. API billing is disabled."
    }
    .into())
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
pub fn handle(action: &str, arg: Value) -> Res<Value> {
    let codex = match arg["provider"].as_str() {
        Some("codex") => true,
        Some("claude") => false,
        _ => return Err("Choose an assistant".into()),
    };
    let exe = cli(codex)?;
    let tmp = tempfile::tempdir().map_err(err)?;
    let state = status(&exe, codex, tmp.path())?;
    if action == "status" {
        return Ok(json!(state));
    }
    if state != "Ready" {
        return Err(state);
    }
    let schema=json!({"type":"object","additionalProperties":false,"required":["message","edits"],"properties":{
 "message":{"type":"string"},"edits":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["start","end","reason"],"properties":{"start":{"type":"integer"},"end":{"type":"integer"},"reason":{"type":"string"}}}}}}).to_string();
    let prompt = format!(
        "{}\n\nInput JSON\n{}",
        include_str!("../skills/splice-dialogue/SKILL.md"),
        arg["context"]
    );
    let mut c = assistant_cmd(&exe, codex);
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
            "Assistant stopped. Check login, CLI version, connection and usage limits.".into()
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
