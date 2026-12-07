//! Send a clip straight to a Discord channel through a webhook the user
//! added in Settings › Sharing. WinHTTP only (no HTTP crate). The webhook
//! link holds a secret token: it is never logged.

use serde::Serialize;
use std::time::Duration;

/// Event with `{ key, sent, total }` while a file uploads.
pub const PROGRESS_EVENT: &str = "lastshot://discord-send-progress";

const NOT_A_WEBHOOK: &str = "That is not a Discord webhook link: copy it from Server Settings › Integrations › Webhooks";
const HOSTS: [&str; 4] = ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"];
/// Longest wait we accept from Discord before the one retry.
const MAX_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookInfo {
    pub name: String,
    pub channel_id: String,
    pub guild_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub message_url: Option<String>,
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    key: &'a str,
    sent: u64,
    total: u64,
}

/// Checks a webhook link and returns `(host, path)`: the lowercase host and
/// `/api[/vN]/webhooks/<id>/<token>`, plus `?thread_id=<digits>` when the link
/// names a forum thread (every other query part and the fragment are dropped,
/// a trailing slash too). The clean link is `https://{host}{path}`.
pub fn validate_webhook(url: &str) -> Result<(String, String), String> {
    let url = url.trim();
    if url.is_empty() {
        return Err("Paste the webhook link: copy it from Server Settings › Integrations › Webhooks".into());
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") {
        return Err("Use the link exactly as Discord gives it (it starts with https://)".into());
    }
    if !lower.starts_with("https://") {
        return Err(NOT_A_WEBHOOK.into());
    }
    let rest = &url["https://".len()..];
    let rest = rest.split('#').next().unwrap_or("");
    let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
    let thread = query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, v)| *k == "thread_id" && !v.is_empty() && v.len() <= 25 && v.bytes().all(|b| b.is_ascii_digit()))
        .map(|(_, v)| format!("?thread_id={v}"))
        .unwrap_or_default();
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let host = host.to_ascii_lowercase();
    let host = host.strip_suffix(":443").unwrap_or(&host).to_string();
    if !HOSTS.contains(&host.as_str()) {
        return Err(NOT_A_WEBHOOK.into());
    }
    let path = path.strip_suffix('/').unwrap_or(path);
    let segs: Vec<&str> = path.split('/').skip(1).collect();
    let segs: &[&str] = match segs.as_slice() {
        ["api", v, rest @ ..] if v.len() > 1 && v.starts_with('v') && v[1..].bytes().all(|b| b.is_ascii_digit()) => rest,
        ["api", rest @ ..] => rest,
        _ => return Err(NOT_A_WEBHOOK.into()),
    };
    match segs {
        ["webhooks", id, token] => {
            if id.is_empty() || id.len() > 25 || !id.bytes().all(|b| b.is_ascii_digit()) {
                return Err(NOT_A_WEBHOOK.into());
            }
            if token.is_empty() || token.len() > 200 || !token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
                return Err("This webhook link is cut short: copy it again with Copy Webhook URL in Discord".into());
            }
            Ok((host, format!("{path}{thread}")))
        }
        ["webhooks", ..] if segs.len() < 3 => Err("This webhook link is cut short: copy it again with Copy Webhook URL in Discord".into()),
        _ => Err(NOT_A_WEBHOOK.into()),
    }
}

/// The content type Discord gets for a file, from its extension.
pub fn content_type_for(file_name: &str) -> &'static str {
    let ext = file_name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "gif" => "image/gif",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        _ => "application/octet-stream",
    }
}

/// A file name safe inside a multipart header (no quotes, backslashes or
/// line breaks).
fn header_file_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c == '"' || c == '\\' || c.is_control() { '_' } else { c })
        .collect();
    let clean = clean.trim();
    if clean.is_empty() { "clip".to_string() } else { clean.to_string() }
}

/// The multipart body around the file: `(prefix, suffix)`. The prefix holds
/// the `payload_json` part and the `files[0]` part's header; the file bytes go
/// between the two.
pub fn multipart_parts(boundary: &str, file_name: &str, content_type: &str) -> (Vec<u8>, Vec<u8>) {
    let name = header_file_name(file_name);
    let prefix = format!(
        "--{boundary}\r\n\
         Content-Disposition: form-data; name=\"payload_json\"\r\n\
         Content-Type: application/json\r\n\
         \r\n\
         {{\"content\":\"\"}}\r\n\
         --{boundary}\r\n\
         Content-Disposition: form-data; name=\"files[0]\"; filename=\"{name}\"\r\n\
         Content-Type: {content_type}\r\n\
         \r\n"
    );
    let suffix = format!("\r\n--{boundary}--\r\n");
    (prefix.into_bytes(), suffix.into_bytes())
}

fn mb(bytes: u64) -> String {
    let m = bytes as f64 / (1024.0 * 1024.0);
    if m >= 10.0 { format!("{m:.0} MB") } else { format!("{m:.1} MB") }
}

fn too_big(bytes: Option<u64>) -> String {
    match bytes {
        Some(b) => format!("Too big for this channel ({}): pick a smaller limit in the Share menu", mb(b)),
        None => "Too big for this channel: pick a smaller limit in the Share menu".into(),
    }
}

fn discord_says(body: &str) -> Option<(String, i64)> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let msg = v.get("message")?.as_str()?.trim().to_string();
    let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
    (!msg.is_empty()).then_some((msg, code))
}

/// Plain words for a Discord answer that is not a success.
pub fn status_message(code: u32, body: &str) -> String {
    match code {
        413 => too_big(None),
        404 => "This webhook was deleted in Discord: add it again in Settings › Sharing".into(),
        401 => "This webhook link no longer works (it was reset in Discord): add it again in Settings › Sharing".into(),
        403 => "Discord does not allow this webhook to post there: check its channel in Server Settings › Integrations".into(),
        429 => "Discord asks to wait a moment before the next send: try again in a minute".into(),
        400 => match discord_says(body) {
            // 40005: "Request entity too large".
            Some((_, 40005)) => too_big(None),
            Some((m, _)) => format!("Discord did not take it: {m}"),
            None => "Discord did not take this file: try again, or share it another way".into(),
        },
        500..=599 => "Discord is having trouble right now: try again in a minute".into(),
        c => format!("Discord answered {c}: try again in a minute"),
    }
}

/// How long Discord asks to wait (Retry-After header or the body's
/// `retry_after`, in seconds), at most 30 s.
pub fn retry_after(header: Option<&str>, body: &str) -> Option<Duration> {
    let secs = header
        .and_then(|h| h.trim().parse::<f64>().ok())
        .or_else(|| serde_json::from_str::<serde_json::Value>(body).ok()?.get("retry_after")?.as_f64())?;
    if !secs.is_finite() || secs < 0.0 {
        return None;
    }
    Some(Duration::from_secs_f64(secs).min(MAX_WAIT))
}

fn str_field(v: &serde_json::Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string()
}

/// Learns the webhook's name, channel and server (and that it still exists).
pub fn check(url: &str) -> Result<WebhookInfo, String> {
    let (host, path) = validate_webhook(url)?;
    // Get Webhook takes no thread_id.
    let path = path.split('?').next().unwrap_or_default();
    let (status, _, body) = net::request("GET", &host, path, "", None, &|| false, &mut |_, _| {})?;
    log::info!("discord check: {status}");
    if !(200..300).contains(&status) {
        return Err(status_message(status, &body));
    }
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|_| "Discord sent an answer Lastshot can't read: try again".to_string())?;
    Ok(WebhookInfo { name: str_field(&v, "name"), channel_id: str_field(&v, "channel_id"), guild_id: str_field(&v, "guild_id") })
}

/// What the upload sends: the multipart prefix, the file, the suffix.
pub struct Body<'a> {
    pub prefix: &'a [u8],
    pub file: &'a std::path::Path,
    pub file_size: u64,
    pub suffix: &'a [u8],
}

pub const CANCELLED: &str = "Cancelled";

/// Keys of sends the user cancelled (set by `discord_webhook_cancel`, cleared
/// when that send ends).
fn cancels() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static C: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    C.get_or_init(Default::default)
}

fn is_cancelled(key: &str) -> bool {
    cancels().lock().map(|c| c.contains(key)).unwrap_or(false)
}

/// Writes prefix, the file in 64 KB chunks and suffix through `write`,
/// checking `cancelled` before every chunk.
pub fn write_body(
    b: &Body,
    f: &mut dyn std::io::Read,
    cancelled: &dyn Fn() -> bool,
    progress: &mut dyn FnMut(u64, u64),
    write: &mut dyn FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let total = b.prefix.len() as u64 + b.file_size + b.suffix.len() as u64;
    if cancelled() {
        return Err(CANCELLED.into());
    }
    write(b.prefix)?;
    let mut sent = b.prefix.len() as u64;
    progress(sent, total);
    let mut buf = vec![0u8; 64 * 1024];
    let mut left = b.file_size;
    while left > 0 {
        if cancelled() {
            return Err(CANCELLED.into());
        }
        let want = buf.len().min(left as usize);
        let n = f.read(&mut buf[..want]).map_err(|_| "Lastshot couldn't read this file to the end".to_string())?;
        if n == 0 {
            return Err("The file got shorter while sending: try again".into());
        }
        write(&buf[..n])?;
        left -= n as u64;
        sent += n as u64;
        progress(sent, total);
    }
    if cancelled() {
        return Err(CANCELLED.into());
    }
    write(b.suffix)?;
    progress(total, total);
    Ok(())
}

/// Uploads `path` to the webhook's channel. `progress(sent, total)`;
/// `discord_webhook_cancel(key)` stops it with Err("Cancelled").
pub fn send(url: &str, path: &str, key: &str, progress: &mut dyn FnMut(u64, u64)) -> Result<SendResult, String> {
    let out = send_inner(url, path, &|| is_cancelled(key), progress);
    if let Ok(mut c) = cancels().lock() {
        c.remove(key);
    }
    out
}

fn send_inner(url: &str, path: &str, cancelled: &dyn Fn() -> bool, progress: &mut dyn FnMut(u64, u64)) -> Result<SendResult, String> {
    if cancelled() {
        return Err(CANCELLED.into());
    }
    let info = check(url)?;
    let (host, hook_path) = validate_webhook(url)?;
    let file = std::path::Path::new(path);
    let size = std::fs::metadata(file)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .ok_or("This file is gone: it was moved or deleted")?;
    let file_name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let boundary = format!("----LastshotBoundary{nanos:x}{:x}", std::process::id());
    let (prefix, suffix) = multipart_parts(&boundary, &file_name, content_type_for(&file_name));
    let headers = format!("Content-Type: multipart/form-data; boundary={boundary}\r\n");
    // Execute Webhook: wait=true returns the message; thread_id (kept from
    // the link) posts into that forum thread.
    let post_path = if hook_path.contains('?') { format!("{hook_path}&wait=true") } else { format!("{hook_path}?wait=true") };
    let body = Body { prefix: &prefix, file, file_size: size, suffix: &suffix };
    let mut tries = 0;
    let (status, body) = loop {
        tries += 1;
        let (status, wait_header, answer) = net::request("POST", &host, &post_path, &headers, Some(&body), cancelled, progress)?;
        log::info!("discord send: {status}");
        if status == 429 && tries == 1 {
            if let Some(wait) = retry_after(wait_header.as_deref(), &answer) {
                // In 250 ms steps so a cancel lands quickly.
                let until = std::time::Instant::now() + wait;
                while std::time::Instant::now() < until {
                    if cancelled() {
                        return Err(CANCELLED.into());
                    }
                    std::thread::sleep(Duration::from_millis(250).min(until.saturating_duration_since(std::time::Instant::now())));
                }
                if cancelled() {
                    return Err(CANCELLED.into());
                }
                continue;
            }
        }
        break (status, answer);
    };
    if status == 413 || (status == 400 && matches!(discord_says(&body), Some((_, 40005)))) {
        return Err(too_big(Some(size)));
    }
    if !(200..300).contains(&status) {
        return Err(status_message(status, &body));
    }
    let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
    let id = str_field(&v, "id");
    let channel = Some(str_field(&v, "channel_id")).filter(|c| !c.is_empty()).unwrap_or(info.channel_id);
    let message_url = (!id.is_empty() && !channel.is_empty() && !info.guild_id.is_empty())
        .then(|| format!("https://discord.com/channels/{}/{channel}/{id}", info.guild_id));
    Ok(SendResult { message_url })
}

#[tauri::command]
pub async fn discord_webhook_check(url: String) -> Result<WebhookInfo, String> {
    tauri::async_runtime::spawn_blocking(move || check(&url)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn discord_webhook_send(app: tauri::AppHandle, url: String, path: String, key: String) -> Result<SendResult, String> {
    use tauri::Emitter;
    tauri::async_runtime::spawn_blocking(move || {
        let mut last: Option<std::time::Instant> = None;
        let mut progress = |sent: u64, total: u64| {
            let due = last.map_or(true, |t| t.elapsed() >= Duration::from_millis(100));
            if due || sent >= total {
                last = Some(std::time::Instant::now());
                let _ = app.emit(PROGRESS_EVENT, Progress { key: &key, sent, total });
            }
        };
        send(&url, &path, &key, &mut progress)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops the send with this key (between chunks, or during a rate-limit wait).
#[tauri::command]
pub fn discord_webhook_cancel(key: String) {
    if let Ok(mut c) = cancels().lock() {
        c.insert(key);
    }
}

/// A plain HTTPS GET read whole (up to `cap` bytes): `(status, body)`.
pub(crate) fn get_all(host: &str, path: &str, cap: usize) -> Result<(u32, Vec<u8>), String> {
    net::get_all(host, path, cap)
}

#[cfg(windows)]
mod net {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinHttp::*;

    pub use super::Body;

    struct H(*mut core::ffi::c_void);
    impl Drop for H {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn offline() -> String {
        "Couldn't reach Discord. Check your connection and try again.".into()
    }

    /// A plain GET read whole, up to `cap` bytes: `(status, body)`.
    pub fn get_all(host: &str, path: &str, cap: usize) -> Result<(u32, Vec<u8>), String> {
        unsafe {
            let session = H(WinHttpOpen(&HSTRING::from(format!("Lastshot/{}", crate::updater::VERSION)), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, PCWSTR::null(), PCWSTR::null(), 0));
            if session.0.is_null() {
                return Err(offline());
            }
            let _ = WinHttpSetTimeouts(session.0, 15_000, 15_000, 30_000, 60_000);
            let conn = H(WinHttpConnect(session.0, &HSTRING::from(host), 443, 0));
            if conn.0.is_null() {
                return Err(offline());
            }
            let req = H(WinHttpOpenRequest(conn.0, &HSTRING::from("GET"), &HSTRING::from(path), PCWSTR::null(), PCWSTR::null(), std::ptr::null(), WINHTTP_FLAG_SECURE));
            if req.0.is_null() {
                return Err(offline());
            }
            let wide: Vec<u16> = "Accept: application/json\r\n".encode_utf16().collect();
            WinHttpSendRequest(req.0, Some(&wide), None, 0, 0, 0).map_err(|_| offline())?;
            WinHttpReceiveResponse(req.0, std::ptr::null_mut()).map_err(|_| offline())?;
            let mut status = 0u32;
            let mut len = std::mem::size_of::<u32>() as u32;
            WinHttpQueryHeaders(req.0, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut status as *mut u32 as *mut _), &mut len, std::ptr::null_mut()).map_err(|_| offline())?;
            let mut body = Vec::new();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let mut n = 0u32;
                WinHttpReadData(req.0, buf.as_mut_ptr() as *mut _, buf.len() as u32, &mut n).map_err(|_| offline())?;
                if n == 0 {
                    break;
                }
                if body.len() + n as usize > cap {
                    return Err("The answer was too big.".into());
                }
                body.extend_from_slice(&buf[..n as usize]);
            }
            Ok((status, body))
        }
    }

    unsafe fn write_all(req: *mut core::ffi::c_void, mut data: &[u8]) -> Result<(), String> {
        while !data.is_empty() {
            let mut n = 0u32;
            WinHttpWriteData(req, Some(data.as_ptr() as *const _), data.len() as u32, &mut n)
                .map_err(|_| "The upload stopped: check your connection and try again.".to_string())?;
            if n == 0 {
                return Err("The upload stopped: check your connection and try again.".into());
            }
            data = &data[n as usize..];
        }
        Ok(())
    }

    /// One request: `(status, Retry-After header, body up to 64 KB)`.
    pub fn request(
        method: &str,
        host: &str,
        path: &str,
        headers: &str,
        body: Option<&Body>,
        cancelled: &dyn Fn() -> bool,
        progress: &mut dyn FnMut(u64, u64),
    ) -> Result<(u32, Option<String>, String), String> {
        let total = body.map_or(0u64, |b| b.prefix.len() as u64 + b.file_size + b.suffix.len() as u64);
        let total32 = u32::try_from(total).map_err(|_| super::too_big(Some(total)))?;
        // Open the file before connecting so a missing file costs nothing.
        let mut file = match body {
            Some(b) => Some(std::fs::File::open(b.file).map_err(|_| "Lastshot can't open this file: it may be in use or gone".to_string())?),
            None => None,
        };
        unsafe {
            let session = H(WinHttpOpen(&HSTRING::from(format!("Lastshot/{}", crate::updater::VERSION)), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, PCWSTR::null(), PCWSTR::null(), 0));
            if session.0.is_null() {
                return Err(offline());
            }
            // Resolve, connect, each write, the answer (Discord may take a
            // while to take in a big upload).
            let _ = WinHttpSetTimeouts(session.0, 15_000, 15_000, 120_000, 120_000);
            let conn = H(WinHttpConnect(session.0, &HSTRING::from(host), 443, 0));
            if conn.0.is_null() {
                return Err(offline());
            }
            let req = H(WinHttpOpenRequest(conn.0, &HSTRING::from(method), &HSTRING::from(path), PCWSTR::null(), PCWSTR::null(), std::ptr::null(), WINHTTP_FLAG_SECURE));
            if req.0.is_null() {
                return Err(offline());
            }
            let mut all = String::from("Accept: application/json\r\n");
            all.push_str(headers);
            let wide: Vec<u16> = all.encode_utf16().collect();
            WinHttpSendRequest(req.0, Some(&wide), None, 0, total32, 0).map_err(|_| offline())?;
            if let (Some(b), Some(f)) = (body, file.as_mut()) {
                // On Err (a cancel too) the handles drop and close the request.
                super::write_body(b, f, cancelled, progress, &mut |d| write_all(req.0, d))?;
            }
            WinHttpReceiveResponse(req.0, std::ptr::null_mut()).map_err(|_| offline())?;
            let mut status = 0u32;
            let mut len = std::mem::size_of::<u32>() as u32;
            WinHttpQueryHeaders(req.0, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut status as *mut u32 as *mut _), &mut len, std::ptr::null_mut()).map_err(|_| offline())?;
            let mut wait = [0u16; 64];
            let mut wait_len = (wait.len() * 2) as u32;
            let retry = WinHttpQueryHeaders(req.0, WINHTTP_QUERY_CUSTOM, &HSTRING::from("Retry-After"), Some(wait.as_mut_ptr() as *mut _), &mut wait_len, std::ptr::null_mut())
                .ok()
                .map(|_| String::from_utf16_lossy(&wait[..(wait_len as usize / 2).min(wait.len())]));
            let mut answer = Vec::new();
            let mut buf = vec![0u8; 16 * 1024];
            while answer.len() < 64 * 1024 {
                let mut n = 0u32;
                if WinHttpReadData(req.0, buf.as_mut_ptr() as *mut _, buf.len() as u32, &mut n).is_err() || n == 0 {
                    break;
                }
                answer.extend_from_slice(&buf[..n as usize]);
            }
            answer.truncate(64 * 1024);
            Ok((status, retry, String::from_utf8_lossy(&answer).into_owned()))
        }
    }
}

#[cfg(not(windows))]
mod net {
    pub use super::Body;
    pub fn request(_m: &str, _h: &str, _p: &str, _hd: &str, _b: Option<&Body>, _c: &dyn Fn() -> bool, _pr: &mut dyn FnMut(u64, u64)) -> Result<(u32, Option<String>, String), String> {
        Err("Sending to Discord is for Windows.".into())
    }
    pub fn get_all(_h: &str, _p: &str, _cap: usize) -> Result<(u32, Vec<u8>), String> {
        Err("Windows only.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn good_links_pass_and_come_back_clean() {
        let (h, p) = validate_webhook("https://discord.com/api/webhooks/123456789012345678/AbC-d_9").unwrap();
        assert_eq!((h.as_str(), p.as_str()), ("discord.com", "/api/webhooks/123456789012345678/AbC-d_9"));
        let (h, p) = validate_webhook("  https://Canary.Discord.com/api/v10/webhooks/1/tok?x=1#y ").unwrap();
        assert_eq!((h.as_str(), p.as_str()), ("canary.discord.com", "/api/v10/webhooks/1/tok"));
        // A trailing slash is fine and dropped.
        assert_eq!(validate_webhook("https://discordapp.com/api/webhooks/1/t/").unwrap().1, "/api/webhooks/1/t");
        // A forum thread is kept, every other query part dropped.
        assert_eq!(validate_webhook("https://discord.com/api/webhooks/1/t?thread_id=987").unwrap().1, "/api/webhooks/1/t?thread_id=987");
        assert_eq!(validate_webhook("https://discord.com/api/webhooks/1/t/?wait=false&thread_id=55&x=y#z").unwrap().1, "/api/webhooks/1/t?thread_id=55");
        assert_eq!(validate_webhook("https://discord.com/api/webhooks/1/t?thread_id=abc").unwrap().1, "/api/webhooks/1/t");
        assert!(validate_webhook("https://ptb.discord.com/api/v9/webhooks/1/t").is_ok());
    }

    #[test]
    fn bad_links_say_why() {
        assert!(validate_webhook("https://evil.com/api/webhooks/1/t").unwrap_err().contains("not a Discord webhook"));
        assert!(validate_webhook("https://discord.com.evil.com/api/webhooks/1/t").is_err());
        assert!(validate_webhook("https://user@discord.com/api/webhooks/1/t").is_err());
        assert!(validate_webhook("http://discord.com/api/webhooks/1/t").unwrap_err().contains("https://"));
        assert!(validate_webhook("https://discord.com/api/webhooks/123").unwrap_err().contains("cut short"));
        assert!(validate_webhook("https://discord.com/api/webhooks/123/").unwrap_err().contains("cut short"));
        assert!(validate_webhook("https://discord.com/api/webhooks/abc/t").is_err());
        assert!(validate_webhook("https://discord.com/api/webhooks/1/t/slack").is_err());
        assert!(validate_webhook("https://discord.com/api/vx/webhooks/1/t").is_err());
        assert!(validate_webhook("https://discord.com/channels/1/2").is_err());
        assert!(validate_webhook("").is_err());
    }

    #[test]
    fn multipart_has_the_exact_shape() {
        let (pre, suf) = multipart_parts("XYZ", "my \"clip\"\r\n.mp4", "video/mp4");
        assert_eq!(
            String::from_utf8(pre).unwrap(),
            "--XYZ\r\nContent-Disposition: form-data; name=\"payload_json\"\r\nContent-Type: application/json\r\n\r\n{\"content\":\"\"}\r\n--XYZ\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"my _clip___.mp4\"\r\nContent-Type: video/mp4\r\n\r\n"
        );
        assert_eq!(String::from_utf8(suf).unwrap(), "\r\n--XYZ--\r\n");
        assert_eq!(content_type_for("a.MP4"), "video/mp4");
        assert_eq!(content_type_for("a.webm"), "video/webm");
        assert_eq!(content_type_for("a.gif"), "image/gif");
        assert_eq!(content_type_for("a.png"), "image/png");
        assert_eq!(content_type_for("a.jpg"), "image/jpeg");
        assert_eq!(content_type_for("noext"), "application/octet-stream");
    }

    #[test]
    fn statuses_read_as_plain_words() {
        assert!(status_message(413, "").contains("Too big for this channel"));
        assert!(status_message(404, "").contains("deleted in Discord"));
        assert_eq!(status_message(400, r#"{"message":"Cannot send an empty message","code":50006}"#), "Discord did not take it: Cannot send an empty message");
        assert!(status_message(400, r#"{"message":"Request entity too large","code":40005}"#).contains("Too big"));
        assert!(status_message(400, "<html>").contains("did not take"));
        assert!(status_message(429, "").contains("wait"));
        assert!(status_message(503, "").contains("trouble"));
        assert!(too_big(Some(34 * 1024 * 1024)).contains("34 MB"));
    }

    #[test]
    fn a_cancel_stops_the_upload_and_is_cleared() {
        let file = vec![7u8; 200 * 1024];
        let b = Body { prefix: b"P", file: std::path::Path::new("x"), file_size: file.len() as u64, suffix: b"S" };
        // Not cancelled: prefix, every file byte, suffix, progress ends at total.
        let mut out = Vec::new();
        let mut last = (0, 0);
        write_body(&b, &mut &file[..], &|| false, &mut |s, t| last = (s, t), &mut |d| {
            out.extend_from_slice(d);
            Ok(())
        })
        .unwrap();
        assert_eq!(out.len(), file.len() + 2);
        assert_eq!((out[0], out[out.len() - 1]), (b'P', b'S'));
        assert_eq!(last, (file.len() as u64 + 2, file.len() as u64 + 2));
        // Cancelled before the loop: nothing is written.
        let mut wrote = 0;
        let err = write_body(&b, &mut &file[..], &|| true, &mut |_, _| {}, &mut |d| {
            wrote += d.len();
            Ok(())
        });
        assert_eq!((err, wrote), (Err(CANCELLED.to_string()), 0));
        // Cancelled after the first chunk: stops there.
        let calls = std::cell::Cell::new(0);
        let mut wrote = 0;
        let err = write_body(&b, &mut &file[..], &|| { calls.set(calls.get() + 1); calls.get() > 2 }, &mut |_, _| {}, &mut |d| {
            wrote += d.len();
            Ok(())
        });
        assert_eq!((err, wrote), (Err(CANCELLED.to_string()), 1 + 64 * 1024));
        // The command's flag stops a send before any network, then is cleared.
        discord_webhook_cancel("k1".into());
        assert_eq!(send("https://discord.com/api/webhooks/1/t", "nope", "k1", &mut |_, _| {}), Err(CANCELLED.to_string()));
        assert!(!is_cancelled("k1"));
    }

    #[test]
    fn retry_after_reads_header_body_and_caps() {
        assert_eq!(retry_after(Some("2"), ""), Some(Duration::from_secs(2)));
        assert_eq!(retry_after(None, r#"{"retry_after":0.75,"global":false}"#), Some(Duration::from_millis(750)));
        assert_eq!(retry_after(Some("3600"), ""), Some(Duration::from_secs(30)));
        assert_eq!(retry_after(None, "nope"), None);
        assert_eq!(retry_after(Some("x"), "{}"), None);
        assert_eq!(retry_after(Some("-1"), ""), None);
    }
}

#[cfg(test)]
mod channel_tests {
    use crate::settings::DiscordChannel;

    #[test]
    fn saved_channels_are_cleaned() {
        let ch = |n: &str, u: &str| DiscordChannel { name: n.into(), url: u.into() };
        let mut list = vec![
            ch("  Clips  ", "https://discord.com/api/webhooks/1/a?x=1"),
            ch("dupe", "https://discord.com/api/webhooks/1/a"),
            ch("bad", "https://example.com/api/webhooks/1/a"),
            ch("   ", "https://discord.com/api/webhooks/2/b/?thread_id=7&utm=x"),
        ];
        for i in 0..30 {
            list.push(ch("n", &format!("https://discord.com/api/webhooks/{}/t", 100 + i)));
        }
        let out = crate::commands::clean_discord_channels(list);
        assert_eq!(out.len(), 20);
        assert_eq!(out[0], ch("Clips", "https://discord.com/api/webhooks/1/a"));
        assert_eq!(out[1], ch("Discord channel", "https://discord.com/api/webhooks/2/b?thread_id=7"));
        let s: crate::settings::Settings = serde_json::from_str("{}").unwrap();
        assert!(s.discord_channels.is_empty());
    }
}
