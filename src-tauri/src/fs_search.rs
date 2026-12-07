//! File search for the Files tab: a parallel, streamed, cancellable name search
//! below one or more folders (folders and files), in Rust so the page never
//! waits for it.
//!
//! Query syntax: the page's own (src/lib/searchQuery.ts, cases shared in
//! src/lib/search-cases.json); see [`parse_query`]. Date words need the local
//! clock, so the page sends them as `mt:<from>..<to>` / `ct:` in ms.
//!
//! [`Query::score`] ranks a hit (exact name, start, word start, inside; media
//! and recent files up, deep paths down); the whole-PC index uses it.
//!
//! Results come in batches as `lastshot://fs-search` events (`{ id, items,
//! scanned, done }`), shallow folders first, so the first hits show at once.
//! A new search or `fs_search_cancel` stops the old one within a folder or two.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::explorer_fs::{entry_of, FsEntry};

pub const EVT_SEARCH: &str = "lastshot://fs-search";
const MAX_DEPTH: u32 = 40;

// ------------------------------------------------------------------ tables

/// `src/lib/search-kinds.json`: the same kinds, aliases, macros and size words the page uses.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tables {
    kinds: HashMap<String, Vec<String>>,
    aliases: HashMap<String, String>,
    macros: HashMap<String, String>,
    folder_words: Vec<String>,
    file_words: Vec<String>,
    size_words: HashMap<String, [Option<u64>; 2]>,
}

fn tables() -> &'static Tables {
    static T: OnceLock<Tables> = OnceLock::new();
    T.get_or_init(|| serde_json::from_str(include_str!("../../src/lib/search-kinds.json")).expect("search-kinds.json"))
}

// ------------------------------------------------------------------ values

/// `[lo, hi)`; `None` = open on that side.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Range {
    lo: Option<f64>,
    hi: Option<f64>,
}

impl Range {
    fn has(&self, x: Option<f64>) -> bool {
        x.is_some_and(|x| self.lo.is_none_or(|l| x >= l) && self.hi.is_none_or(|h| x < h))
    }
}

/// A value that names a span: `{lo, hi, has a unit}`.
type Point = (f64, f64, bool);

/// `100mb`, `1.5 GB`, `20k`, `512` → (bytes, unit, a unit was typed).
fn size_u(s: &str) -> Option<(f64, f64, bool)> {
    let s = s.trim().to_ascii_lowercase();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    if i < b.len() && b[i] == b'.' {
        let j = i + 1;
        let mut k = j;
        while k < b.len() && b[k].is_ascii_digit() {
            k += 1;
        }
        if k > j {
            i = k;
        }
    }
    let n: f64 = s[..i].parse().ok()?;
    let rest = s[i..].trim_start();
    let unit = match rest {
        "" => 1.0,
        "b" => 1.0,
        _ => {
            let mut c = rest.chars();
            let m = match c.next()? {
                'k' => 1024f64,
                'm' => 1024f64.powi(2),
                'g' => 1024f64.powi(3),
                't' => 1024f64.powi(4),
                _ => return None,
            };
            let tail = c.as_str();
            if !matches!(tail, "" | "i" | "b" | "ib") {
                return None;
            }
            m
        }
    };
    Some(((n * unit).round(), unit, !rest.is_empty()))
}

/// `100mb`, `1.5 GB`, `20k`, `512` (bytes) → bytes.
pub fn parse_size(s: &str) -> Option<u64> {
    size_u(s).map(|(n, _, _)| n as u64)
}

fn size_point(s: &str) -> Option<Point> {
    if let Some(w) = tables().size_words.get(s) {
        return Some((w[0].unwrap_or(0) as f64, w[1].map_or(f64::INFINITY, |h| h as f64 + 1.0), true));
    }
    size_u(s).map(|(n, u, has)| (n, n + u, has))
}

fn dur_point(s: &str) -> Option<Point> {
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() > 1 {
        let ok = parts.len() <= 3 && !parts[0].is_empty() && parts.iter().all(|p| p.chars().all(|c| c.is_ascii_digit())) && parts[1..].iter().all(|p| (1..=2).contains(&p.len()));
        if !ok {
            return None;
        }
        let v: Vec<f64> = parts.iter().map(|p| p.parse().unwrap_or(0.0)).collect();
        let n = if v.len() == 3 { v[0] * 3600.0 + v[1] * 60.0 + v[2] } else { v[0] * 60.0 + v[1] };
        return Some((n, n + 1.0, true));
    }
    let cut = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let n: f64 = s[..cut].parse().ok()?;
    let unit = s[cut..].trim_start();
    let u = match unit {
        "" | "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
        "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3600.0,
        _ => return None,
    };
    Some((n * u, n * u + u, true))
}

fn res_point(s: &str) -> Option<Point> {
    let n = match s {
        "4k" | "uhd" => 2160.0,
        "2k" | "qhd" => 1440.0,
        "8k" => 4320.0,
        "fhd" => 1080.0,
        "hd" => 720.0,
        _ => {
            let d = s.strip_suffix('p').unwrap_or(s);
            if !(3..=4).contains(&d.len()) || !d.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            d.parse().ok()?
        }
    };
    Some((n, n + 1.0, true))
}

/// `>x`, `>=x`, `<x`, `<=x`, `a..b`, `x` over a value that names a span (searchQuery.ts `rangeOf`).
fn range_of(v: &str, point: &dyn Fn(&str) -> Option<Point>, exact: bool) -> Option<Range> {
    if let Some(d) = v.find("..") {
        let (a, b) = (v[..d].trim(), v[d + 2..].trim());
        let pa = if a.is_empty() { None } else { point(a) };
        let pb = if b.is_empty() { None } else { point(b) };
        if (!a.is_empty() && pa.is_none()) || (!b.is_empty() && pb.is_none()) || (pa.is_none() && pb.is_none()) {
            return None;
        }
        return Some(Range { lo: pa.map(|p| p.0), hi: pb.map(|p| p.1) });
    }
    let v = v.trim();
    let (op, rest) = [">=", "<=", ">", "<", "="].iter().find_map(|o| v.strip_prefix(o).filter(|r| !r.is_empty()).map(|r| (*o, r))).unwrap_or(("", v));
    let rest = rest.trim();
    let p = point(rest)?;
    let exact = exact && !tables().size_words.contains_key(rest);
    Some(match op {
        ">" => Range { lo: Some(if exact { p.0 + 1.0 } else { p.1 }), hi: None },
        ">=" => Range { lo: Some(p.0), hi: None },
        "<" => Range { lo: None, hi: Some(p.0) },
        "<=" => Range { lo: None, hi: Some(if exact { p.0 + 1.0 } else { p.1 }) },
        _ => Range { lo: Some(p.0), hi: Some(p.1) },
    })
}

/// A bare size (no key) needs a comparator or `..`, and a unit on one side, so `5` and `>5` stay words.
fn bare_size(v: &str) -> Option<Range> {
    let b = v.as_bytes();
    let digit = |i: usize| b.get(i).is_some_and(|c| c.is_ascii_digit());
    let looks = if v.starts_with('>') || v.starts_with('<') {
        let r = v[1..].strip_prefix('=').unwrap_or(&v[1..]);
        r.trim_start().as_bytes().first().is_some_and(|c| c.is_ascii_digit())
    } else if let Some(r) = v.strip_prefix("..") {
        r.as_bytes().first().is_some_and(|c| c.is_ascii_digit())
    } else if digit(0) {
        v.find("..").is_some_and(|d| {
            let head = &v[1..d];
            let t = head.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
            t.trim_start().chars().all(|c| c.is_ascii_alphabetic())
        })
    } else {
        false
    };
    if !looks {
        return None;
    }
    if let Some(d) = v.find("..") {
        let (ra, rb) = (&v[..d], &v[d + 2..]);
        let (a, bb) = (size_u(ra), size_u(rb));
        if !(a.is_some_and(|x| x.2) || bb.is_some_and(|x| x.2)) {
            return None;
        }
        let unit = if a.is_some_and(|x| x.2) { a.unwrap().1 } else { bb.map_or(1.0, |x| x.1) };
        let fix = |x: Option<(f64, f64, bool)>, raw: &str| -> Option<Point> {
            match x {
                Some((_, _, false)) if !raw.trim().is_empty() => {
                    let lo = (raw.trim().parse::<f64>().ok()? * unit).round();
                    Some((lo, lo + unit, true))
                }
                _ => size_point(raw.trim()),
            }
        };
        let pa = if ra.trim().is_empty() { None } else { fix(a, ra) };
        let pb = if rb.trim().is_empty() { None } else { fix(bb, rb) };
        if pa.is_none() && pb.is_none() {
            return None;
        }
        return Some(Range { lo: pa.map(|p| p.0), hi: pb.map(|p| p.1).filter(|h| h.is_finite()) });
    }
    let bare = v.trim_start_matches(['<', '>']);
    let bare = bare.strip_prefix('=').unwrap_or(bare);
    if !size_u(bare)?.2 {
        return None;
    }
    range_of(v, &size_point, true)
}

// ------------------------------------------------------------------- lexer

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    /// A word; `true` = it started with a quote (literal, no key parsing).
    W(String, bool),
    Or,
    Not,
    Lp,
    Rp,
}

fn type_key(v: &str) -> bool {
    let l = v.to_ascii_lowercase();
    ["ext:", "type:", "kind:", "is:"].iter().any(|k| l.starts_with(k))
}

/// Words, operators and brackets (searchQuery.ts `lex`; never fails: odd input is text).
fn lex(input: &str) -> Vec<Tok> {
    let c: Vec<char> = input.chars().collect();
    let n = c.len();
    let mut out = Vec::new();
    let mut depth = 0u32;
    let mut i = 0;
    let close_after = |from: usize| (from..n).find(|&j| c[j] == '"');
    while i < n {
        let ch = c[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if ch == '(' {
            out.push(Tok::Lp);
            depth += 1;
            i += 1;
            continue;
        }
        if ch == ')' && depth > 0 {
            out.push(Tok::Rp);
            depth -= 1;
            i += 1;
            continue;
        }
        if ch == '|' {
            out.push(Tok::Or);
            i += 1;
            continue;
        }
        if (ch == '-' || ch == '!') && i + 1 < n && !(c[i + 1].is_whitespace() || c[i + 1] == '|' || c[i + 1] == ')') {
            out.push(Tok::Not);
            i += 1;
            continue;
        }
        let quoted = ch == '"' && close_after(i + 1).is_some();
        let mut v = String::new();
        let mut inner = 0u32;
        while i < n {
            let x = c[i];
            if x == '"' {
                match close_after(i + 1) {
                    Some(e) => {
                        v.extend(&c[i + 1..e]);
                        i = e + 1;
                    }
                    None => i += 1,
                }
                continue;
            }
            if x.is_whitespace() || (x == '|' && !type_key(&v)) {
                break;
            }
            if x == '(' {
                inner += 1;
            }
            if x == ')' {
                if inner > 0 {
                    inner -= 1;
                } else if depth > 0 {
                    break;
                }
            }
            v.push(x);
            i += 1;
        }
        match v.as_str() {
            "OR" | "||" if !quoted => out.push(Tok::Or),
            "NOT" if !quoted => out.push(Tok::Not),
            "AND" | "&&" if !quoted => {}
            "" => {}
            _ => out.push(Tok::W(v, quoted)),
        }
    }
    out
}

// ------------------------------------------------------------------ parser

#[derive(Debug, Clone)]
enum Term {
    /// Inside the name (`path` = with a slash: inside the full path).
    Word(String, bool),
    /// `*` / `?` over the name (the full path when it has a slash).
    Glob(Vec<char>, bool),
    /// The real extension is one of these (files only).
    Type(Vec<String>),
    IsDir(bool),
    Path(String),
    Name(String),
    /// The parent path has this.
    Folder(String),
    /// Below this absolute folder.
    Under(String),
    /// A clip's game; files on disk have none, so the name.
    Game(String),
    /// Files only, bytes.
    Size(Range),
    /// Modified (`false`) or created (`true`), ms.
    Date(bool, Range),
    /// A clip fact files on disk do not have (`tag:`, `duration:`, `res:`): never matches.
    Never(String),
}

#[derive(Debug, Clone)]
enum Node {
    T(Term),
    And(Vec<Node>),
    Or(Vec<Node>),
    Not(Box<Node>),
}

fn norm_slash(s: &str) -> String {
    s.replace('/', "\\")
}

fn is_date_key(k: &str) -> bool {
    matches!(k, "date" | "modified" | "dm" | "datemodified" | "datecreated" | "dc" | "created")
}

/// One word → a term (`None` = dropped: an empty or unreadable key value never
/// shows "nothing"). The `bool` says the next word was taken (`date:last week`).
fn term_of(raw: &str, quoted: bool, next: Option<&Tok>) -> (Option<Node>, bool) {
    let l = raw.to_lowercase();
    let t = |x: Term| Some(Node::T(x));
    if quoted {
        let path = l.contains(['\\', '/']);
        return (t(Term::Word(if path { norm_slash(&l) } else { l }, path)), false);
    }
    if let Some((k, v)) = l.split_once(':').filter(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_lowercase())) {
        let tb = tables();
        match k {
            "ext" | "type" => {
                let exts: Vec<String> = v.split([',', ';', '|']).map(|e| e.trim().trim_start_matches(['.', '*']).to_string()).filter(|e| !e.is_empty()).collect();
                return (if exts.is_empty() { None } else { t(Term::Type(exts)) }, false);
            }
            "kind" | "is" => {
                let mut exts = Vec::new();
                let mut isdir = None;
                for p in v.split([',', ';', '|']).filter(|p| !p.is_empty()) {
                    if tb.folder_words.iter().any(|w| w == p) {
                        isdir = Some(true);
                    } else if tb.file_words.iter().any(|w| w == p) {
                        isdir = Some(false);
                    } else if let Some(e) = tb.aliases.get(p).and_then(|a| tb.kinds.get(a)) {
                        exts.extend(e.iter().cloned());
                    }
                }
                if !exts.is_empty() {
                    return (t(Term::Type(exts)), false);
                }
                return (isdir.and_then(|d| t(Term::IsDir(d))), false);
            }
            _ => {}
        }
        if let Some(e) = tb.macros.get(k).and_then(|m| tb.kinds.get(m)) {
            let ty = Node::T(Term::Type(e.clone()));
            if v.is_empty() {
                return (Some(ty), false);
            }
            let rest: String = raw.chars().skip(k.chars().count() + 1).collect();
            return (Some(match term_of(&rest, false, None).0 {
                Some(inner) => Node::And(vec![ty, inner]),
                None => ty,
            }), false);
        }
        let some = |x: Term| if v.is_empty() { None } else { t(x) };
        match k {
            "path" => return (some(Term::Path(norm_slash(v))), false),
            "name" => return (some(Term::Name(v.to_string())), false),
            "folder" => return (if v.is_empty() { t(Term::IsDir(true)) } else { t(Term::Folder(norm_slash(v))) }, false),
            "game" => return (some(Term::Game(v.to_string())), false),
            "tag" | "tags" => return (some(Term::Never(v.to_string())), false),
            "size" => return (range_of(v, &size_point, true).and_then(|r| t(Term::Size(r))), false),
            "duration" | "length" | "len" => return (range_of(v, &dur_point, true).and_then(|_| t(Term::Never(v.to_string()))), false),
            "res" | "resolution" | "height" => return (range_of(v, &res_point, true).and_then(|_| t(Term::Never(v.to_string()))), false),
            // What the page sends (`diskQuery`: `mt:<from>..<to>`, ms on its local clock).
            "mt" | "ct" => {
                let r = v.split_once("..").and_then(|(a, b)| {
                    let ok = |s: &str| s.chars().all(|c| c.is_ascii_digit());
                    if !ok(a) || !ok(b) || (a.is_empty() && b.is_empty()) {
                        return None;
                    }
                    Some(Range { lo: a.parse().ok(), hi: b.parse().ok() })
                });
                return (r.and_then(|r| t(Term::Date(k == "ct", r))), false);
            }
            // Date words need the local clock, which the page has: it sends `mt:`/`ct:`.
            // One that gets here anyway is dropped (with its `last week` word).
            k if is_date_key(k) => {
                let took = matches!(v, "last" | "this") && matches!(next, Some(Tok::W(w, _)) if matches!(w.to_lowercase().as_str(), "week" | "month" | "year"));
                return (None, took);
            }
            _ => {}
        }
    }
    // The older single-sided forms (`mt>:<ms>`, `sz<:<bytes>`).
    for (key, created_or_size) in [("mt>:", false), ("mt<:", false), ("sz>:", true), ("sz<:", true)] {
        if let Some(n) = l.strip_prefix(key).filter(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())) {
            let n: f64 = n.parse().unwrap_or(0.0);
            let after = key.as_bytes()[2] == b'>';
            return (
                t(if created_or_size {
                    Term::Size(if after { Range { lo: Some(n), hi: None } } else { Range { lo: None, hi: Some(n + 1.0) } })
                } else {
                    Term::Date(false, if after { Range { lo: Some(n), hi: None } } else { Range { lo: None, hi: Some(n) } })
                }),
                false,
            );
        }
    }
    let b = l.as_bytes();
    let drive = b.len() >= 3 && b[0].is_ascii_lowercase() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/');
    let unc = b.len() >= 3 && b[0] == b'\\' && b[1] == b'\\' && b[2] != b'\\';
    if drive || unc {
        return (t(Term::Under(norm_slash(&l).trim_end_matches('\\').to_string())), false);
    }
    let dot = l.strip_prefix('*').unwrap_or(&l);
    if let Some(e) = dot.strip_prefix('.').filter(|e| (1..=8).contains(&e.len()) && e.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())) {
        return (t(Term::Type(vec![e.to_string()])), false);
    }
    if let Some(r) = bare_size(&l) {
        return (t(Term::Size(r)), false);
    }
    let path = l.contains(['\\', '/']);
    let v = if path { norm_slash(&l) } else { l };
    if v.contains(['*', '?']) {
        return (t(Term::Glob(v.chars().collect(), path)), false);
    }
    (t(Term::Word(v, path)), false)
}

/// In one AND list the positive type terms OR together (`.mp3 .wav` finds either).
fn merge_types(items: Vec<Node>) -> Vec<Node> {
    if items.iter().filter(|n| matches!(n, Node::T(Term::Type(_)))).count() < 2 {
        return items;
    }
    let mut all: Vec<String> = Vec::new();
    for n in &items {
        if let Node::T(Term::Type(e)) = n {
            for x in e {
                if !all.contains(x) {
                    all.push(x.clone());
                }
            }
        }
    }
    let mut out = Vec::new();
    let mut first = Some(all);
    for n in items {
        match n {
            Node::T(Term::Type(_)) => {
                if let Some(a) = first.take() {
                    out.push(Node::T(Term::Type(a)));
                }
            }
            n => out.push(n),
        }
    }
    out
}

struct Parser {
    toks: Vec<Tok>,
    i: usize,
}

impl Parser {
    /// and = or* (a space); `|` binds tighter.
    fn and(&mut self) -> Option<Node> {
        let mut items = Vec::new();
        while self.i < self.toks.len() && self.toks[self.i] != Tok::Rp {
            if self.toks[self.i] == Tok::Or {
                self.i += 1;
                continue;
            }
            if let Some(o) = self.or() {
                items.push(o);
            }
        }
        let mut m = merge_types(items);
        match m.len() {
            0 => None,
            1 => m.pop(),
            _ => Some(Node::And(m)),
        }
    }

    fn or(&mut self) -> Option<Node> {
        let mut parts: Vec<Node> = self.unary().into_iter().collect();
        while self.toks.get(self.i) == Some(&Tok::Or) {
            self.i += 1;
            parts.extend(self.unary());
        }
        match parts.len() {
            0 => None,
            1 => parts.pop(),
            _ => Some(Node::Or(parts)),
        }
    }

    fn unary(&mut self) -> Option<Node> {
        let t = self.toks.get(self.i)?.clone();
        self.i += 1;
        match t {
            Tok::Not => self.unary().map(|u| Node::Not(Box::new(u))),
            Tok::Lp => {
                let a = self.and();
                if self.toks.get(self.i) == Some(&Tok::Rp) {
                    self.i += 1;
                }
                a
            }
            Tok::W(w, q) => {
                let (node, took) = term_of(&w, q, self.toks.get(self.i));
                if took {
                    self.i += 1;
                }
                node
            }
            // A stray operator.
            _ => None,
        }
    }
}

/// A search as typed: the tree, plus what ranking and the PC search read.
#[derive(Debug, Clone, Default)]
pub struct Query {
    expr: Option<Node>,
    /// Positive plain words (ranking).
    words: Vec<String>,
    /// Positive terms (0 = nothing to look for).
    positive: usize,
    /// Letters typed in positive text terms (a PC-wide search wants 2+).
    typed: usize,
    /// A positive type, size, date or folder filter (enough for a PC-wide search).
    filtered: bool,
}

/// The same grammar as the page (src/lib/searchQuery.ts): words, `"phrases"`,
/// `a|b` / `a OR b` (tighter than a space), `NOT x` / `-x` / `!x`, `( )`,
/// wildcards, `.mp3 .wav` (types OR together), `ext:` `type:` `kind:` `is:` and
/// the `audio:`-style macros, `path:` `name:` `folder:` `game:`, a folder path
/// (`C:\Music`), bare sizes `>5mb` `10..50mb` and `size:`, dates as the page
/// sends them (`mt:<from>..<to>`, `ct:`, ms) and the older `mt>:` `sz<:` forms.
/// Clip facts (`tag:`, `duration:`, `res:`) never match a file on disk.
pub fn parse_query(q: &str) -> Query {
    let mut p = Parser { toks: lex(q), i: 0 };
    let expr = p.and();
    let mut out = Query::default();
    fn walk(n: &Node, neg: bool, o: &mut Query) {
        match n {
            Node::And(c) | Node::Or(c) => c.iter().for_each(|c| walk(c, neg, o)),
            Node::Not(c) => walk(c, !neg, o),
            Node::T(_) if neg => {}
            Node::T(t) => {
                o.positive += 1;
                match t {
                    Term::Word(v, false) | Term::Name(v) => {
                        o.words.push(v.clone());
                        o.typed += v.chars().count();
                    }
                    Term::Word(v, true) | Term::Path(v) | Term::Folder(v) | Term::Game(v) | Term::Never(v) => o.typed += v.chars().count(),
                    Term::Glob(g, _) => o.typed += g.iter().filter(|c| !matches!(c, '*' | '?' | '.' | '\\' | '/')).count(),
                    Term::Type(_) | Term::Size(_) | Term::Date(..) | Term::Under(_) => o.filtered = true,
                    Term::IsDir(_) => {}
                }
            }
        }
    }
    if let Some(e) = &expr {
        walk(e, false, &mut out);
    }
    out.expr = expr;
    out
}

/// What one entry offers the test (`None` = unknown: that term does not match).
struct Facts<'a> {
    lower: &'a str,
    dir: bool,
    /// Lower-cased, back slashes.
    path: Option<String>,
    size: Option<f64>,
    modified: Option<f64>,
    created: Option<f64>,
}

fn test(n: &Node, f: &Facts) -> bool {
    match n {
        Node::And(c) => c.iter().all(|c| test(c, f)),
        Node::Or(c) => c.iter().any(|c| test(c, f)),
        Node::Not(c) => !test(c, f),
        Node::T(t) => {
            let hay = |path: bool| if path { f.path.as_deref().unwrap_or(f.lower) } else { f.lower };
            match t {
                Term::Word(v, path) => hay(*path).contains(v.as_str()),
                Term::Glob(g, path) => glob(g, &hay(*path).chars().collect::<Vec<_>>()),
                Term::Type(exts) => !f.dir && f.lower.rfind('.').is_some_and(|i| i > 0 && exts.iter().any(|e| *e == f.lower[i + 1..])),
                Term::IsDir(d) => f.dir == *d,
                Term::Name(v) | Term::Game(v) => f.lower.contains(v.as_str()),
                Term::Path(v) => hay(true).contains(v.as_str()),
                Term::Folder(v) => f.path.as_deref().and_then(|p| p.rfind('\\').filter(|&i| i > 0).map(|i| p[..i].contains(v.as_str()))).unwrap_or(false),
                Term::Under(v) => f.path.as_deref().is_some_and(|p| p.starts_with(&format!("{v}\\"))),
                Term::Size(r) => !f.dir && r.has(f.size),
                Term::Date(created, r) => r.has(if *created { f.created } else { f.modified }),
                Term::Never(_) => false,
            }
        }
    }
}

impl Query {
    /// Nothing to look for yet (`-x` alone, or a key with no value).
    pub fn is_empty(&self) -> bool {
        self.positive == 0
    }

    /// This PC needs 2+ typed characters, or a filter (one letter matches half the disk).
    pub fn worth_a_pc_search(&self) -> bool {
        self.typed >= 2 || self.filtered
    }

    /// The whole test on an entry read from disk (name, path, size, dates; a
    /// size never matches a folder, an unknown time (0) never matches a date).
    pub fn matches_entry(&self, e: &FsEntry) -> bool {
        let lower = e.name.to_lowercase();
        let known = |ms: i64| (ms > 0).then_some(ms as f64);
        self.test(&Facts {
            lower: &lower,
            dir: e.dir,
            path: Some(e.path.replace('/', "\\").to_lowercase()),
            size: (!e.dir).then_some(e.size as f64),
            modified: known(e.modified_ms),
            created: known(e.created_ms),
        })
    }

    /// The name alone (`lower` is the lower-cased name; path, size and date terms do not match).
    pub fn matches(&self, lower: &str, dir: bool) -> bool {
        self.test(&Facts { lower, dir, path: None, size: None, modified: None, created: None })
    }

    fn test(&self, f: &Facts) -> bool {
        self.expr.as_ref().is_none_or(|e| test(e, f))
    }

    /// How good a hit is (higher first). `lower` is the lower-cased name, `depth`
    /// the number of folders above it, `now_ms` the clock.
    pub fn score(&self, lower: &str, dir: bool, depth: u32, modified_ms: i64, now_ms: i64) -> i32 {
        let (stem, ext) = match lower.rsplit_once('.') {
            Some((s, e)) if !dir && !s.is_empty() => (s, e),
            _ => (lower, ""),
        };
        let mut s: i32 = if self.words.is_empty() { 30 } else { 0 };
        for w in &self.words {
            s += if stem == w || lower == w {
                100
            } else if lower.starts_with(w.as_str()) {
                60
            } else if let Some(i) = lower.find(w.as_str()) {
                let before = lower[..i].chars().next_back();
                if before.is_some_and(|c| !c.is_alphanumeric()) {
                    40
                } else {
                    20
                }
            } else {
                0
            };
        }
        if is_media_ext(ext) {
            s += 8;
        }
        if dir {
            s += 4;
        }
        let age = now_ms.saturating_sub(modified_ms);
        const DAY: i64 = 86_400_000;
        s += if modified_ms <= 0 {
            0
        } else if age < 7 * DAY {
            10
        } else if age < 30 * DAY {
            5
        } else if age < 365 * DAY {
            2
        } else {
            0
        };
        s -= depth.min(12) as i32 * 2;
        s -= (lower.chars().count() / 16) as i32;
        s
    }
}

/// File kinds worth a lift in the ranking (Lastshot is about these).
pub fn is_media_ext(ext: &str) -> bool {
    matches!(
        ext,
        "mp4" | "mkv" | "mov" | "webm" | "avi" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "mp3" | "wav" | "flac" | "ogg" | "m4a" | "lsproj"
    )
}

/// `*` any run, `?` one character; the whole text.
fn glob(p: &[char], s: &[char]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while si < s.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == s[si]) {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = si;
            pi += 1;
        } else if let Some(st) = star {
            pi = st + 1;
            mark += 1;
            si = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// A folder link or junction (not looked into: it points somewhere else, maybe
/// back up). Cloud folders (OneDrive, Dropbox: a reparse point with a cloud
/// attribute) are real folders and are looked into.
#[cfg(windows)]
fn reparse(e: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata().map(|m| crate::pc_live::link_attrs(m.file_attributes())).unwrap_or(false)
}
#[cfg(not(windows))]
fn reparse(e: &std::fs::DirEntry) -> bool {
    e.file_type().map(|t| t.is_symlink()).unwrap_or(false)
}

pub(crate) fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase()
}

/// Roots that sit inside another root are dropped (their hits would repeat).
fn tidy_roots(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let list: Vec<(String, &PathBuf)> = roots.iter().map(|r| (norm(r), r)).filter(|(n, _)| seen.insert(n.clone())).collect();
    list.iter()
        .filter(|(n, _)| !list.iter().any(|(o, _)| o != n && n.starts_with(&format!("{o}\\"))))
        .map(|(_, r)| (*r).clone())
        .collect()
}

pub struct Opts {
    pub limit: usize,
    pub hidden: bool,
    pub threads: usize,
    /// The whole-PC rules (This PC live search): background priority, Windows'
    /// own folder at a drive's top and system names left out, the inside of
    /// `node_modules` not looked into (the same rules as the index).
    pub pc: bool,
    /// Folders (as [`norm`] gives them) not looked into: already searched.
    pub skip: Vec<String>,
    /// Live counts the page's "Searching ... N files checked" line reads (a heartbeat thread
    /// reads them every [`TICK_MS`], so a slow or dead folder still shows life).
    pub stats: Arc<Stats>,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { limit: 5000, hidden: false, threads: 4, pc: false, skip: Vec::new(), stats: Arc::new(Stats::default()) }
    }
}

/// How often a running search reports its progress (never one event per file).
pub const TICK_MS: u64 = 150;

/// What a search has done so far (shared between the walkers and the heartbeat).
#[derive(Default)]
pub struct Stats {
    /// Entries looked at (files and folders).
    pub scanned: AtomicU64,
    /// Folders opened.
    pub folders: AtomicU64,
    /// Folders that could not be opened (no access, gone, a dead network path).
    pub denied: AtomicU64,
    /// The folder most recently opened (what the line shows on a slow drive).
    pub at: Mutex<String>,
    /// The first folder that could not be opened.
    pub first_denied: Mutex<String>,
}

type Emit<'a> = &'a (dyn Fn(Vec<FsEntry>, u64, bool) + Sync);

/// Walks `roots` breadth-first with several threads, calling `emit(batch,
/// scanned, done)`. Returns when everything was read, the limit was reached or
/// `cancel` was set (the last call has `done = true`).
pub fn walk(roots: &[PathBuf], q: &Query, o: &Opts, cancel: &AtomicBool, emit: Emit) {
    // Background priority once per thread (the live This PC search).
    thread_local!(static BG: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });
    let queue: Mutex<VecDeque<(PathBuf, u32)>> = Mutex::new(tidy_roots(roots).into_iter().map(|r| (r, 0)).collect());
    let active = AtomicUsize::new(0);
    let found = AtomicUsize::new(0);
    let scanned = AtomicU64::new(0);
    let pending: Mutex<(Vec<FsEntry>, Instant)> = Mutex::new((Vec::new(), Instant::now()));
    let flush = |force: bool| {
        let batch = {
            let mut g = pending.lock().unwrap();
            if g.0.is_empty() || (!force && g.0.len() < 40 && g.1.elapsed() < Duration::from_millis(70)) {
                return;
            }
            g.1 = Instant::now();
            std::mem::take(&mut g.0)
        };
        emit(batch, scanned.load(Ordering::Relaxed), false);
    };
    std::thread::scope(|s| {
        for _ in 0..o.threads.max(1) {
            s.spawn(|| loop {
                if o.pc && !BG.with(|b| b.replace(true)) {
                    crate::pc_live::background_thread();
                }
                if cancel.load(Ordering::Relaxed) || found.load(Ordering::Relaxed) >= o.limit {
                    break;
                }
                let job = {
                    let mut g = queue.lock().unwrap();
                    match g.pop_front() {
                        Some(j) => {
                            active.fetch_add(1, Ordering::SeqCst);
                            Some(j)
                        }
                        None if active.load(Ordering::SeqCst) == 0 => break,
                        None => None,
                    }
                };
                let Some((dir, depth)) = job else {
                    flush(false);
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                };
                o.stats.folders.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut at) = o.stats.at.try_lock() {
                    *at = dir.to_string_lossy().into_owned();
                }
                let opened = std::fs::read_dir(&dir);
                if opened.is_err() && o.stats.denied.fetch_add(1, Ordering::Relaxed) == 0 {
                    *o.stats.first_denied.lock().unwrap() = dir.to_string_lossy().into_owned();
                }
                if let Ok(rd) = opened {
                    for e in rd.flatten() {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let Some(x) = entry_of(&e) else { continue };
                        scanned.fetch_add(1, Ordering::Relaxed);
                        o.stats.scanned.fetch_add(1, Ordering::Relaxed);
                        if x.hidden && !o.hidden {
                            continue;
                        }
                        if o.pc && (crate::pc_live::skip_name(&x.name) || (depth == 0 && x.dir && crate::pc_live::skip_top(&x.name))) {
                            continue;
                        }
                        let skipped = (o.pc && crate::pc_live::skip_inside(&x.name)) || (!o.skip.is_empty() && o.skip.contains(&norm(Path::new(&x.path))));
                        if x.dir && depth < MAX_DEPTH && !reparse(&e) && !skipped {
                            queue.lock().unwrap().push_back((PathBuf::from(&x.path), depth + 1));
                        }
                        if q.matches_entry(&x) {
                            if found.fetch_add(1, Ordering::Relaxed) >= o.limit {
                                break;
                            }
                            pending.lock().unwrap().0.push(x);
                        }
                    }
                }
                active.fetch_sub(1, Ordering::SeqCst);
                flush(false);
            });
        }
    });
    flush(true);
    emit(Vec::new(), scanned.load(Ordering::Relaxed), true);
}

/// Everything at once (tests, and callers that want a plain list).
pub fn search_all(roots: &[PathBuf], query: &str, limit: usize) -> Vec<FsEntry> {
    let q = parse_query(query);
    if q.is_empty() {
        return Vec::new();
    }
    let out = Mutex::new(Vec::new());
    walk(roots, &q, &Opts { limit, ..Opts::default() }, &AtomicBool::new(false), &|b, _, _| out.lock().unwrap().extend(b));
    out.into_inner().unwrap()
}

#[derive(Serialize, Clone)]
struct Batch {
    id: u64,
    items: Vec<FsEntry>,
    scanned: u64,
    folders: u64,
    denied: u64,
    /// The folder being read (on the last event: the first one that could not be opened).
    at: String,
    done: bool,
}

/// Runs `work` while a second thread calls `beat` every [`TICK_MS`] (until `work` returns or `cancel` is set).
pub fn with_heartbeat(cancel: &AtomicBool, beat: impl Fn() + Sync, work: impl FnOnce()) {
    let over = AtomicBool::new(false);
    std::thread::scope(|s| {
        s.spawn(|| 'beat: loop {
            // Short sleeps, so the last event is never held back by the beat.
            for _ in 0..TICK_MS / 10 {
                std::thread::sleep(Duration::from_millis(10));
                if over.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed) {
                    break 'beat;
                }
            }
            beat();
        });
        work();
        over.store(true, Ordering::Relaxed);
    });
}

fn batch(id: u64, items: Vec<FsEntry>, scanned: u64, st: &Stats, done: bool) -> Batch {
    let denied = st.denied.load(Ordering::Relaxed);
    let at = if done && denied > 0 { st.first_denied.lock().unwrap().clone() } else { st.at.lock().map(|a| a.clone()).unwrap_or_default() };
    Batch { id, items, scanned: scanned.max(st.scanned.load(Ordering::Relaxed)), folders: st.folders.load(Ordering::Relaxed), denied, at, done }
}

fn running() -> &'static Mutex<HashMap<u64, Arc<AtomicBool>>> {
    static R: OnceLock<Mutex<HashMap<u64, Arc<AtomicBool>>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Starts a streamed search and answers at once. Hits arrive as `EVT_SEARCH` events with this `id`.
#[tauri::command]
pub fn fs_search_start(app: AppHandle, id: u64, roots: Vec<String>, query: String, limit: Option<u32>, hidden: Option<bool>, pc: Option<bool>) {
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut r = running().lock().unwrap();
        // Keeps the table small if a page forgot to cancel.
        if r.len() > 64 {
            for f in r.values() {
                f.store(true, Ordering::Relaxed);
            }
            r.clear();
        }
        r.insert(id, flag.clone());
    }
    let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    let limit = limit.unwrap_or(5000).clamp(1, 50_000) as usize;
    let hidden = hidden.unwrap_or(false);
    std::thread::Builder::new()
        .name("fs-search".into())
        .spawn(move || {
            let q = parse_query(&query);
            let pc = pc.unwrap_or(false);
            let stats = Arc::new(Stats::default());
            if q.is_empty() || (pc && !q.worth_a_pc_search()) {
                let _ = app.emit(EVT_SEARCH, batch(id, Vec::new(), 0, &stats, true));
            } else {
                // The heartbeat: progress every TICK_MS even while every walker waits on a slow folder.
                with_heartbeat(&flag, || { let _ = app.emit(EVT_SEARCH, batch(id, Vec::new(), 0, &stats, false)); }, || {
                if pc {
                    // This PC without the index: your own folders first, then every chosen drive.
                    let phases = crate::pc_live::live_phases(&app);
                    crate::pc_live::live_search(&phases, &q, limit, &flag, &stats, &|items, scanned, done| {
                        if !done {
                            let _ = app.emit(EVT_SEARCH, batch(id, items, scanned, &stats, false));
                        }
                    });
                } else {
                    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 4);
                    walk(&roots, &q, &Opts { limit, hidden, threads, stats: stats.clone(), ..Opts::default() }, &flag, &|items, scanned, done| {
                        // The walk's own last call is replaced by the one below, sent after the heartbeat stopped.
                        if !done {
                            let _ = app.emit(EVT_SEARCH, batch(id, items, scanned, &stats, false));
                        }
                    });
                }
                });
                let _ = app.emit(EVT_SEARCH, batch(id, Vec::new(), 0, &stats, true));
            }
            running().lock().unwrap().remove(&id);
        })
        .ok();
}

#[tauri::command]
pub fn fs_search_cancel(id: u64) {
    if let Some(f) = running().lock().unwrap().remove(&id) {
        f.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-fssearch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for f in [
            "Holiday Videos/2024 Beach/sunset beach.mp4",
            "Holiday Videos/beach_clip.mp4",
            "Projects/Notes/todo list.txt",
            "Projects/Game Mods/skins/red_skin.png",
            "Projects/Game Mods/skins/blue_skin.PNG",
            "top level.png",
        ] {
            let p = d.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "x").unwrap();
        }
        d
    }

    fn names(r: &[FsEntry]) -> Vec<String> {
        let mut v: Vec<String> = r.iter().map(|e| e.name.clone()).collect();
        v.sort();
        v
    }

    #[test]
    fn finds_folders_and_files_by_partial_name_in_any_case() {
        let d = tree("a");
        let s = |q: &str| names(&search_all(std::slice::from_ref(&d), q, 100));
        assert_eq!(s("BEACH"), ["2024 Beach", "beach_clip.mp4", "sunset beach.mp4"]);
        assert!(s("game skin").is_empty(), "every word must be in one name");
        assert_eq!(s("\"todo list\""), ["todo list.txt"]);
        assert_eq!(s("skins"), ["skins"]);
        assert_eq!(s("sun beach"), ["sunset beach.mp4"]);
    }

    #[test]
    fn wildcards_extensions_kinds_and_exclusions() {
        let d = tree("b");
        let s = |q: &str| names(&search_all(std::slice::from_ref(&d), q, 100));
        assert_eq!(s("*.mp4"), ["beach_clip.mp4", "sunset beach.mp4"]);
        assert_eq!(s("ext:png"), ["blue_skin.PNG", "red_skin.png", "top level.png"]);
        assert_eq!(s("ext:png,txt skin"), ["blue_skin.PNG", "red_skin.png"]);
        assert_eq!(s("is:folder"), ["2024 Beach", "Game Mods", "Holiday Videos", "Notes", "Projects", "skins"]);
        assert_eq!(s("beach -sunset is:file"), ["beach_clip.mp4"]);
        assert_eq!(s("r?d_skin.*"), ["red_skin.png"]);
        assert!(s("   ").is_empty());
    }

    #[test]
    fn limit_and_cancel() {
        let d = tree("c");
        assert_eq!(search_all(std::slice::from_ref(&d), "e", 2).len(), 2);
        let stop = AtomicBool::new(true);
        let n = Mutex::new(0usize);
        walk(std::slice::from_ref(&d), &parse_query("e"), &Opts { limit: 100, threads: 2, ..Opts::default() }, &stop, &|b, _, _| *n.lock().unwrap() += b.len());
        assert_eq!(*n.lock().unwrap(), 0);
    }

    fn file(name: &str, dir: bool, size: u64, modified_ms: i64) -> FsEntry {
        FsEntry { name: name.into(), path: format!("C:\\x\\{name}"), dir, size, modified_ms, created_ms: 0, hidden: false, readonly: false }
    }

    #[test]
    fn size_and_date_filters() {
        let q = parse_query("clip size:>1mb");
        assert!(q.matches_entry(&file("clip.mp4", false, 2 << 20, 0)));
        assert!(!q.matches_entry(&file("clip.mp4", false, 1000, 0)));
        assert!(!q.matches_entry(&file("clip", true, 0, 0)), "a size filter leaves folders out");
        let q = parse_query("size:large");
        assert!(q.matches_entry(&file("a.bin", false, 200 << 20, 0)));
        assert!(!q.matches_entry(&file("a.bin", false, 2 << 30, 0)));
        let q = parse_query("x mt>:1000 mt<:2000");
        assert!(q.matches_entry(&file("x.txt", false, 0, 1500)));
        assert!(!q.matches_entry(&file("x.txt", false, 0, 999)));
        assert!(!q.matches_entry(&file("x.txt", false, 0, 2000)));
        assert!(!parse_query("x mt:1000..").matches_entry(&file("x.txt", false, 0, 0)), "an unknown time never passes a date");
        assert!(!parse_query("sz>:5").is_empty(), "a filter alone is a search");
        assert!(parse_query("-x").is_empty() && parse_query("size:").is_empty() && parse_query("date:today").is_empty(), "nothing to look for");
        assert_eq!(parse_size("1.5 GB"), Some(1_610_612_736));
        assert_eq!(parse_size("20k"), Some(20_480));
        assert_eq!(parse_size("nope"), None);
        assert!(parse_query("game:valorant").matches("valorant 2026-11-30.mp4", false));
        assert!(!parse_query("a").worth_a_pc_search() && parse_query("ab").worth_a_pc_search() && parse_query(".mp3").worth_a_pc_search() && parse_query(">5mb").worth_a_pc_search());
        // Odd input is text, never a panic.
        for q in ["(", ")", "((a", "a)", "\"", "-", "!", "|", "a||b", "-(", "OR", "NOT", "ext:", "kind:|", "..", ">", "10..", "..5mb", "size:..", "mt:..", "c:", "\\\\", "ü.MP3", "日本語 *?"] {
            let _ = parse_query(q).matches_entry(&file("a.mp3", false, 1, 1));
        }
    }

    /// Every row of the page's case table (src/lib/search-cases.json): `disk ?? q`
    /// on disk facts only (name, path, dir, size, modified, created), expecting `diskHits ?? hits`.
    #[test]
    fn the_shared_case_table() {
        let t: serde_json::Value = serde_json::from_str(include_str!("../../src/lib/search-cases.json")).unwrap();
        let ms = |v: &serde_json::Value| v.as_f64().map_or(0, |x| x as i64);
        let files: Vec<FsEntry> = t["fixtures"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| FsEntry {
                name: f["name"].as_str().unwrap().into(),
                path: f["path"].as_str().unwrap().into(),
                dir: f["dir"].as_bool().unwrap(),
                size: f["size"].as_u64().unwrap_or(0),
                modified_ms: ms(&f["modified"]),
                created_ms: ms(&f["created"]),
                hidden: false,
                readonly: false,
            })
            .collect();
        let mut bad = Vec::new();
        let cases = t["cases"].as_array().unwrap();
        for c in cases {
            let sent = c.get("disk").unwrap_or(&c["q"]).as_str().unwrap();
            let want: Vec<&str> = c.get("diskHits").unwrap_or(&c["hits"]).as_array().unwrap().iter().map(|x| x.as_str().unwrap()).collect();
            let q = parse_query(sent);
            let got: Vec<&str> = files.iter().filter(|f| q.matches_entry(f)).map(|f| f.name.as_str()).collect();
            if got != want {
                bad.push(format!("{sent:?}: got {got:?}, want {want:?}"));
            }
        }
        assert!(cases.len() >= 50, "the table has its rows");
        assert!(bad.is_empty(), "{} of {} cases differ:
{}", bad.len(), cases.len(), bad.join("
"));
    }

    #[test]
    fn ranking_prefers_exact_then_start_then_word_start() {
        let q = parse_query("beach");
        let now = 1_000_000_000_000;
        let s = |n: &str, depth| q.score(n, false, depth, 0, now);
        assert!(s("beach.mp4", 3) > s("beach day.mp4", 3));
        assert!(s("beach day.txt", 3) > s("sunny beach.txt", 3));
        assert!(s("sunny beach.txt", 3) > s("sunnybeach.txt", 3));
        assert!(s("beach.txt", 1) > s("beach.txt", 9), "shallow first");
        assert!(q.score("beach.txt", false, 3, now - 1000, now) > q.score("beach.txt", false, 3, 1, now), "recent first");
    }

    #[test]
    fn overlapping_roots_do_not_repeat_hits() {
        let d = tree("d");
        let inner = d.join("Projects");
        assert_eq!(search_all(&[d.clone(), inner], "skin", 100).len(), 3);
    }

    /// Progress is a heartbeat: events with no hits at a steady rate (never one per file), the
    /// counts only go up, and the last event (done) comes after all of them.
    #[test]
    fn heartbeat_reports_progress_and_ends_last() {
        let d = tree("beat");
        for i in 0..40 {
            let sub = d.join(format!("deep{i}"));
            std::fs::create_dir_all(&sub).unwrap();
            for f in 0..50 {
                std::fs::write(sub.join(format!("f{f}.dat")), "").unwrap();
            }
        }
        let st = Arc::new(Stats::default());
        let beats = Mutex::new(Vec::<u64>::new());
        let hits = Mutex::new(0usize);
        with_heartbeat(
            &AtomicBool::new(false),
            || beats.lock().unwrap().push(st.scanned.load(Ordering::Relaxed)),
            || {
                // Slow the walk down so several ticks happen (a slow drive).
                walk(std::slice::from_ref(&d), &parse_query("zzzznomatch"), &Opts { threads: 1, stats: st.clone(), ..Opts::default() }, &AtomicBool::new(false), &|b, _, _| {
                    *hits.lock().unwrap() += b.len();
                    std::thread::sleep(Duration::from_millis(1));
                });
                std::thread::sleep(Duration::from_millis(TICK_MS * 3));
            },
        );
        let b = beats.into_inner().unwrap();
        assert!(b.len() >= 2 && b.len() <= 8, "ticks {b:?}");
        assert!(b.windows(2).all(|w| w[0] <= w[1]), "counts only grow {b:?}");
        assert_eq!(*hits.lock().unwrap(), 0);
        assert!(st.scanned.load(Ordering::Relaxed) >= 40 + 40 * 50, "every entry counted");
        assert!(st.folders.load(Ordering::Relaxed) >= 41);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A folder that cannot be opened is counted, not hidden.
    #[test]
    fn unreadable_roots_are_counted_as_denied() {
        let st = Arc::new(Stats::default());
        let gone = std::env::temp_dir().join("lastshot-fssearch-does-not-exist-xyz");
        walk(&[gone.clone()], &parse_query("a"), &Opts { stats: st.clone(), ..Opts::default() }, &AtomicBool::new(false), &|_, _, _| {});
        assert_eq!(st.denied.load(Ordering::Relaxed), 1);
        assert_eq!(*st.first_denied.lock().unwrap(), gone.to_string_lossy());
    }

    /// `LASTSHOT_BIG_DIR=<folder> cargo test --lib real_folder_progress -- --ignored --nocapture`: a real big folder.
    /// Prints every progress event with its time; then a run cancelled after 10% of the time; and checks
    /// that a query nothing matches ends with zero hits, and the done event is the last and only one.
    #[test]
    #[ignore]
    fn real_folder_progress() {
        let Ok(dir) = std::env::var("LASTSHOT_BIG_DIR") else { return };
        let root = PathBuf::from(dir);
        let run = |cancel_after: Option<Duration>| {
            let st = Arc::new(Stats::default());
            let cancel = AtomicBool::new(false);
            let t0 = Instant::now();
            let ev = Mutex::new(Vec::<(u128, u64, u64, usize)>::new());
            let last_done = AtomicBool::new(false);
            std::thread::scope(|s| {
                if let Some(a) = cancel_after {
                    let c = &cancel;
                    s.spawn(move || {
                        std::thread::sleep(a);
                        c.store(true, Ordering::Relaxed);
                    });
                }
                with_heartbeat(
                    &cancel,
                    || ev.lock().unwrap().push((t0.elapsed().as_millis(), st.scanned.load(Ordering::Relaxed), st.folders.load(Ordering::Relaxed), 0)),
                    || {
                        walk(std::slice::from_ref(&root), &parse_query("qqzzxx_no_such_name"), &Opts { stats: st.clone(), ..Opts::default() }, &cancel, &|b, sc, done| {
                            assert!(b.is_empty(), "a query nothing matches found something");
                            if done {
                                last_done.store(true, Ordering::Relaxed);
                                let _ = sc;
                            }
                        });
                    },
                );
            });
            let ev = ev.into_inner().unwrap();
            (t0.elapsed(), st.scanned.load(Ordering::Relaxed), st.folders.load(Ordering::Relaxed), ev, last_done.load(Ordering::Relaxed))
        };
        let (full_t, full_n, full_f, ev, done) = run(None);
        println!("FULL: {full_n} entries, {full_f} folders in {full_t:?}; {} progress events", ev.len());
        for e in ev.iter().step_by((ev.len() / 12).max(1)) {
            println!("  t={}ms scanned={} folders={}", e.0, e.1, e.2);
        }
        if ev.len() > 1 {
            let gaps: Vec<u128> = ev.windows(2).map(|w| w[1].0 - w[0].0).collect();
            println!("  event gaps ms: min {} max {} (target {})", gaps.iter().min().unwrap(), gaps.iter().max().unwrap(), TICK_MS);
        }
        assert!(done, "no done event");
        let cut = full_t.mul_f32(0.1);
        let (t, n, _f, _ev, _d) = run(Some(cut));
        println!("CANCELLED at {cut:?}: walk returned after {t:?} with {n} of {full_n} entries ({}%)", n * 100 / full_n.max(1));
        assert!(n < full_n, "cancel did not stop the walk early");
        assert!(t < cut + Duration::from_millis(500), "cancel took too long to stop");
    }

    /// `cargo test --lib big_tree -- --ignored --nocapture`: 100k files, how fast hits come.
    #[test]
    #[ignore]
    fn big_tree_speed() {
        let d = std::env::temp_dir().join(format!("lastshot-fssearch-big-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for a in 0..100 {
            for b in 0..10 {
                let dir = d.join(format!("group {a}")).join(format!("set {b}"));
                std::fs::create_dir_all(&dir).unwrap();
                for f in 0..100 {
                    std::fs::write(dir.join(format!("file_{a}_{b}_{f}.dat")), "").unwrap();
                }
            }
        }
        std::fs::write(d.join("group 99").join("set 9").join("needle target.mp4"), "").unwrap();
        let t0 = Instant::now();
        let first = Mutex::new(None::<Duration>);
        let n = Mutex::new(0usize);
        walk(std::slice::from_ref(&d), &parse_query("needle"), &Opts::default(), &AtomicBool::new(false), &|b, _, _| {
            if !b.is_empty() {
                first.lock().unwrap().get_or_insert(t0.elapsed());
                *n.lock().unwrap() += b.len();
            }
        });
        println!("100k files: first hit {:?}, finished {:?}, hits {}", first.lock().unwrap(), t0.elapsed(), n.lock().unwrap());
        let t1 = Instant::now();
        let all = search_all(std::slice::from_ref(&d), "file_5_", 5000);
        println!("many hits (cap 5000): {} in {:?}", all.len(), t1.elapsed());
        let _ = std::fs::remove_dir_all(&d);
        assert_eq!(*n.lock().unwrap(), 1);
    }
}
