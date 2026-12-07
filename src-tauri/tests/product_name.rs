//! T14: the name every Windows surface shows for the exe is "Lastshot", never "Lastshot Instant
//! Replay" or another name: Discord's own detection, Task Manager (FileDescription) and the
//! file's ProductName come from tauri.conf.json productName (tauri-build), the window from "title".

fn conf() -> serde_json::Value {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

#[test]
fn product_name_is_lastshot() {
    let c = conf();
    assert_eq!(c["productName"], "Lastshot");
    for w in c["app"]["windows"].as_array().unwrap() {
        assert_eq!(w["title"], "Lastshot", "window {}", w["label"]);
    }
}

#[test]
fn nothing_overrides_the_file_description() {
    // tauri-build takes FileDescription from productName only when nothing appends its own resource.
    let b = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("build.rs")).unwrap();
    assert!(!b.contains("FileDescription") && !b.contains("append_rc_content") && !b.contains("ProductName"));
}

#[test]
fn tray_tooltips_start_with_lastshot() {
    let lib = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/lib.rs")).unwrap();
    assert!(lib.contains(".tooltip(\"Lastshot\")"), "the first tray tooltip is just Lastshot");
    assert!(lib.matches("\"Lastshot - ").count() >= 6, "every state tooltip names Lastshot");
}
