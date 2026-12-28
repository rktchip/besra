// Besra-authored single-parse AST signal enricher (MIT License — Copyright 2026 Besra Contributors).
// Reuses the already-parsed tree_sitter::Tree across all 13 Besra languages (0 duplicate parses)
// to emit normalized clone hashes, 3-gram FNV-1a shingles, 4-band MinHash LSH bands,
// per-language loop_io sites, paramSpec/callSites (broken_call), hygieneIssues, constValue,
// C/C++ includes, and CUDA kernel launch calls.

use crate::buffers::{
    EDGE_KINDS, EDGE_ROW_SIZE, EmitOut, NODE_KINDS, NODE_ROW_SIZE, NONE, REF_ROW_SIZE,
};
use napi_derive::napi;
use regex::Regex;
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;
use tree_sitter::{Node, Tree};

const META_NODE_COUNT: usize = 4;
const META_EDGE_COUNT: usize = 8;
const META_REF_COUNT: usize = 12;
const META_ERRORS_OFF: usize = 20;

const MINHASH_SEEDS: [u32; 8] = [
    0x811c9dc5, 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d,
    0x27d4eb2f, 0x165667b1, 0x9e3779b9, 0x7f4a7c15,
];

#[napi(object)]
#[derive(Clone)]
pub struct BesraParamSpecOut {
    pub params: Vec<String>,
    pub min_args: u32,
    pub max_args: Option<u32>,
    pub has_kwargs: bool,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraSymbolOut {
    pub fqn: String,
    pub name: String,
    pub kind: String,
    pub signature: String,
    pub start_line: u32,
    pub end_line: u32,
    pub is_exported: bool,
    pub loc: u32,
    pub body_hash: Option<String>,
    pub norm_ast_hash: Option<String>,
    pub shingles: Option<Vec<String>>,
    pub lsh_bands: Option<String>,
    pub const_value: Option<String>,
    pub param_spec: Option<BesraParamSpecOut>,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraEdgeOut {
    pub from_symbol_fqn: Option<String>,
    pub to_fqn: String,
    pub kind: String,
    pub line: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraIncludeOut {
    pub path: String,
    pub line: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraLoopIoOut {
    pub symbol_fqn: Option<String>,
    pub line: u32,
    pub io_kind: String,
    pub snippet: String,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraHygieneIssueOut {
    pub kind: String,
    pub line: u32,
    pub snippet: String,
}

#[napi(object)]
#[derive(Clone)]
pub struct BesraCallSiteOut {
    pub callee_name: String,
    pub positional_count: u32,
    pub keyword_names: Vec<String>,
    pub has_star_args: bool,
    pub has_double_star: bool,
    pub line: u32,
}

#[napi(object)]
pub struct BesraExtractResult {
    pub parse_error: Option<String>,
    pub is_cuda: bool,
    pub is_client_directive: bool,
    pub symbols: Vec<BesraSymbolOut>,
    pub edges: Vec<BesraEdgeOut>,
    pub includes: Vec<BesraIncludeOut>,
    pub loop_io_sites: Vec<BesraLoopIoOut>,
    pub hygiene_issues: Vec<BesraHygieneIssueOut>,
    pub call_sites: Vec<BesraCallSiteOut>,
    pub content_hash: Option<String>,
    pub loc: Option<u32>,
    pub byte_size: Option<u32>,
}

pub fn sha1_hex_full(text: &str) -> String {
    let digest = Sha1::digest(text.as_bytes());
    let mut out = String::with_capacity(40);
    for b in &digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn recv_ts_bind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?:(?:const|let|var|private|public|protected|readonly)\s+)?([A-Za-z_]\w*)\s*:\s*(?:Readonly<)?([A-Z][A-Za-z0-9_]*)\b|\b([A-Za-z_]\w*)\s*=\s*new\s+([A-Z][A-Za-z0-9_]*)\s*[<(]").unwrap()
    })
}

fn recv_py_bind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b([A-Za-z_]\w*)\s*:\s*(?:(?:Optional|Annotated|Final|ClassVar)\[)?([A-Z][A-Za-z0-9_]*)\b|(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(").unwrap()
    })
}

fn recv_cpp_bind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b(?:std::(?:unique_ptr|shared_ptr|weak_ptr)<)?([A-Z][A-Za-z0-9_:]*)[>&*\s]+([a-z_][A-Za-z0-9_]*)\b").unwrap()
    })
}

fn recv_rs_bind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b([a-z_][A-Za-z0-9_]*)\s*:\s*(?:&(?:mut\s+)?|(?:Box|Arc|Rc|Mutex|RwLock|RefCell|Option)<)*([A-Z][A-Za-z0-9_]*)\b|\blet\s+(?:mut\s+)?([a-z_][A-Za-z0-9_]*)\s*=\s*([A-Z][A-Za-z0-9_]*)::(?:new|default|open|from|connect|build)\b").unwrap()
    })
}

fn recv_call_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\.|->)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(").unwrap())
}

fn extract_owner_type(fqn: &str) -> Option<&str> {
    let tail = fqn.split('#').next_back().unwrap_or(fqn);
    if let Some((owner, _)) = tail.rsplit_once("::") {
        let cls = owner.rsplit_once("::").map(|(_, c)| c).unwrap_or(owner);
        if !cls.is_empty() && cls.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
            return Some(cls);
        }
    }
    if let Some((owner, _)) = tail.rsplit_once('.') {
        let cls = owner.rsplit_once('.').map(|(_, c)| c).unwrap_or(owner);
        if !cls.is_empty() && cls.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
            return Some(cls);
        }
    }
    None
}

fn strip_string_literals(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' || ch == '\'' {
            let quote = ch;
            out.push(quote);
            out.push(quote);
            while let Some(inner) = chars.next() {
                if inner == '\\' {
                    let _ = chars.next();
                    continue;
                }
                if inner == quote {
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn collect_receiver_type_bindings(raw_content: &str, language: &str) -> HashMap<String, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    let re = match language {
        "typescript" | "tsx" | "javascript" | "jsx" => recv_ts_bind_re(),
        "python" => recv_py_bind_re(),
        "c" | "cpp" => recv_cpp_bind_re(),
        "rust" => recv_rs_bind_re(),
        _ => return map,
    };
    let is_cpp = language == "c" || language == "cpp";
    for line in raw_content.lines().take(2000) {
        let t = line.trim();
        if t.is_empty() || t.len() > 300 || t.starts_with("//") || t.starts_with('#') || t.starts_with('*') {
            continue;
        }
        // Fast byte prefilter before running regexes on every line.
        if is_cpp {
            if !t.bytes().any(|b| b.is_ascii_uppercase()) || !t.contains(' ') {
                continue;
            }
        } else if language == "rust" {
            if (!t.contains(':') && !t.contains("::")) || !t.bytes().any(|b| b.is_ascii_uppercase()) {
                continue;
            }
        } else if !t.contains(':') && !t.contains("new ") && !t.contains('(') {
            continue;
        }
        for cap in re.captures_iter(t) {
            let (var, ty) = if is_cpp {
                match (cap.get(2), cap.get(1)) {
                    (Some(v), Some(ty)) => (v.as_str(), ty.as_str()),
                    _ => continue,
                }
            } else if let (Some(v), Some(ty)) = (cap.get(1), cap.get(2)) {
                (v.as_str(), ty.as_str())
            } else if let (Some(v), Some(ty)) = (cap.get(3), cap.get(4)) {
                (v.as_str(), ty.as_str())
            } else {
                continue;
            };
            if var.len() < 2
                || ty.len() < 2
                || matches!(
                    ty,
                    "String"
                        | "Number"
                        | "Boolean"
                        | "Object"
                        | "Array"
                        | "Promise"
                        | "Map"
                        | "Set"
                        | "Error"
                        | "Date"
                        | "Vec"
                        | "Option"
                        | "Result"
                        | "Dict"
                        | "List"
                        | "Tuple"
                        | "Any"
                        | "Self"
                        | "None"
                        | "True"
                        | "False"
                        | "Path"
                        | "Exception"
                        | "ValueError"
                        | "TypeError"
                        | "KeyError"
                        | "RuntimeError"
                        | "AttributeError"
                        | "OSError"
                        | "IOError"
                        | "NotImplementedError"
                        | "MagicMock"
                        | "Mock"
                        | "AsyncMock"
                        | "Callable"
                        | "Iterable"
                        | "Iterator"
                        | "Sequence"
                        | "Mapping"
                        | "Union"
                        | "Literal"
                        | "TypeVar"
                        | "Final"
                        | "ClassVar"
                        | "Protocol"
                        | "Generic"
                        | "Optional"
                        | "Annotated"
                        | "NULL"
                        | "CUDA"
                        | "MAX"
                        | "MIN"
                )
            {
                continue;
            }
            if matches!(var, "if" | "for" | "while" | "return" | "const" | "let" | "var" | "fn" | "def" | "class" | "struct" | "in" | "as") {
                continue;
            }
            let short_ty = ty.rsplit_once("::").map(|(_, c)| c).unwrap_or(ty);
            map.entry(var.to_string()).or_insert_with(|| short_ty.to_string());
            if map.len() >= 128 {
                return map;
            }
        }
    }
    map
}

fn sha1_16(text: &str) -> String {
    let digest = Sha1::digest(text.as_bytes());
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn fnv1a_32(input: &str, seed: u32) -> u32 {
    let mut h = seed;
    for cu in input.encode_utf16() {
        h ^= cu as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

fn is_ident_node(kind: &str) -> bool {
    matches!(
        kind,
        "identifier"
            | "type_identifier"
            | "field_identifier"
            | "property_identifier"
            | "shorthand_field_identifier"
            | "namespace_identifier"
            | "name"
            | "simple_identifier"
            | "variable_name"
    )
}

fn is_comment_node(kind: &str) -> bool {
    matches!(
        kind,
        "comment" | "line_comment" | "block_comment" | "doc_comment" | "documentation_comment"
    )
}

fn normalized_php_ast_tokens(node: Node, src: &str) -> Vec<String> {
    let mut tokens = Vec::with_capacity(64);
    fn walk(n: Node, src: &str, out: &mut Vec<String>) {
        let k = n.kind();
        if k == "comment" || k == "text" {
            return;
        }
        if k == "variable_name" {
            out.push("$VAR".to_string());
            return;
        }
        out.push(k.to_string());
        if n.named_child_count() == 0 && matches!(k, "integer" | "float" | "string_content") {
            out.push(src[n.byte_range()].to_string());
        }
        for i in 0..n.named_child_count() {
            if let Some(ch) = n.named_child(i) {
                walk(ch, src, out);
            }
        }
    }
    walk(node, src, &mut tokens);
    tokens
}

fn normalized_ast_tokens(node: Node, src: &str, lang: &str, max_tokens: usize) -> Vec<String> {
    if lang == "php" {
        return normalized_php_ast_tokens(node, src);
    }
    let mut tokens = Vec::with_capacity(64);
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if tokens.len() >= max_tokens {
            break;
        }
        let kind = cur.kind();
        if is_comment_node(kind) {
            continue;
        }
        if is_ident_node(kind) {
            tokens.push("ID".to_string());
            continue;
        }
        tokens.push(kind.to_string());
        let count = cur.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = cur.named_child(i) {
                stack.push(ch);
            }
        }
    }
    tokens
}

fn compute_shingles_and_bands(tokens: &[String]) -> Option<(Vec<String>, String)> {
    const K: usize = 3;
    if tokens.len() < K + 3 {
        return None;
    }
    let mut set = BTreeSet::new();
    for i in 0..=(tokens.len() - K) {
        let gram = format!("{},{},{}", tokens[i], tokens[i + 1], tokens[i + 2]);
        set.insert(format!("{:08x}", fnv1a_32(&gram, 0x811c9dc5)));
        if set.len() >= 96 {
            break;
        }
    }
    if set.len() < 4 {
        return None;
    }
    let shingles: Vec<String> = set.into_iter().collect();
    let mut mins = [u32::MAX; 8];
    for sh in &shingles {
        for (s, seed) in MINHASH_SEEDS.iter().enumerate() {
            let h = fnv1a_32(sh, *seed);
            if h < mins[s] {
                mins[s] = h;
            }
        }
    }
    let mut bands = Vec::with_capacity(4);
    for b in 0..4 {
        let v = mins[b * 2] ^ mins[b * 2 + 1].wrapping_mul(0x9e3779b1);
        bands.push(format!("b{b}:{v:08x}"));
    }
    Some((shingles, bands.join(" ")))
}

fn io_re_for_lang(lang: &str) -> &'static Regex {
    static CPP_RE: OnceLock<Regex> = OnceLock::new();
    static PY_RE: OnceLock<Regex> = OnceLock::new();
    static GO_RE: OnceLock<Regex> = OnceLock::new();
    static RS_RE: OnceLock<Regex> = OnceLock::new();
    static CS_RE: OnceLock<Regex> = OnceLock::new();
    static PHP_RE: OnceLock<Regex> = OnceLock::new();
    static JVM_RE: OnceLock<Regex> = OnceLock::new();
    static JS_RE: OnceLock<Regex> = OnceLock::new();

    match lang {
        "c" | "cpp" => CPP_RE.get_or_init(|| {
            Regex::new(r"\b(?:fopen|fread|fwrite|send|recv|connect|curl_easy_perform|sqlite3_exec|sqlite3_step|PQexec)\s*\(").unwrap()
        }),
        "python" => PY_RE.get_or_init(|| {
            Regex::new(r"(?:\.(?:execute|executemany|fetchone|fetchall|scalar|scalars|query)\s*\(|\bsession\.(?:get|execute|query|scalar)|\.objects\.(?:get|filter|all|create|update|delete)|\b(?:requests|httpx)\.(?:get|post|put|delete|patch|request)|\baiohttp\.|\burllib\.|\b(?:openai|anthropic)\.)").unwrap()
        }),
        "go" => GO_RE.get_or_init(|| {
            Regex::new(r"(?:\.(?:Query|QueryRow|Exec|Find|First|Create|Save|Update|Delete)\s*\(|\bhttp\.(?:Get|Post|Do)\s*\(|\bclient\.Do\s*\()").unwrap()
        }),
        "rust" => RS_RE.get_or_init(|| {
            Regex::new(r"(?:\bsqlx::|\bdiesel::|\.(?:execute|fetch_all|fetch_one|fetch_optional|load|send)\s*\(|\breqwest::)").unwrap()
        }),
        "csharp" => CS_RE.get_or_init(|| {
            Regex::new(r"(?:\b(?:SaveChanges|SaveChangesAsync|ToList|ToListAsync|FirstOrDefault|FirstOrDefaultAsync|FromSql|ExecuteSql|GetAsync|PostAsync|SendAsync)\s*\(|\bHttpClient\.)").unwrap()
        }),
        "php" => PHP_RE.get_or_init(|| {
            Regex::new(r"(?:\bDB::|::(?:where|find|all|query)\s*\(|->(?:first|get|find|save|update|delete|query|execute|customer|activities|deals)\s*\(|\bHttp::|\bcurl_exec\s*\()").unwrap()
        }),
        "java" | "kotlin" => JVM_RE.get_or_init(|| {
            Regex::new(r"(?:Dao\b|\.(?:enqueue|execute|query|findBy|save|insert|update|delete)\s*\(|\b(?:Retrofit|OkHttp|HttpURLConnection))").unwrap()
        }),
        _ => JS_RE.get_or_init(|| {
            Regex::new(r"(?:\bfetch\s*\(|\baxios\.|\.(?:queryRaw|executeRaw|findMany|findUnique|findFirst|collection)\s*\(|\bpb\.|\bdb\.(?:select|insert|update|delete)|\b(?:openai|anthropic)\.)").unwrap()
        }),
    }
}

fn env_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]{1,})|\bos\.(?:getenv|environ\.get)\s*\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|\bos\.environ\[\s*['"]([A-Z][A-Z0-9_]{1,})['"]\s*\]"#).unwrap()
    })
}

fn cuda_launch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b([A-Za-z_][A-Za-z0-9_:]*)(?:<[^>]*>)?\s*<<<").unwrap())
}

fn blank_cuda_syntax(raw: &str) -> (String, bool) {
    static QUAL_RE: OnceLock<Regex> = OnceLock::new();
    static LAUNCH_ARGS_RE: OnceLock<Regex> = OnceLock::new();
    let qual = QUAL_RE.get_or_init(|| {
        Regex::new(r"\b(?:__global__|__device__|__host__|__shared__|__constant__|__managed__|__noinline__|__forceinline__|__restrict__)\b").unwrap()
    });
    let launch = LAUNCH_ARGS_RE.get_or_init(|| Regex::new(r"<<<[^>\n]*>>>").unwrap());
    let has_cuda = raw.contains("<<<") || qual.is_match(raw);
    if !has_cuda {
        return (raw.to_string(), false);
    }
    let mut bytes = raw.as_bytes().to_vec();
    for re in [qual, launch] {
        for m in re.find_iter(raw) {
            for b in &mut bytes[m.start()..m.end()] {
                if *b != b'\n' && *b != b'\r' {
                    *b = b' ';
                }
            }
        }
    }
    (String::from_utf8(bytes).unwrap_or_else(|_| raw.to_string()), true)
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    if off + 4 > buf.len() {
        return NONE;
    }
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_arena(arena: &[u8], row: &[u8], off_pos: usize) -> Option<String> {
    let off = read_u32_le(row, off_pos);
    if off == NONE {
        return None;
    }
    let len = read_u32_le(row, off_pos + 4);
    let start = off as usize;
    let end = start.saturating_add(len as usize);
    if end > arena.len() {
        return None;
    }
    std::str::from_utf8(&arena[start..end]).ok().map(|s| s.to_string())
}

fn is_loop_kind(kind: &str) -> bool {
    matches!(
        kind,
        "for_statement"
            | "for_range_loop"
            | "while_statement"
            | "do_statement"
            | "do_while_statement"
            | "for_in_statement"
            | "enhanced_for_statement"
            | "foreach_statement"
            | "loop_expression"
            | "for_expression"
            | "while_expression"
    )
}

fn is_function_node(kind: &str) -> bool {
    matches!(
        kind,
        "function_definition"
            | "function_declaration"
            | "method_declaration"
            | "method_definition"
            | "function_item"
            | "constructor_declaration"
            | "secondary_constructor"
            | "arrow_function"
            | "function_expression"
            | "anonymous_function"
    )
}

fn extract_param_spec(fn_node: Node, src: &str, lang: &str, is_method: bool) -> Option<BesraParamSpecOut> {
    let params_node = fn_node
        .child_by_field_name("parameters")
        .or_else(|| fn_node.child_by_field_name("formal_parameters"))?;
    let mut params = Vec::new();
    let mut min_args = 0u32;
    let mut has_varargs = false;
    let mut has_kwargs = false;

    for i in 0..params_node.named_child_count() {
        let Some(p) = params_node.named_child(i) else { continue };
        let pk = p.kind();
        let raw = src[p.byte_range()].trim();
        if raw.is_empty() || matches!(pk, "keyword_separator" | "positional_separator" | "comment") {
            continue;
        }
        if matches!(pk, "dictionary_splat_pattern") || raw.starts_with("**") {
            has_kwargs = true;
            continue;
        }
        if matches!(pk, "list_splat_pattern" | "rest_pattern" | "variadic_parameter" | "variadic_declaration")
            || raw.starts_with('*')
            || raw.starts_with("...")
        {
            has_varargs = true;
            continue;
        }
        let pname = p
            .child_by_field_name("name")
            .or_else(|| p.child_by_field_name("pattern"))
            .map(|n| src[n.byte_range()].trim())
            .unwrap_or_else(|| raw.split([':', '=', ' ']).next().unwrap_or(raw).trim());
        if pname.is_empty() {
            continue;
        }
        if lang == "python" && is_method && i == 0 && (pname == "self" || pname == "cls") {
            continue;
        }
        if (lang == "rust" && pk == "self_parameter") || pname == "self" && is_method {
            continue;
        }
        params.push(pname.to_string());
        let is_opt = matches!(pk, "default_parameter" | "typed_default_parameter" | "optional_parameter")
            || raw.contains('=')
            || raw.ends_with('?');
        if !is_opt {
            min_args += 1;
        }
    }

    let max_args = if has_varargs || has_kwargs {
        None
    } else {
        Some(params.len() as u32)
    };
    Some(BesraParamSpecOut {
        params,
        min_args,
        max_args,
        has_kwargs,
    })
}

fn collect_fn_spans<'tree>(
    root: Node<'tree>,
    spans: &mut Vec<(u32, u32, Node<'tree>, Node<'tree>)>,
) {
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if is_function_node(cur.kind()) {
            let s = cur.start_position().row as u32 + 1;
            let e = cur.end_position().row as u32 + 1;
            let body = cur.child_by_field_name("body").unwrap_or(cur);
            spans.push((s, e, cur, body));
        }
        let count = cur.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = cur.named_child(i) {
                stack.push(ch);
            }
        }
    }
}

fn extract_const_literal(src: &str, start_line: u32) -> Option<String> {
    let line = src.lines().nth(start_line.saturating_sub(1) as usize)?.trim();
    if let Some((_, rhs)) = line.split_once('=') {
        let cleaned = rhs.trim().trim_end_matches(';').trim();
        if !cleaned.is_empty() && cleaned.len() <= 80 {
            return Some(cleaned.to_string());
        }
    } else if let Some(rest) = line.strip_prefix("#define ") {
        let mut parts = rest.split_whitespace();
        let _name = parts.next()?;
        let val = parts.collect::<Vec<_>>().join(" ");
        if !val.is_empty() && val.len() <= 80 {
            return Some(val);
        }
    }
    None
}

fn parse_py_call_site(call_node: Node, src: &str) -> Option<BesraCallSiteOut> {
    let fn_node = call_node.child_by_field_name("function")?;
    let callee_raw = src[fn_node.byte_range()].trim();
    let callee_name = callee_raw.rsplit('.').next().unwrap_or(callee_raw).trim();
    if callee_name.is_empty() {
        return None;
    }
    let args_node = call_node.child_by_field_name("arguments")?;
    let mut positional_count = 0u32;
    let mut keyword_names = Vec::new();
    let mut has_star_args = false;
    let mut has_double_star = false;

    for i in 0..args_node.named_child_count() {
        let Some(a) = args_node.named_child(i) else { continue };
        match a.kind() {
            "keyword_argument" => {
                if let Some(k) = a.child_by_field_name("name") {
                    keyword_names.push(src[k.byte_range()].trim().to_string());
                }
            }
            "list_splat" => has_star_args = true,
            "dictionary_splat" => has_double_star = true,
            "comment" => {}
            _ => positional_count += 1,
        }
    }

    Some(BesraCallSiteOut {
        callee_name: callee_name.to_string(),
        positional_count,
        keyword_names,
        has_star_args,
        has_double_star,
        line: call_node.start_position().row as u32 + 1,
    })
}

fn parse_ts_call_site(call_node: Node, src: &str) -> Option<BesraCallSiteOut> {
    let fn_node = call_node.child_by_field_name("function")?;
    let callee_raw = src[fn_node.byte_range()].trim();
    let callee_name = callee_raw.rsplit('.').next().unwrap_or(callee_raw).trim();
    if callee_name.is_empty() {
        return None;
    }
    let args_node = call_node.child_by_field_name("arguments")?;
    let mut positional_count = 0u32;
    let mut has_star_args = false;

    for i in 0..args_node.named_child_count() {
        let Some(a) = args_node.named_child(i) else { continue };
        if a.kind() == "spread_element" {
            has_star_args = true;
        } else if a.kind() != "comment" {
            positional_count += 1;
        }
    }

    Some(BesraCallSiteOut {
        callee_name: callee_name.to_string(),
        positional_count,
        keyword_names: Vec::new(),
        has_star_args,
        has_double_star: false,
        line: call_node.start_position().row as u32 + 1,
    })
}

fn check_swallowed_except(node: Node, src: &str) -> Option<BesraHygieneIssueOut> {
    let text = &src[node.byte_range()];
    if text.contains("besra-ignore") || text.contains("allow-swallow") {
        return None;
    }
    let body = (0..node.named_child_count())
        .filter_map(|i| node.named_child(i))
        .find(|c| matches!(c.kind(), "block" | "statement_block" | "compound_statement"));
    if let Some(b) = body {
        let mut meaningful = 0usize;
        for i in 0..b.named_child_count() {
            let Some(stmt) = b.named_child(i) else { continue };
            let sk = stmt.kind();
            if is_comment_node(sk) || sk == "pass_statement" {
                continue;
            }
            if sk == "expression_statement" && src[stmt.byte_range()].trim() == "..." {
                continue;
            }
            meaningful += 1;
        }
        if meaningful == 0 {
            let snippet: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(100).collect();
            return Some(BesraHygieneIssueOut {
                kind: "swallowed_error".to_string(),
                line: node.start_position().row as u32 + 1,
                snippet,
            });
        }
    }
    None
}

struct AstExtrasCtx<'a> {
    src: &'a str,
    lang: &'a str,
    io_re: &'a Regex,
    enclosing_fqn: &'a dyn Fn(u32) -> Option<String>,
    includes: Vec<BesraIncludeOut>,
    loop_io: Vec<BesraLoopIoOut>,
    extra_edges: Vec<BesraEdgeOut>,
    hygiene: Vec<BesraHygieneIssueOut>,
    call_sites: Vec<BesraCallSiteOut>,
    seen_io: HashSet<u32>,
    seen_calls: HashSet<String>,
    seen_swallow: HashSet<u32>,
    seen_env: HashSet<String>,
}

fn walk_ast_extras(root_node: Node, initial_in_loop: bool, ctx: &mut AstExtrasCtx<'_>) {
    let mut stack: Vec<(Node, bool)> = vec![(root_node, initial_in_loop)];
    while let Some((node, in_loop)) = stack.pop() {
        let kind = node.kind();
        if kind == "preproc_include" {
            if let Some(path_node) = node.child_by_field_name("path") {
                if path_node.kind() == "string_literal" {
                    let raw = &ctx.src[path_node.byte_range()];
                    let trimmed = raw.trim().trim_matches('"').to_string();
                    if !trimmed.is_empty() {
                        ctx.includes.push(BesraIncludeOut {
                            path: trimmed,
                            line: node.start_position().row as u32 + 1,
                        });
                    }
                }
            }
            continue;
        }

        if matches!(kind, "except_clause" | "catch_clause") {
            let line = node.start_position().row as u32 + 1;
            if !ctx.seen_swallow.contains(&line) {
                if let Some(issue) = check_swallowed_except(node, ctx.src) {
                    ctx.seen_swallow.insert(line);
                    ctx.hygiene.push(issue);
                }
            }
        }

        let now_loop = in_loop || is_loop_kind(kind);
        let is_call = matches!(
            kind,
            "call_expression"
                | "call"
                | "invocation_expression"
                | "method_invocation"
                | "function_call_expression"
                | "member_call_expression"
                | "scoped_call_expression"
        );
        if is_call {
            let line = node.start_position().row as u32 + 1;
            let text = &ctx.src[node.byte_range()];

            if ctx.lang == "python" && kind == "call" {
                if let Some(cs) = parse_py_call_site(node, ctx.src) {
                    ctx.call_sites.push(cs);
                }
            } else if matches!(ctx.lang, "typescript" | "tsx" | "javascript" | "jsx") && kind == "call_expression" {
                if let Some(cs) = parse_ts_call_site(node, ctx.src) {
                    ctx.call_sites.push(cs);
                }
            }

            if now_loop && !ctx.seen_io.contains(&line) {
                let unquoted = strip_string_literals(text);
                if ctx.io_re.is_match(&unquoted) {
                    ctx.seen_io.insert(line);
                    let io_kind = if unquoted.contains("send")
                        || unquoted.contains("recv")
                        || unquoted.contains("connect")
                        || unquoted.contains("curl")
                        || unquoted.contains("http")
                        || unquoted.contains("requests.")
                        || unquoted.contains("httpx.")
                        || unquoted.contains("aiohttp")
                        || unquoted.contains("axios")
                        || unquoted.contains("fetch(")
                        || unquoted.contains("reqwest::")
                        || unquoted.contains("Http::")
                    {
                        "http"
                    } else if unquoted.contains("openai") || unquoted.contains("anthropic") {
                        "llm"
                    } else if unquoted.contains("->customer()")
                        || unquoted.contains("->activities()")
                        || unquoted.contains("->deals()")
                        || unquoted.contains(".objects.")
                        || unquoted.contains("session.")
                        || unquoted.contains("findMany")
                    {
                        "orm_lazy"
                    } else {
                        "db_query"
                    };
                    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    ctx.loop_io.push(BesraLoopIoOut {
                        symbol_fqn: (ctx.enclosing_fqn)(line),
                        line,
                        io_kind: io_kind.to_string(),
                        snippet: collapsed.chars().take(120).collect(),
                    });
                }
            }

            let callee_node = node
                .child_by_field_name("function")
                .or_else(|| node.child_by_field_name("name"))
                .or_else(|| node.named_child(0));
            if let Some(cn) = callee_node {
                let c_raw = match cn.kind() {
                    "field_expression" | "attribute" | "member_access_expression" => cn
                        .child_by_field_name("field")
                        .or_else(|| cn.child_by_field_name("attribute"))
                        .or_else(|| cn.child_by_field_name("name"))
                        .map(|f| &ctx.src[f.byte_range()])
                        .unwrap_or(&ctx.src[cn.byte_range()]),
                    _ => &ctx.src[cn.byte_range()],
                };
                let cleaned = c_raw.split('<').next().unwrap_or(c_raw).trim();
                let bare = cleaned.rsplit("::").next().unwrap_or(cleaned);
                if bare.len() >= 2 && bare.chars().all(|c| c.is_alphanumeric() || c == '_' || c == ':') {
                    let from_fqn = (ctx.enclosing_fqn)(line);
                    let key = format!("{}->{cleaned}", from_fqn.as_deref().unwrap_or(""));
                    if ctx.seen_calls.insert(key) {
                        ctx.extra_edges.push(BesraEdgeOut {
                            from_symbol_fqn: from_fqn,
                            to_fqn: cleaned.to_string(),
                            kind: "calls".to_string(),
                            line,
                        });
                    }
                }
            }
        }

        let count = node.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = node.named_child(i) {
                stack.push((ch, now_loop));
            }
        }
    }
}

pub fn enrich_from_emit(
    file_path: &str,
    raw_content: &str,
    language: &str,
    emit: EmitOut,
    tree: &Tree,
    blanked_content: &str,
    is_cuda: bool,
) -> std::result::Result<BesraExtractResult, String> {
    let parse_error = if is_cuda {
        None
    } else if read_u32_le(&emit.meta, META_ERRORS_OFF) != NONE {
        Some(format!(
            "{} syntax error detected by native Besra kernel in {file_path}",
            language.to_uppercase()
        ))
    } else {
        None
    };

    let trimmed_head = raw_content.trim_start();
    let is_client_directive = matches!(language, "typescript" | "tsx" | "javascript" | "jsx")
        && (trimmed_head.starts_with("'use client'") || trimmed_head.starts_with("\"use client\""));

    let node_count = read_u32_le(&emit.meta, META_NODE_COUNT) as usize;
    let edge_count = read_u32_le(&emit.meta, META_EDGE_COUNT) as usize;
    let ref_count = read_u32_le(&emit.meta, META_REF_COUNT) as usize;

    let mut symbols = Vec::with_capacity(node_count);
    let mut row_idx_to_fqn: HashMap<u32, String> = HashMap::new();
    let mut id_to_fqn: HashMap<String, String> = HashMap::new();

    for i in 0..node_count {
        let base = i * NODE_ROW_SIZE;
        if base + NODE_ROW_SIZE > emit.nodes.len() {
            break;
        }
        let row = &emit.nodes[base..base + NODE_ROW_SIZE];
        let kind_idx = row[0] as usize;
        let raw_kind = NODE_KINDS.get(kind_idx).copied().unwrap_or("function");
        let name = read_arena(&emit.arena, row, 20).unwrap_or_default();
        let fqn = read_arena(&emit.arena, row, 28).unwrap_or_else(|| name.clone());
        let id = read_arena(&emit.arena, row, 36).unwrap_or_default();
        if !id.is_empty() && !fqn.is_empty() {
            id_to_fqn.insert(id, fqn.clone());
        }
        row_idx_to_fqn.insert(i as u32, fqn.clone());

        if matches!(raw_kind, "file" | "module" | "namespace" | "parameter" | "import" | "export") || name.is_empty() {
            continue;
        }

        let mapped_kind = match raw_kind {
            "class" | "enum" | "trait" => "class",
            "interface" => "interface",
            "struct" => "struct",
            "method" => "method",
            "constant" | "variable" => {
                if name.len() >= 3
                    && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
                {
                    "constant"
                } else if raw_kind == "constant" {
                    "constant"
                } else {
                    continue;
                }
            }
            "route" => "route",
            "component" => "composable",
            _ => "function",
        };
        let flags_u16 = u16::from_le_bytes([row[2], row[3]]);
        let has_exp = (flags_u16 & 1) != 0;
        let is_exp = if has_exp { (flags_u16 & 2) != 0 } else { true };
        let start_line = read_u32_le(row, 4);
        let end_line = read_u32_le(row, 8).max(start_line);
        let loc = end_line.saturating_sub(start_line) + 1;
        let signature = read_arena(&emit.arena, row, 52).unwrap_or_else(|| format!("{mapped_kind} {name}"));
        let const_value = if mapped_kind == "constant" {
            extract_const_literal(blanked_content, start_line)
        } else {
            None
        };

        symbols.push(BesraSymbolOut {
            fqn,
            name,
            kind: mapped_kind.to_string(),
            signature,
            start_line,
            end_line,
            is_exported: is_exp,
            loc,
            body_hash: None,
            norm_ast_hash: None,
            shingles: None,
            lsh_bands: None,
            const_value,
            param_spec: None,
        });
    }

    let mut edges: Vec<BesraEdgeOut> = Vec::new();
    let mut seen_edges = HashSet::new();

    for i in 0..edge_count {
        let base = i * EDGE_ROW_SIZE;
        if base + EDGE_ROW_SIZE > emit.edges.len() {
            break;
        }
        let row = &emit.edges[base..base + EDGE_ROW_SIZE];
        let kind_idx = row[8] as usize;
        let edge_kind = EDGE_KINDS.get(kind_idx).copied().unwrap_or("references");
        if !matches!(edge_kind, "calls" | "imports" | "extends" | "implements") {
            continue;
        }
        let src_idx = read_u32_le(row, 0);
        let tgt_idx = read_u32_le(row, 4);
        let src_fqn = if src_idx != NONE {
            row_idx_to_fqn.get(&src_idx).cloned()
        } else {
            read_arena(&emit.arena, row, 28).and_then(|s| id_to_fqn.get(&s).cloned())
        };
        let tgt_fqn = if tgt_idx != NONE {
            row_idx_to_fqn.get(&tgt_idx).cloned()
        } else {
            read_arena(&emit.arena, row, 36).and_then(|s| id_to_fqn.get(&s).cloned().or(Some(s)))
        };
        let Some(to_fqn) = tgt_fqn else { continue };
        let line = read_u32_le(row, 12);
        let clean_line = if line == NONE { 1 } else { line };
        let dedup = format!("{}|{edge_kind}|{to_fqn}|{clean_line}", src_fqn.as_deref().unwrap_or(""));
        if seen_edges.insert(dedup) {
            edges.push(BesraEdgeOut {
                from_symbol_fqn: src_fqn,
                to_fqn,
                kind: edge_kind.to_string(),
                line: clean_line,
            });
        }
    }

    for i in 0..ref_count {
        let base = i * REF_ROW_SIZE;
        if base + REF_ROW_SIZE > emit.refs.len() {
            break;
        }
        let row = &emit.refs[base..base + REF_ROW_SIZE];
        let kind_idx = row[4] as usize;
        let Some(edge_kind) = EDGE_KINDS.get(kind_idx).copied() else {
            continue;
        };
        if !matches!(edge_kind, "calls" | "imports" | "extends" | "implements") {
            continue;
        }
        let from_idx = read_u32_le(row, 0);
        let src_fqn = if from_idx != NONE {
            row_idx_to_fqn.get(&from_idx).cloned()
        } else {
            read_arena(&emit.arena, row, 32).and_then(|s| id_to_fqn.get(&s).cloned())
        };
        let Some(to_fqn) = read_arena(&emit.arena, row, 16) else {
            continue;
        };
        let line = read_u32_le(row, 8);
        let dedup = format!("{}|{edge_kind}|{to_fqn}|{line}", src_fqn.as_deref().unwrap_or(""));
        if seen_edges.insert(dedup) {
            edges.push(BesraEdgeOut {
                from_symbol_fqn: src_fqn,
                to_fqn,
                kind: edge_kind.to_string(),
                line,
            });
        }
    }

    // Reuse the ALREADY-parsed Tree directly — zero duplicate parser runs!
    let root = tree.root_node();
    let mut fn_spans = Vec::new();
    collect_fn_spans(root, &mut fn_spans);

    for sym in &mut symbols {
        if sym.kind != "function" && sym.kind != "method" {
            continue;
        }
        if let Some((_, _, fn_node, body)) = fn_spans
            .iter()
            .filter(|(s, e, _, _)| *s <= sym.start_line && *e >= sym.end_line)
            .min_by_key(|(s, e, _, _)| e.saturating_sub(*s))
        {
            let body_slice = &blanked_content[body.byte_range()];
            let stripped: String = body_slice.chars().filter(|c| !c.is_whitespace()).collect();
            if !stripped.is_empty() {
                sym.body_hash = Some(sha1_16(&stripped));
            }
            if sym.loc >= 4 {
                let tokens = normalized_ast_tokens(*body, blanked_content, language, 256);
                if !tokens.is_empty() {
                    sym.norm_ast_hash = Some(sha1_16(&tokens.join("|")));
                    if sym.loc >= 15 {
                        if let Some((sh, bands)) = compute_shingles_and_bands(&tokens) {
                            sym.shingles = Some(sh);
                            sym.lsh_bands = Some(bands);
                        }
                    }
                }
            }
            let is_method = sym.kind == "method" || sym.fqn.contains('.') || sym.fqn.contains("::");
            sym.param_spec = extract_param_spec(*fn_node, blanked_content, language, is_method);
        }
    }

    let enclosing_fqn = |line: u32| -> Option<String> {
        symbols
            .iter()
            .filter(|s| (s.kind == "function" || s.kind == "method") && s.start_line <= line && line <= s.end_line)
            .min_by_key(|s| s.end_line.saturating_sub(s.start_line))
            .map(|s| s.fqn.clone())
    };

    let mut ctx = AstExtrasCtx {
        src: blanked_content,
        lang: language,
        io_re: io_re_for_lang(language),
        enclosing_fqn: &enclosing_fqn,
        includes: Vec::new(),
        loop_io: Vec::new(),
        extra_edges: Vec::new(),
        hygiene: Vec::new(),
        call_sites: Vec::new(),
        seen_io: HashSet::new(),
        seen_calls: HashSet::new(),
        seen_swallow: HashSet::new(),
        seen_env: HashSet::new(),
    };

    walk_ast_extras(root, false, &mut ctx);

    // Recover CUDA <<<grid, block>>> launches from raw_content when CUDA syntax was blanked.
    if (language == "c" || language == "cpp") && raw_content.contains("<<<") {
        for (idx, line_str) in raw_content.lines().enumerate() {
            if !line_str.contains("<<<") {
                continue;
            }
            for cap in cuda_launch_re().captures_iter(line_str) {
                if let Some(m) = cap.get(1) {
                    let callee = m.as_str().to_string();
                    let line = idx as u32 + 1;
                    let from_fqn = enclosing_fqn(line);
                    let key = format!("{}->{callee}", from_fqn.as_deref().unwrap_or(""));
                    if ctx.seen_calls.insert(key) {
                        ctx.extra_edges.push(BesraEdgeOut {
                            from_symbol_fqn: from_fqn,
                            to_fqn: callee,
                            kind: "calls".to_string(),
                            line,
                        });
                    }
                }
            }
        }
    }

    // Collect env_key + client_server_leak hygiene in TS/JS/Python.
    if matches!(language, "typescript" | "tsx" | "javascript" | "jsx" | "python") {
        for (idx, ln) in raw_content.lines().enumerate() {
            let trimmed = ln.trim();
            if trimmed.starts_with("//") || trimmed.starts_with('#') {
                continue;
            }
            for cap in env_key_re().captures_iter(ln) {
                let key = cap.get(1).or(cap.get(2)).or(cap.get(3)).map(|m| m.as_str());
                if let Some(k) = key {
                    if ctx.seen_env.insert(k.to_string()) {
                        ctx.hygiene.push(BesraHygieneIssueOut {
                            kind: "env_key".to_string(),
                            line: idx as u32 + 1,
                            snippet: k.to_string(),
                        });
                    }
                }
            }
        }
    }

    if is_client_directive {
        for edge in &edges {
            if edge.kind == "imports"
                && matches!(
                    edge.to_fqn.as_str(),
                    "fs" | "node:fs" | "path" | "node:path" | "child_process" | "node:child_process" | "next/headers" | "server-only" | "@prisma/client"
                )
            {
                ctx.hygiene.push(BesraHygieneIssueOut {
                    kind: "client_server_leak".to_string(),
                    line: edge.line,
                    snippet: format!("'use client' imports server-only \"{}\"", edge.to_fqn),
                });
            }
        }
    }

    let AstExtrasCtx {
        includes,
        loop_io: loop_io_sites,
        extra_edges,
        hygiene: hygiene_issues,
        call_sites,
        ..
    } = ctx;

    for edge in extra_edges {
        let dedup = format!(
            "{}|{}|{}|{}",
            edge.from_symbol_fqn.as_deref().unwrap_or(""),
            edge.kind,
            edge.to_fqn,
            edge.line
        );
        if seen_edges.insert(dedup) {
            edges.push(edge);
        }
    }

    // Scope/receiver-qualified call edges: bind `this.m()`, `self.m()`, `var.m()`, `var->m()` to `<Type>::m`.
    let var_types = collect_receiver_type_bindings(raw_content, language);
    if !var_types.is_empty() || symbols.iter().any(|s| extract_owner_type(&s.fqn).is_some()) {
        let mut seen_qual: HashSet<String> = HashSet::new();
        for (idx, line_str) in raw_content.lines().take(4000).enumerate() {
            let trimmed = line_str.trim();
            if trimmed.is_empty()
                || trimmed.len() > 300
                || trimmed.starts_with("//")
                || trimmed.starts_with('#')
                || trimmed.starts_with('*')
                || !trimmed.contains('(')
                || (!trimmed.contains('.') && !trimmed.contains("->"))
            {
                continue;
            }
            let line_num = idx as u32 + 1;
            let from_fqn = enclosing_fqn(line_num);
            for cap in recv_call_re().captures_iter(trimmed) {
                let (Some(recv_m), Some(meth_m)) = (cap.get(1), cap.get(2)) else {
                    continue;
                };
                let recv = recv_m.as_str();
                let meth = meth_m.as_str();
                if meth.len() < 2
                    || matches!(
                        meth,
                        "push" | "push_back" | "emplace_back" | "pop" | "size" | "len" | "length" | "empty" | "get" | "set" | "map" | "filter" | "reduce" | "forEach" | "slice" | "join" | "split" | "trim" | "toString" | "to_string" | "clone" | "unwrap" | "expect" | "clear" | "insert" | "find" | "contains" | "startsWith" | "endsWith" | "replace" | "append" | "extend" | "data" | "c_str" | "begin" | "end"
                    )
                {
                    continue;
                }
                let ty_opt = if recv == "this" || recv == "self" {
                    from_fqn.as_deref().and_then(extract_owner_type)
                } else {
                    var_types.get(recv).map(|s| s.as_str())
                };
                let Some(ty) = ty_opt else {
                    continue;
                };
                let qualified = format!("{ty}::{meth}");
                let qkey = format!("{}|{qualified}", from_fqn.as_deref().unwrap_or(""));
                if seen_qual.insert(qkey) {
                    let dedup = format!("{}|calls|{qualified}|{line_num}", from_fqn.as_deref().unwrap_or(""));
                    if seen_edges.insert(dedup) {
                        edges.push(BesraEdgeOut {
                            from_symbol_fqn: from_fqn.clone(),
                            to_fqn: qualified,
                            kind: "calls".to_string(),
                            line: line_num,
                        });
                    }
                }
            }
        }
    }

    Ok(BesraExtractResult {
        parse_error,
        is_cuda,
        is_client_directive,
        symbols,
        edges,
        includes,
        loop_io_sites,
        hygiene_issues,
        call_sites,
        content_hash: None,
        loc: None,
        byte_size: None,
    })
}

pub fn prepare_cuda_if_needed(file_path: &str, content: &str, language: &str) -> (String, bool) {
    if (language == "c" || language == "cpp")
        && (file_path.ends_with(".cu") || file_path.ends_with(".cuh") || content.contains("<<<") || content.contains("__global__"))
    {
        return blank_cuda_syntax(content);
    }
    (content.to_string(), false)
}
