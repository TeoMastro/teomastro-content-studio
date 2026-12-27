//! Project folders. Each one holds a recording and everything made from it:
//! project.teomastro, recordings/, exports/ and captions/.
use crate::dialogs::pick;
use crate::media::source_list;
use crate::process::{cmd, err, Res};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

pub const ACTIONS: [&str; 6] = [
    "projects",
    "projectsRoot",
    "newProject",
    "reopen",
    "saveProject",
    "showFolder",
];
const FILE: &str = "project.teomastro";
// Folders created or opened by the user in this session. The page can only
// name one of these, so a downloaded project cannot choose where files go.
static OPENED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);
static SAVING: Mutex<()> = Mutex::new(());

fn trust(folder: &Path) {
    OPENED
        .lock()
        .unwrap()
        .get_or_insert_with(HashSet::new)
        .insert(folder.to_owned());
}
pub fn trusted(folder: &str) -> Res<PathBuf> {
    let path = PathBuf::from(folder);
    if OPENED
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|set| set.contains(&path))
    {
        Ok(path)
    } else {
        Err("Open the project folder again".into())
    }
}
/// A project file inside its own folder brings the folder with it.
pub fn adopt(file: &Path) -> Option<PathBuf> {
    if !file.file_name()?.eq_ignore_ascii_case(FILE) {
        return None;
    }
    let folder = file.canonicalize().ok()?.parent()?.to_owned();
    // canonicalize adds a \\?\ prefix that Explorer does not accept.
    let folder = match folder.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC\\") => PathBuf::from(plain),
        _ => folder,
    };
    trust(&folder);
    Some(folder)
}
pub fn recordings(folder: &Path) -> Vec<PathBuf> {
    fs::read_dir(folder.join("recordings"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect()
}
/// Turn a title into a folder name that Windows and Linux both accept.
pub fn clean(title: &str) -> String {
    let name: String = title
        .chars()
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = name.chars().take(80).collect();
    short.trim_matches(|c| c == '.' || c == ' ').to_owned()
}
pub fn create(root: &Path, title: &str) -> Res<PathBuf> {
    let name = clean(title);
    if name.is_empty() {
        return Err("Give the project a name".into());
    }
    fs::create_dir_all(root).map_err(|e| format!("Cannot use {}. {e}", root.display()))?;
    for n in 1..1000 {
        let folder = root.join(if n == 1 {
            name.clone()
        } else {
            format!("{name} {n}")
        });
        match fs::create_dir(&folder) {
            Ok(()) => {
                fs::create_dir(folder.join("recordings")).map_err(err)?;
                save(&folder, &json!({"version":1,"media":null}))?;
                trust(&folder);
                return Ok(folder);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Cannot create {}. {e}", folder.display())),
        }
    }
    Err("Choose another project name".into())
}
pub fn save(folder: &Path, project: &Value) -> Res<()> {
    let _one = SAVING.lock().unwrap();
    let mut out = tempfile::NamedTempFile::new_in(folder).map_err(err)?;
    serde_json::to_writer(&mut out, project).map_err(err)?;
    out.persist(folder.join(FILE)).map_err(err)?;
    Ok(())
}
/// A new file in one of the project's output folders. Never replaces one.
pub fn output(folder: &Path, kind: &str, ext: &str) -> Res<PathBuf> {
    let dir = folder.join(kind);
    fs::create_dir_all(&dir).map_err(err)?;
    let name = folder
        .file_name()
        .ok_or("Invalid folder")?
        .to_string_lossy();
    (1..10000)
        .map(|n| {
            dir.join(if n == 1 {
                format!("{name}.{ext}")
            } else {
                format!("{name} {n}.{ext}")
            })
        })
        .find(|p| !p.exists())
        .ok_or("Too many files in this folder".into())
}
pub fn read_project(path: &Path) -> Res<Value> {
    let data = fs::read(path).map_err(err)?;
    serde_json::from_slice(&data).map_err(err)
}
pub fn startup_project(path: Option<PathBuf>) -> Res<Value> {
    match path {
        Some(p)
            if p.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("teomastro")) =>
        {
            read_project(&p)
        }
        _ => Ok(Value::Null),
    }
}
fn settings() -> Option<PathBuf> {
    Some(source_list()?.with_file_name("settings.local.json"))
}
fn root(app: &tauri::AppHandle) -> Res<PathBuf> {
    let chosen = settings()
        .and_then(|p| fs::read(p).ok())
        .and_then(|d| serde_json::from_slice::<Value>(&d).ok())
        .and_then(|v| v["projects"].as_str().map(PathBuf::from));
    match chosen {
        Some(path) => Ok(path),
        None => Ok(app
            .path()
            .video_dir()
            .map_err(err)?
            .join("teomastro content studio")),
    }
}
pub fn handle(app: &tauri::AppHandle, action: &str, mut arg: Value) -> Res<Value> {
    match action {
        "projects" => Ok(json!(root(app)?)),
        "projectsRoot" => {
            let path = pick("folder")?;
            let file = settings().ok_or("Cannot save settings")?;
            fs::write(file, json!({ "projects": path }).to_string()).map_err(err)?;
            Ok(json!(path))
        }
        "newProject" => Ok(json!(create(
            &root(app)?,
            arg["name"].as_str().unwrap_or("")
        )?)),
        "reopen" => {
            let file = Path::new(arg["folder"].as_str().ok_or("Missing folder")?).join(FILE);
            let project = read_project(&file)
                .map_err(|why| format!("Cannot open {}. {why}", file.display()))?;
            Ok(json!({"project":project,"folder":adopt(&file)}))
        }
        "saveProject" => {
            let folder = trusted(arg["folder"].as_str().unwrap_or(""))?;
            save(&folder, &arg["project"].take())?;
            Ok(json!(true))
        }
        "showFolder" => {
            let folder = trusted(arg["folder"].as_str().unwrap_or(""))?;
            cmd(if cfg!(windows) {
                "explorer.exe"
            } else {
                "xdg-open"
            })
            .arg(folder)
            .spawn()
            .map_err(err)?;
            Ok(json!(true))
        }
        _ => Err("Unknown command".into()),
    }
}
