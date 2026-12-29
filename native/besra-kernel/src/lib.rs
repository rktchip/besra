// Besra native extraction kernel (MIT License).
// Core per-language AST walkers adapted from MIT codegraph-kernel (Copyright 2026 Google LLC).
// Single-parse pipeline enriched by besra_signals for Besra hashes, LSH shingles, loop_io,
// paramSpec/callSites, hygieneIssues, constValue, and CUDA/C++ calls across all languages.

#![deny(clippy::all)]

mod besra_signals;
mod buffers;
mod ccpp;
mod csharp;
mod dart;
mod docstring;
mod go;
mod ids;
mod java;
mod kotlin;
mod langs;
mod liquid;
mod lua;
mod php;
mod python;
mod ruby;
mod rustlang;
#[allow(dead_code)]
mod sfc;
mod solidity;
mod swift;
mod textutil;
#[allow(dead_code)]
mod tier_types;
mod tsjs;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rayon::prelude::*;

#[napi(object)]
pub struct ExtractBuffers {
    pub meta: Buffer,
    pub nodes: Buffer,
    pub edges: Buffer,
    pub refs: Buffer,
    pub arena: Buffer,
}

#[napi(object)]
pub struct ContractInfo {
    pub abi_version: u32,
    pub kernel_version: String,
    pub besra_native: bool,
    pub node_kinds: Vec<String>,
    pub edge_kinds: Vec<String>,
    pub languages: Vec<String>,
}

#[napi(object)]
pub struct GrammarInfo {
    pub abi_version: u32,
    pub node_kind_count: u32,
    pub field_count: u32,
    pub node_kinds: Vec<String>,
    pub field_names: Vec<String>,
}

#[napi]
pub fn contract_info() -> ContractInfo {
    ContractInfo {
        abi_version: buffers::KERNEL_ABI_VERSION as u32,
        kernel_version: env!("CARGO_PKG_VERSION").to_string(),
        besra_native: true,
        node_kinds: buffers::NODE_KINDS.iter().map(|s| s.to_string()).collect(),
        edge_kinds: buffers::EDGE_KINDS.iter().map(|s| s.to_string()).collect(),
        languages: langs::LANGUAGES.iter().map(|s| s.to_string()).collect(),
    }
}

#[napi]
pub fn grammar_info(language: String) -> Option<GrammarInfo> {
    let lang = langs::grammar_for(&language)?;
    let node_kind_count = lang.node_kind_count();
    let field_count = lang.field_count();
    let node_kinds = (0..node_kind_count)
        .map(|i| lang.node_kind_for_id(i as u16).unwrap_or("").to_string())
        .collect();
    let field_names = (1..=field_count)
        .map(|i| lang.field_name_for_id(i as u16).unwrap_or("").to_string())
        .collect();
    Some(GrammarInfo {
        abi_version: lang.abi_version() as u32,
        node_kind_count: node_kind_count as u32,
        field_count: field_count as u32,
        node_kinds,
        field_names,
    })
}

fn run_raw_extract_with_tree(
    file_path: &str,
    content: &str,
    language: &str,
) -> std::result::Result<(buffers::EmitOut, tree_sitter::Tree), String> {
    match language {
        "java" => java::extract_with_tree(file_path, content),
        "python" => python::extract_with_tree(file_path, content),
        "go" => go::extract_with_tree(file_path, content),
        "c" | "cpp" => ccpp::extract_with_tree(file_path, content, language),
        "rust" => rustlang::extract_with_tree(file_path, content),
        "csharp" => csharp::extract_with_tree(file_path, content),
        "php" => php::extract_with_tree(file_path, content),
        "kotlin" => kotlin::extract_with_tree(file_path, content),
        _ => tsjs::extract_with_tree(file_path, content, language),
    }
}

#[napi]
pub fn extract_file(file_path: String, content: String, language: String) -> Result<ExtractBuffers> {
    let (out, _) = run_raw_extract_with_tree(&file_path, &content, &language).map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

fn map_tier_symbol_kind(kind: &str) -> &'static str {
    match kind {
        "function" => "function",
        "method" | "modifier" => "method",
        "class" | "enum" | "contract" => "class",
        "struct" => "struct",
        "interface" | "type" => "interface",
        "event" | "variable" => "constant",
        _ => "module",
    }
}

fn map_tier_edge_kind(kind: &str) -> &'static str {
    match kind {
        "calls" => "calls",
        "extends" => "extends",
        "implements" => "implements",
        _ => "imports",
    }
}

fn tier_module_stem(file_path: &str) -> &str {
    let base = file_path.rsplit('/').next().unwrap_or(file_path);
    let base = base.rsplit('\\').next().unwrap_or(base);
    base.rsplit_once('.').map(|(s, _)| s).unwrap_or(base)
}

fn try_extract_tier_besra(
    file_path: &str,
    content: &str,
    language: &str,
) -> Option<std::result::Result<besra_signals::BesraExtractResult, String>> {
    let stem = tier_module_stem(file_path);
    let res = match language {
        "liquid" => Ok(liquid::extract_liquid(stem, content)),
        "swift" => swift::extract_swift(stem, content),
        "dart" => dart::extract_dart(stem, content),
        "ruby" => ruby::extract_ruby(stem, content),
        "lua" => lua::extract_lua(stem, content, false),
        "luau" => lua::extract_lua(stem, content, true),
        "solidity" => solidity::extract_solidity(stem, content),
        _ => return None,
    };
    Some(res.map(|ex| {
        let symbols = ex
            .symbols
            .into_iter()
            .map(|s| besra_signals::BesraSymbolOut {
                fqn: format!("{file_path}#{}", s.fqn),
                name: s.name,
                kind: map_tier_symbol_kind(s.kind).to_string(),
                signature: s.signature.unwrap_or_default(),
                start_line: s.start_line,
                end_line: s.end_line,
                is_exported: s.exported,
                loc: s.end_line.saturating_sub(s.start_line) + 1,
                body_hash: None,
                norm_ast_hash: None,
                shingles: None,
                lsh_bands: None,
                const_value: None,
                param_spec: None,
            })
            .collect();
        let edges = ex
            .edges
            .into_iter()
            .map(|e| besra_signals::BesraEdgeOut {
                from_symbol_fqn: if e.from_fqn.is_empty() {
                    None
                } else {
                    Some(format!("{file_path}#{}", e.from_fqn))
                },
                to_fqn: e.target,
                kind: map_tier_edge_kind(e.kind).to_string(),
                line: e.line,
                confidence: Some(if e.type_only { "type_only" } else { "extracted" }.to_string()),
            })
            .collect();
        besra_signals::BesraExtractResult {
            parse_error: if ex.parse_errors > 0 {
                Some(format!("partial:{} syntax error(s)", ex.parse_errors))
            } else {
                None
            },
            is_cuda: false,
            is_client_directive: false,
            symbols,
            edges,
            includes: Vec::new(),
            loop_io_sites: Vec::new(),
            hygiene_issues: Vec::new(),
            call_sites: Vec::new(),
            content_hash: None,
            loc: None,
            byte_size: None,
            post_pass_applied: Some(false),
        }
    }))
}

#[napi]
pub fn extract_besra_file(
    file_path: String,
    content: String,
    language: String,
) -> Result<besra_signals::BesraExtractResult> {
    if let Some(tier_res) = try_extract_tier_besra(&file_path, &content, &language) {
        return tier_res.map_err(Error::from_reason);
    }
    let (prepared, is_cuda) = besra_signals::prepare_cuda_if_needed(&file_path, &content, &language);
    let (out, tree) = run_raw_extract_with_tree(&file_path, &prepared, &language).map_err(Error::from_reason)?;
    besra_signals::enrich_from_emit(&file_path, &content, &language, out, &tree, &prepared, is_cuda)
        .map_err(Error::from_reason)
}

#[napi(object)]
pub struct BatchFileInput {
    pub file_path: String,
    pub content: String,
    pub language: String,
}

#[napi(object)]
pub struct BatchFileOutput {
    pub file_path: String,
    pub result: Option<besra_signals::BesraExtractResult>,
    pub error: Option<String>,
}

#[napi(object)]
pub struct DiskBatchInput {
    pub file_path: String,
    pub abs_path: String,
    pub language: String,
}

#[napi]
pub fn extract_disk_batch(files: Vec<DiskBatchInput>) -> Vec<BatchFileOutput> {
    files
        .into_par_iter()
        .map(|item| {
            let content = match std::fs::read_to_string(&item.abs_path) {
                Ok(c) => c,
                Err(e) => {
                    return BatchFileOutput {
                        file_path: item.file_path,
                        result: None,
                        error: Some(e.to_string()),
                    };
                }
            };
            let byte_size = content.len() as u32;
            let loc = content.lines().count().max(1) as u32;
            let content_hash = besra_signals::sha1_hex_full(&content);
            if let Some(tier_res) = try_extract_tier_besra(&item.file_path, &content, &item.language) {
                return match tier_res {
                    Ok(mut res) => {
                        res.content_hash = Some(content_hash);
                        res.loc = Some(loc);
                        res.byte_size = Some(byte_size);
                        BatchFileOutput { file_path: item.file_path, result: Some(res), error: None }
                    }
                    Err(err) => BatchFileOutput { file_path: item.file_path, result: None, error: Some(err) },
                };
            }
            let (prepared, is_cuda) =
                besra_signals::prepare_cuda_if_needed(&item.file_path, &content, &item.language);
            match run_raw_extract_with_tree(&item.file_path, &prepared, &item.language)
                .and_then(|(out, tree)| {
                    besra_signals::enrich_from_emit(
                        &item.file_path,
                        &content,
                        &item.language,
                        out,
                        &tree,
                        &prepared,
                        is_cuda,
                    )
                }) {
                Ok(mut res) => {
                    res.content_hash = Some(content_hash);
                    res.loc = Some(loc);
                    res.byte_size = Some(byte_size);
                    BatchFileOutput {
                        file_path: item.file_path,
                        result: Some(res),
                        error: None,
                    }
                }
                Err(err) => BatchFileOutput {
                    file_path: item.file_path,
                    result: None,
                    error: Some(err),
                },
            }
        })
        .collect()
}

#[napi]
pub fn extract_besra_batch(files: Vec<BatchFileInput>) -> Vec<BatchFileOutput> {
    files
        .into_par_iter()
        .map(|item| {
            if let Some(tier_res) = try_extract_tier_besra(&item.file_path, &item.content, &item.language) {
                return match tier_res {
                    Ok(res) => BatchFileOutput { file_path: item.file_path, result: Some(res), error: None },
                    Err(err) => BatchFileOutput { file_path: item.file_path, result: None, error: Some(err) },
                };
            }
            let (prepared, is_cuda) =
                besra_signals::prepare_cuda_if_needed(&item.file_path, &item.content, &item.language);
            match run_raw_extract_with_tree(&item.file_path, &prepared, &item.language)
                .and_then(|(out, tree)| {
                    besra_signals::enrich_from_emit(
                        &item.file_path,
                        &item.content,
                        &item.language,
                        out,
                        &tree,
                        &prepared,
                        is_cuda,
                    )
                }) {
                Ok(res) => BatchFileOutput {
                    file_path: item.file_path,
                    result: Some(res),
                    error: None,
                },
                Err(err) => BatchFileOutput {
                    file_path: item.file_path,
                    result: None,
                    error: Some(err),
                },
            }
        })
        .collect()
}
