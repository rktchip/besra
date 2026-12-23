// Besra-authored native AST signal enricher (MIT License — Copyright 2026 Besra Contributors).
// Computes protocol-compatible normalized AST hashes, 3-gram FNV-1a shingles,
// 4-band MinHash LSH signatures, loop_io detections, C/C++ #include paths,
// CUDA kernel call extraction, and unified rich Besra extraction results.

use crate::buffers::{
    EDGE_KINDS, EDGE_ROW_SIZE, EmitOut, NODE_KINDS, NODE_ROW_SIZE, NONE, REF_ROW_SIZE,
};
const META_NODE_COUNT: usize = 4;
const META_EDGE_COUNT: usize = 8;
const META_REF_COUNT: usize = 12;
const META_ERRORS_OFF: usize = 20;
use crate::langs;
use napi_derive::napi;
use regex::Regex;
use sha1::{Digest as Sha1Digest, Sha1};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;
use tree_sitter::{Node, Parser};

const MINHASH_SEEDS: [u32; 8] = [
    0x811c9dc5, 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d,
    0x27d4eb2f, 0x165667b1, 0x9e3779b9, 0x7f4a7c15,
];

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
pub struct BesraExtractResult {
    pub parse_error: Option<String>,
    pub is_cuda: bool,
    pub symbols: Vec<BesraSymbolOut>,
    pub edges: Vec<BesraEdgeOut>,
    pub includes: Vec<BesraIncludeOut>,
    pub loop_io_sites: Vec<BesraLoopIoOut>,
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
    )
}

fn is_comment_node(kind: &str) -> bool {
    matches!(
        kind,
        "comment" | "line_comment" | "block_comment" | "doc_comment" | "documentation_comment"
    )
}

fn normalized_ast_tokens(node: Node, max_tokens: usize) -> Vec<String> {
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

fn cpp_io_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b(?:fopen|fread|fwrite|send|recv|connect|curl_easy_perform|sqlite3_exec|sqlite3_step|PQexec)\s*\(").unwrap()
    })
}

fn generic_db_io_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\b(?:execute|query|rawQuery|findOne|findFirst|fetch|axios|requests\.(?:get|post|put|delete)|httpx\.|client\.(?:get|post)|InvokeHTTP|openai\.|anthropic\.)").unwrap()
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
            | "for_in_statement"
            | "enhanced_for_statement"
            | "foreach_statement"
            | "loop_expression"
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
    )
}

fn collect_fn_spans<'tree>(
    root: Node<'tree>,
    spans: &mut Vec<(u32, u32, Node<'tree>)>,
) {
    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if is_function_node(cur.kind()) {
            let s = cur.start_position().row as u32 + 1;
            let e = cur.end_position().row as u32 + 1;
            let body = cur.child_by_field_name("body").unwrap_or(cur);
            spans.push((s, e, body));
        }
        let count = cur.named_child_count();
        for i in (0..count).rev() {
            if let Some(ch) = cur.named_child(i) {
                stack.push(ch);
            }
        }
    }
}

fn collect_ast_extras(
    root: Node,
    src: &str,
    raw_src: &str,
    lang: &str,
    symbols: &[BesraSymbolOut],
    includes: &mut Vec<BesraIncludeOut>,
    loop_io: &mut Vec<BesraLoopIoOut>,
    extra_edges: &mut Vec<BesraEdgeOut>,
) {
    let mut seen_io = HashSet::new();
    let mut seen_calls = HashSet::new();

    let enclosing_fqn = |line: u32| -> Option<String> {
        symbols
            .iter()
            .filter(|s| (s.kind == "function" || s.kind == "method") && s.start_line <= line && line <= s.end_line)
            .min_by_key(|s| s.end_line.saturating_sub(s.start_line))
            .map(|s| s.fqn.clone())
    };

    fn walk(
        node: Node,
        src: &str,
        lang: &str,
        in_loop: bool,
        enclosing_fqn: &dyn Fn(u32) -> Option<String>,
        includes: &mut Vec<BesraIncludeOut>,
        loop_io: &mut Vec<BesraLoopIoOut>,
        extra_edges: &mut Vec<BesraEdgeOut>,
        seen_io: &mut HashSet<u32>,
        seen_calls: &mut HashSet<String>,
    ) {
        let kind = node.kind();
        if kind == "preproc_include" {
            if let Some(path_node) = node.child_by_field_name("path") {
                if path_node.kind() == "string_literal" {
                    let raw = &src[path_node.start_byte()..path_node.end_byte()];
                    let trimmed = raw.trim().trim_matches('"').to_string();
                    if !trimmed.is_empty() {
                        includes.push(BesraIncludeOut {
                            path: trimmed,
                            line: node.start_position().row as u32 + 1,
                        });
                    }
                }
            }
            return;
        }

        let now_loop = in_loop || is_loop_kind(kind);
        let is_call = matches!(
            kind,
            "call_expression" | "call" | "invocation_expression" | "method_invocation" | "function_call_expression" | "member_call_expression"
        );
        if is_call {
            let line = node.start_position().row as u32 + 1;
            let text = &src[node.start_byte()..node.end_byte()];
            if now_loop && !seen_io.contains(&line) {
                let matched_io = if lang == "c" || lang == "cpp" {
                    cpp_io_re().is_match(text)
                } else {
                    generic_db_io_re().is_match(text)
                };
                if matched_io {
                    seen_io.insert(line);
                    let io_kind = if text.contains("send") || text.contains("recv") || text.contains("connect") || text.contains("curl") || text.contains("http") || text.contains("axios") || text.contains("InvokeHTTP") {
                        "http"
                    } else if text.contains("openai") || text.contains("anthropic") {
                        "llm"
                    } else {
                        "db_query"
                    };
                    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    let snippet = collapsed.chars().take(120).collect();
                    loop_io.push(BesraLoopIoOut {
                        symbol_fqn: enclosing_fqn(line),
                        line,
                        io_kind: io_kind.to_string(),
                        snippet,
                    });
                }
            }

            // Capture direct/member callee names if ccpp didn't emit a ref.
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
                        .map(|f| &src[f.start_byte()..f.end_byte()])
                        .unwrap_or(&src[cn.start_byte()..cn.end_byte()]),
                    _ => &src[cn.start_byte()..cn.end_byte()],
                };
                let cleaned = c_raw.split('<').next().unwrap_or(c_raw).trim();
                let bare = cleaned.rsplit("::").next().unwrap_or(cleaned);
                if bare.len() >= 2 && bare.chars().all(|c| c.is_alphanumeric() || c == '_' || c == ':') {
                    let from_fqn = enclosing_fqn(line);
                    let key = format!("{}->{cleaned}", from_fqn.as_deref().unwrap_or(""));
                    if seen_calls.insert(key) {
                        extra_edges.push(BesraEdgeOut {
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
        for i in 0..count {
            if let Some(ch) = node.named_child(i) {
                walk(ch, src, lang, now_loop, enclosing_fqn, includes, loop_io, extra_edges, seen_io, seen_calls);
            }
        }
    }

    walk(root, src, lang, false, &enclosing_fqn, includes, loop_io, extra_edges, &mut seen_io, &mut seen_calls);

    // Recover CUDA <<<grid, block>>> launches from raw_src when CUDA syntax was blanked.
    if (lang == "c" || lang == "cpp") && raw_src.contains("<<<") {
        for (idx, line_str) in raw_src.lines().enumerate() {
            if !line_str.contains("<<<") {
                continue;
            }
            for cap in cuda_launch_re().captures_iter(line_str) {
                if let Some(m) = cap.get(1) {
                    let callee = m.as_str().to_string();
                    let line = idx as u32 + 1;
                    let from_fqn = enclosing_fqn(line);
                    let key = format!("{}->{callee}", from_fqn.as_deref().unwrap_or(""));
                    if seen_calls.insert(key) {
                        extra_edges.push(BesraEdgeOut {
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
}

pub fn enrich_from_emit(
    file_path: &str,
    raw_content: &str,
    language: &str,
    emit: EmitOut,
    blanked_content: &str,
    is_cuda: bool,
) -> std::result::Result<BesraExtractResult, String> {
    let parse_error = if is_cuda {
        None
    } else if read_u32_le(&emit.meta, META_ERRORS_OFF) != NONE {
        Some(format!("{} syntax error detected by native Besra kernel in {file_path}", language.to_uppercase()))
    } else {
        None
    };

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
            "constant" => "constant",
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

    let mut includes = Vec::new();
    let mut loop_io_sites = Vec::new();
    let mut extra_edges = Vec::new();

    if let Some(grammar) = langs::grammar_for(language) {
        let mut parser = Parser::new();
        if parser.set_language(&grammar).is_ok() {
            if let Some(tree) = parser.parse(blanked_content, None) {
                let root = tree.root_node();
                let mut fn_spans = Vec::new();
                collect_fn_spans(root, &mut fn_spans);

                for sym in &mut symbols {
                    if sym.kind != "function" && sym.kind != "method" {
                        continue;
                    }
                    if let Some((_, _, body)) = fn_spans
                        .iter()
                        .filter(|(s, e, _)| *s <= sym.start_line && *e >= sym.end_line)
                        .min_by_key(|(s, e, _)| e.saturating_sub(*s))
                    {
                        let body_slice = &blanked_content[body.start_byte()..body.end_byte()];
                        let stripped: String = body_slice.chars().filter(|c| !c.is_whitespace()).collect();
                        if !stripped.is_empty() {
                            sym.body_hash = Some(sha1_16(&stripped));
                        }
                        if sym.loc >= 4 {
                            let tokens = normalized_ast_tokens(*body, 256);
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
                    }
                }

                collect_ast_extras(
                    root,
                    blanked_content,
                    raw_content,
                    language,
                    &symbols,
                    &mut includes,
                    &mut loop_io_sites,
                    &mut extra_edges,
                );
            }
        }
    }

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

    Ok(BesraExtractResult {
        parse_error,
        is_cuda,
        symbols,
        edges,
        includes,
        loop_io_sites,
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
