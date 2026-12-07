//! The local media server: the viewer's (and every page's) video, sound and
//! picture files, served over plain HTTP on 127.0.0.1 from worker threads.
//!
//! Why not Tauri's `asset:` protocol: on Windows its handler runs on the app's
//! main thread, reads up to 1 MB per request into memory before answering,
//! and every IPC call waits behind it. A player that jumps around a file (a
//! fragmented MP4 walks every fragment before the first frame) made hundreds
//! of such requests: on the user's 700 MB episode the first frame never came
//! within 60 s, 680 MB were read and the main thread froze for up to 9.5 s
//! (measured 2026-12-01). Here each request is a stream: the player reads what
//! it needs and drops the rest, nothing waits on the main thread, and a
//! fragmented MP4 without an index gets one (see `fragindex.rs`).
//!
//! Safety: only 127.0.0.1, an unguessable per-run key in every URL, and only
//! files the asset scope allows (the same rule as the `asset:` protocol).

use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tauri::{AppHandle, Manager};

use crate::media::container::fragindex::{self, FragIndex};

struct Server {
    base: String,
}

static SERVER: OnceLock<Option<Server>> = OnceLock::new();
static OPEN: AtomicUsize = AtomicUsize::new(0);
/// Connections served at once (the player keeps a few, Chrome caps 6 per host).
const MAX_CONN: usize = 48;
/// One response carries at most this much; the player asks again for more.
/// Small on purpose: WebView2 keeps 6 sockets per host, and a paused player in
/// a hidden tab stops reading its response. A response bigger than what the
/// network service buffers then holds its socket for as long as the tab
/// lives, and after six such tabs a newly opened file waits forever at
/// readyState 0 (seen with 14 tabs: 6 sockets Established, the new clip never
/// loaded). 1 MB is read to its end, so the socket goes back to the pool; on
/// loopback the extra requests cost well under a millisecond each.
const MAX_RESPONSE: u64 = 1 << 20;
const CHUNK: usize = 256 << 10;

fn secret() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    for i in 0..2u64 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(i);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.write_u32(std::process::id());
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

/// `http://127.0.0.1:PORT/KEY/`: a file's URL is this plus its percent-encoded path.
pub fn base(app: &AppHandle) -> Option<String> {
    SERVER
        .get_or_init(|| {
            let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| log::warn!("[media] no local server: {e}")).ok()?;
            let port = listener.local_addr().ok()?.port();
            let key = secret();
            let base = format!("http://127.0.0.1:{port}/{key}/");
            let app = app.clone();
            let prefix = format!("/{key}/");
            std::thread::Builder::new()
                .name("media-server".into())
                .spawn(move || {
                    for s in listener.incoming().flatten() {
                        if OPEN.load(Ordering::Relaxed) >= MAX_CONN {
                            continue; // dropped: the player retries
                        }
                        OPEN.fetch_add(1, Ordering::Relaxed);
                        let (app, prefix) = (app.clone(), prefix.clone());
                        let r = std::thread::Builder::new().name("media-conn".into()).spawn(move || {
                            let _ = serve(s, &app, &prefix);
                            OPEN.fetch_sub(1, Ordering::Relaxed);
                        });
                        if r.is_err() {
                            OPEN.fetch_sub(1, Ordering::Relaxed);
                        }
                    }
                })
                .ok()?;
            log::info!("[media] local media server on port {port}");
            Some(Server { base })
        })
        .as_ref()
        .map(|s| s.base.clone())
}

/// The media server's base URL for the pages (None: use the `asset:` protocol).
#[tauri::command]
pub fn media_base(app: AppHandle) -> Option<String> {
    base(&app)
}

struct Req {
    method: String,
    path: String,
    range: Option<String>,
    origin: Option<String>,
    close: bool,
}

fn read_req(r: &mut BufReader<TcpStream>) -> Option<Req> {
    let mut line = String::new();
    if r.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let http10 = parts.next().is_some_and(|v| v.eq_ignore_ascii_case("HTTP/1.0"));
    let mut req = Req { method, path, range: None, origin: None, close: http10 };
    let mut total = line.len();
    loop {
        let mut h = String::new();
        if r.read_line(&mut h).ok()? == 0 {
            return None;
        }
        total += h.len();
        if total > 32 << 10 {
            return None;
        }
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        let Some((k, v)) = h.split_once(':') else { continue };
        let v = v.trim();
        match k.trim().to_ascii_lowercase().as_str() {
            "range" => req.range = Some(v.to_string()),
            "origin" => req.origin = Some(v.to_string()),
            "connection" => req.close = v.eq_ignore_ascii_case("close"),
            _ => {}
        }
    }
    Some(req)
}

fn pct_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn content_type(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "f4v" | "ismv" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mka" => "audio/x-matroska",
        "ts" | "m2ts" | "mts" => "video/mp2t",
        "avi" => "video/x-msvideo",
        "3gp" => "video/3gpp",
        "mp3" => "audio/mpeg",
        "m4a" | "m4b" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "srt" | "vtt" | "txt" | "ass" | "ssa" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// What is served for a file: its bytes, with one range replaced when it is a
/// fragmented MP4 without an index: its small `moov` by one that lists every
/// sample (`defrag.rs`: WebView2 then seeks it exactly, like a regular MP4), or,
/// when that cannot be built, `sidx` boxes put in before the first `moof`.
struct Layout {
    len: u64,
    /// (where, how many bytes of the file it replaces, what is served there)
    insert: Option<(u64, u64, Arc<Vec<u8>>)>,
    /// Box types served as `free` (file positions, sorted; after the replaced range).
    frees: Arc<Vec<u64>>,
}

/// The rebuilt `moov` of the fragmented files opened lately (by path, size and change time).
fn rebuilt(p: &Path, ix: &FragIndex) -> Option<Arc<crate::media::container::defrag::Rebuilt>> {
    type Key = (PathBuf, u64, Option<std::time::SystemTime>);
    type Hit = Option<Arc<crate::media::container::defrag::Rebuilt>>;
    static C: OnceLock<std::sync::Mutex<Vec<(Key, Hit)>>> = OnceLock::new();
    let meta = std::fs::metadata(p).ok()?;
    let key: Key = (p.to_path_buf(), meta.len(), meta.modified().ok());
    let c = C.get_or_init(Default::default);
    if let Some(hit) = c.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| *k == key) {
        return hit.1.clone();
    }
    let v = crate::media::container::defrag::rebuild(p, ix).ok().flatten().map(Arc::new);
    let mut g = c.lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|(k, _)| k.0 != key.0);
    g.push((key, v.clone()));
    if g.len() > 8 {
        g.remove(0);
    }
    v
}

impl Layout {
    fn of(p: &Path, real_len: u64) -> Layout {
        // A file still being written (changed in the last 15 s) is served as it is, for the
        // whole run: its index would change size as it grows and move every byte after it.
        static FRESH: OnceLock<std::sync::Mutex<Vec<PathBuf>>> = OnceLock::new();
        let fresh = FRESH.get_or_init(Default::default);
        let recent = std::fs::metadata(p).ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(15));
        {
            let mut set = fresh.lock().unwrap_or_else(|e| e.into_inner());
            if recent && !set.iter().any(|x| x == p) {
                set.push(p.to_path_buf());
                if set.len() > 256 {
                    set.remove(0);
                }
            }
            if set.iter().any(|x| x == p) {
                return Layout { len: real_len, insert: None, frees: Arc::default() };
            }
        }
        let ix: Option<Arc<FragIndex>> = fragindex::cached(p);
        match ix {
            Some(ix) if ix.len == real_len => {
                if let Some(r) = rebuilt(p, &ix) {
                    let moov = Arc::new(r.moov.clone());
                    return Layout { len: real_len - r.old_len + moov.len() as u64, insert: Some((r.pos, r.old_len, moov)), frees: Arc::new(r.frees.clone()) };
                }
                let boxes = Arc::new(ix.sidx_boxes());
                Layout { len: real_len + boxes.len() as u64, insert: Some((ix.first_moof, 0, boxes)), frees: Arc::default() }
            }
            _ => Layout { len: real_len, insert: None, frees: Arc::default() },
        }
    }

    /// Box types inside `chunk` (read from file position `src`) that are served as `free`.
    fn rename(&self, src: u64, chunk: &mut [u8]) {
        let end = src + chunk.len() as u64;
        let from = self.frees.partition_point(|&p| p + 4 <= src);
        for &p in self.frees[from..].iter().take_while(|&&p| p < end) {
            for (k, c) in b"free".iter().enumerate() {
                let at = p + k as u64;
                if at >= src && at < end {
                    chunk[(at - src) as usize] = *c;
                }
            }
        }
    }

    /// Copies served bytes `a..b` to `out`, reading the file in chunks.
    fn copy(&self, f: &mut std::fs::File, mut a: u64, b: u64, out: &mut impl Write) -> std::io::Result<()> {
        let mut buf = vec![0u8; CHUNK];
        while a < b {
            if let Some((at, gone, boxes)) = &self.insert {
                let (at, gone, n) = (*at, *gone, boxes.len() as u64);
                if a >= at && a < at + n {
                    let e = b.min(at + n);
                    out.write_all(&boxes[(a - at) as usize..(e - at) as usize])?;
                    a = e;
                    continue;
                }
                let (src, lim) = if a < at { (a, at.min(b)) } else { (a - n + gone, b) };
                let want = ((lim - a) as usize).min(CHUNK);
                f.seek(SeekFrom::Start(src))?;
                let got = f.read(&mut buf[..want])?;
                if got == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                self.rename(src, &mut buf[..got]);
                out.write_all(&buf[..got])?;
                a += got as u64;
            } else {
                let want = ((b - a) as usize).min(CHUNK);
                f.seek(SeekFrom::Start(a))?;
                let got = f.read(&mut buf[..want])?;
                if got == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                out.write_all(&buf[..got])?;
                a += got as u64;
            }
        }
        Ok(())
    }
}

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` (one range) to `a..b` (exclusive end).
pub fn parse_range(h: &str, len: u64) -> Option<(u64, u64)> {
    let s = h.trim().strip_prefix("bytes=")?;
    if s.contains(',') {
        let first = s.split(',').next()?;
        return parse_range(&format!("bytes={first}"), len);
    }
    let (a, b) = s.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 || len == 0 {
            return None;
        }
        return Some((len.saturating_sub(n), len));
    }
    let a: u64 = a.parse().ok()?;
    if a >= len {
        return None;
    }
    let e = if b.is_empty() { len } else { (b.parse::<u64>().ok()? + 1).min(len) };
    if e <= a {
        return None;
    }
    Some((a, e))
}

fn allowed(app: &AppHandle, p: &Path) -> bool {
    app.asset_protocol_scope().is_allowed(p)
}

fn serve(s: TcpStream, app: &AppHandle, prefix: &str) -> std::io::Result<()> {
    let _ = s.set_nodelay(true);
    let _ = s.set_read_timeout(Some(Duration::from_secs(120)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(300)));
    let mut out = s.try_clone()?;
    let mut r = BufReader::new(s);
    while let Some(req) = read_req(&mut r) {
        let cors = |h: &mut String| {
            let o = req.origin.as_deref().unwrap_or("*");
            h.push_str(&format!("Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nAccess-Control-Allow-Private-Network: true\r\n"));
        };
        if req.method == "OPTIONS" {
            let mut h = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Max-Age: 86400\r\nContent-Length: 0\r\n".to_string();
            cors(&mut h);
            h.push_str("\r\n");
            out.write_all(h.as_bytes())?;
            continue;
        }
        let path = req.path.split('?').next().unwrap_or("");
        let file: Option<PathBuf> = path.strip_prefix(prefix).and_then(pct_decode).map(PathBuf::from);
        let status = |out: &mut TcpStream, code: &str| -> std::io::Result<()> {
            let mut h = format!("HTTP/1.1 {code}\r\nContent-Length: 0\r\n");
            cors(&mut h);
            h.push_str("\r\n");
            out.write_all(h.as_bytes())
        };
        let Some(file) = file else {
            status(&mut out, "404 Not Found")?;
            break;
        };
        if !(req.method == "GET" || req.method == "HEAD") {
            status(&mut out, "405 Method Not Allowed")?;
            break;
        }
        if !file.is_absolute() || !allowed(app, &file) {
            status(&mut out, "403 Forbidden")?;
            continue;
        }
        let mut f = match std::fs::File::open(&file) {
            Ok(f) => f,
            Err(e) => {
                status(&mut out, if e.kind() == std::io::ErrorKind::NotFound { "404 Not Found" } else { "403 Forbidden" })?;
                continue;
            }
        };
        let real_len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let lay = Layout::of(&file, real_len);
        let mut h = String::new();
        let (a, b, partial) = match req.range.as_deref() {
            Some(rg) => match parse_range(rg, lay.len) {
                Some((a, b)) => (a, b.min(a + MAX_RESPONSE), true),
                None => {
                    let mut h = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\n", lay.len);
                    cors(&mut h);
                    h.push_str("\r\n");
                    out.write_all(h.as_bytes())?;
                    continue;
                }
            },
            None => (0, lay.len, false),
        };
        if partial {
            h.push_str(&format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {a}-{}/{}\r\n", b.saturating_sub(1), lay.len));
        } else {
            h.push_str("HTTP/1.1 200 OK\r\n");
        }
        h.push_str(&format!("Content-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nCache-Control: no-store\r\n", content_type(&file), b - a));
        cors(&mut h);
        if req.close {
            h.push_str("Connection: close\r\n");
        }
        h.push_str("\r\n");
        out.write_all(h.as_bytes())?;
        if req.method == "GET" && b > a {
            let mut w = std::io::BufWriter::with_capacity(CHUNK, &mut out);
            lay.copy(&mut f, a, b, &mut w)?; // an error = the player hung up: done
            w.flush()?;
        }
        if req.close {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 100)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 20)));
        assert_eq!(parse_range("bytes=90-200", 100), Some((90, 100)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 100)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=5-1", 100), None);
        assert_eq!(parse_range("bytes=0-9,20-29", 100), Some((0, 10)));
        assert_eq!(parse_range("items=0-1", 100), None);
    }

    #[test]
    fn a_response_is_small_enough_to_free_its_socket() {
        // See MAX_RESPONSE: bigger answers pin WebView2's 6 sockets per host
        // in hidden paused tabs, and the next clip never loads.
        assert!(MAX_RESPONSE <= 1 << 20);
        assert!(MAX_RESPONSE >= CHUNK as u64);
    }

    #[test]
    fn paths_decode() {
        assert_eq!(pct_decode("C%3A%5CUsers%5Ca%20b%2Ffile.mp4").as_deref(), Some("C:\\Users\\a b/file.mp4"));
        assert_eq!(pct_decode("%E2%80%9Cq%E2%80%9D").as_deref(), Some("\u{201C}q\u{201D}"));
        assert_eq!(pct_decode("bad%zz"), None);
    }

    #[test]
    fn the_served_bytes_of_a_fragmented_file_have_the_index_put_in() {
        use crate::media::container::mp4::tests::{tmp, write_av};
        use crate::media::container::mp4::Mode;
        let p = tmp("served-frag.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 3, true);
        w.flush().unwrap();
        drop(w);
        // A finished file (one changed in the last 15 s is taken for a recording still being written).
        std::fs::OpenOptions::new().write(true).open(&p).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(60)).unwrap();
        let real = std::fs::read(&p).unwrap();
        let lay = Layout::of(&p, real.len() as u64);
        let (at, gone, boxes) = lay.insert.clone().expect("a moov is put in");
        assert_eq!(lay.len, real.len() as u64 - gone + boxes.len() as u64);
        assert_eq!(&boxes[4..8], b"moov", "the full moov replaces the small one");
        // Then one mdat to the end of what is served: the player stops reading boxes there (it walked every fragment).
        let mlen = u32::from_be_bytes(boxes[0..4].try_into().unwrap()) as usize;
        assert_eq!(boxes.len(), mlen + 16);
        assert_eq!(&boxes[mlen..mlen + 8], &[0, 0, 0, 1, b'm', b'd', b'a', b't']);
        assert_eq!(u64::from_be_bytes(boxes[mlen + 8..mlen + 16].try_into().unwrap()), lay.len - (at + mlen as u64), "the mdat ends where the file ends");
        let mut f = std::fs::File::open(&p).unwrap();
        let mut all = Vec::new();
        lay.copy(&mut f, 0, lay.len, &mut all).unwrap();
        assert_eq!(&all[..at as usize], &real[..at as usize]);
        assert_eq!(&all[at as usize..at as usize + boxes.len()], &boxes[..]);
        // The rest is the file's bytes, with every moof served as a free box (FFmpeg never reads them).
        let rest = &all[at as usize + boxes.len()..];
        let orig = &real[(at + gone) as usize..];
        assert_eq!(rest.len(), orig.len());
        let changed = rest.iter().zip(orig.iter()).filter(|(x, y)| x != y).count();
        assert!(changed >= 3 * 4 && changed % 4 == 0, "the moofs are served as free: {changed} bytes changed");
        assert!(!rest.windows(4).any(|w| w == b"moof"), "no moof is left in what is served");
        // Any piece reads the same as the whole (ranges across the inserted part).
        for (a, b) in [(0u64, 10u64), (at - 3, at + 5), (at + 2, at + boxes.len() as u64 + 7), (lay.len - 9, lay.len)] {
            let mut part = Vec::new();
            lay.copy(&mut f, a, b, &mut part).unwrap();
            assert_eq!(&part[..], &all[a as usize..b as usize], "{a}..{b}");
        }
        // The file the player then reads is a valid MP4 to our own reader too.
        let q = tmp("served-frag-out.mp4");
        std::fs::write(&q, &all).unwrap();
        let info = crate::media::container::mp4::read(&q).unwrap();
        assert_eq!(info.video().unwrap().samples.len(), 90);
        // A regular MP4 now (no mvex), and every sample is the same bytes at the same time as in the fragments.
        let orig = crate::media::container::mp4::read(&p).unwrap();
        for (k, (x, y)) in info.tracks.iter().zip(orig.tracks.iter()).enumerate() {
            assert_eq!(x.samples.len(), y.samples.len(), "track {k}");
            for (i, (a, b)) in x.samples.iter().zip(y.samples.iter()).enumerate() {
                assert_eq!((a.dts, a.cts, a.duration, a.key, a.size), (b.dts, b.cts, b.duration, b.key, b.size), "track {k} sample {i}");
                assert_eq!(&all[a.offset as usize..a.offset as usize + a.size as usize], &real[b.offset as usize..b.offset as usize + b.size as usize], "track {k} sample {i} bytes");
            }
        }
        // FFmpeg (the player's demuxer) reads every packet of it cleanly, where FFmpeg is installed.
        if let Some(pr) = crate::media::container::testdata::probe(&q) {
            assert_eq!(pr.packets("h264"), Some(90), "{}", pr.stderr);
            assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
        }
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(&q);
    }
}
