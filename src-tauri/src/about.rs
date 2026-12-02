//! What About shows that only the engine knows: the exe's size, the folders
//! Lastshot keeps things in, the Windows version, and the edition.

use serde_json::json;

/// "Windows 11 Pro 24H2 (build 26100)" read from the registry, no admin.
#[cfg(windows)]
fn os_text() -> String {
    use std::os::windows::process::CommandExt;
    let get = |name: &str| -> String {
        std::process::Command::new("reg")
            .args(["query", r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "/v", name])
            .creation_flags(0x0800_0000)
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|t| t.lines().find(|l| l.contains(name)).map(|l| l.split("REG_SZ").nth(1).unwrap_or("").trim().to_string()))
            .unwrap_or_default()
    };
    let (name, ver, build) = (get("ProductName"), get("DisplayVersion"), get("CurrentBuildNumber"));
    // Windows 11 still says "Windows 10" in ProductName; the build number tells.
    let name = if build.parse::<u32>().unwrap_or(0) >= 22000 { name.replace("Windows 10", "Windows 11") } else { name };
    format!("{name} {ver} (build {build})").trim().to_string()
}

#[cfg(not(windows))]
fn os_text() -> String {
    std::env::consts::OS.to_string()
}

/// Sizes, folders and system text for About. Paths are shown only when the
/// user opens them; "Copy system info" leaves them out unless asked.
#[tauri::command]
pub async fn about_info(app: tauri::AppHandle) -> serde_json::Value {
    use tauri::Manager;
    let exe = std::env::current_exe().ok();
    let size = exe.as_ref().and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len()).unwrap_or(0);
    let clips = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().output_dir.clone()).unwrap_or_default();
    let os = tauri::async_runtime::spawn_blocking(os_text).await.unwrap_or_default();
    json!({
        "exeBytes": size,
        "exePath": exe.map(|p| p.display().to_string()).unwrap_or_default(),
        "dataDir": crate::paths::app_data_dir().display().to_string(),
        "clipsDir": clips,
        "os": os,
        "edition": if cfg!(feature = "pro") { "Plus" } else { "Lite (free)" },
        "arch": std::env::consts::ARCH,
    })
}

/// Opens Lastshot's data folder (settings, the log, caches) in Explorer.
#[tauri::command]
pub fn open_data_folder() -> Result<(), String> {
    let d = crate::paths::app_data_dir();
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe").arg(&d).creation_flags(0x0800_0000).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}
