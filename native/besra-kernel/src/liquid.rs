//! Zero-dependency deterministic Shopify Liquid extractor (`.liquid`).

use crate::tier_types::{line_at_offset, TierEdge, TierExtraction, TierSymbol};

pub fn extract_liquid(file_stem: &str, src: &str) -> TierExtraction {
    let mut ex = TierExtraction {
        language: "liquid",
        ..Default::default()
    };
    let total_lines = src.lines().count().max(1) as u32;

    ex.symbols.push(TierSymbol {
        name: file_stem.to_string(),
        fqn: file_stem.to_string(),
        kind: "section",
        start_line: 1,
        end_line: total_lines,
        signature: Some(format!("liquid:{file_stem}")),
        exported: true,
    });

    let mut cursor = 0usize;
    while let Some(open_rel) = src[cursor..].find("{%") {
        let open_pos = cursor + open_rel;
        let tag_body_start = open_pos + 2;
        let Some(close_rel) = src[tag_body_start..].find("%}") else {
            break;
        };
        let tag_body_end = tag_body_start + close_rel;
        let raw_tag = src[tag_body_start..tag_body_end]
            .trim()
            .trim_start_matches('-')
            .trim_end_matches('-')
            .trim();
        let line = line_at_offset(src, open_pos);

        if let Some((kw, rest)) = split_first_word(raw_tag) {
            match kw {
                "render" | "include" | "section" | "sections" | "layout" => {
                    if let Some(target) = extract_quoted_or_ident(rest) {
                        let edge_kind = match kw {
                            "render" => "renders",
                            "include" => "includes",
                            _ => "imports",
                        };
                        let normalized = match kw {
                            "render" | "include" => format!("snippets/{target}.liquid"),
                            "section" => format!("sections/{target}.liquid"),
                            "sections" => format!("sections/{target}.json"),
                            "layout" => format!("layout/{target}.liquid"),
                            _ => target.to_string(),
                        };
                        ex.edges.push(TierEdge {
                            from_fqn: file_stem.to_string(),
                            target: normalized,
                            kind: edge_kind,
                            line,
                            type_only: false,
                        });
                    }
                }
                "assign" => {
                    if let Some(var_name) = rest.split('=').next().map(str::trim) {
                        if is_ident(var_name) {
                            ex.symbols.push(TierSymbol {
                                name: var_name.to_string(),
                                fqn: format!("{file_stem}.{var_name}"),
                                kind: "variable",
                                start_line: line,
                                end_line: line,
                                signature: Some(format!("assign {var_name}")),
                                exported: false,
                            });
                        }
                    }
                }
                "capture" => {
                    if let Some((var_name, _)) = split_first_word(rest) {
                        if is_ident(var_name) {
                            ex.symbols.push(TierSymbol {
                                name: var_name.to_string(),
                                fqn: format!("{file_stem}.{var_name}"),
                                kind: "variable",
                                start_line: line,
                                end_line: line,
                                signature: Some(format!("capture {var_name}")),
                                exported: false,
                            });
                        }
                    }
                }
                "schema" => {
                    if let Some(end_rel) = src[tag_body_end + 2..].find("endschema") {
                        let end_line = line_at_offset(src, tag_body_end + 2 + end_rel);
                        ex.symbols.push(TierSymbol {
                            name: "schema".to_string(),
                            fqn: format!("{file_stem}.schema"),
                            kind: "type",
                            start_line: line,
                            end_line,
                            signature: Some("{% schema %}".to_string()),
                            exported: true,
                        });
                    }
                }
                _ => {}
            }
        }
        cursor = tag_body_end + 2;
    }

    ex
}

fn split_first_word(s: &str) -> Option<(&str, &str)> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    match s.find(|c: char| c.is_whitespace()) {
        Some(idx) => Some((&s[..idx], s[idx..].trim())),
        None => Some((s, "")),
    }
}

fn extract_quoted_or_ident(s: &str) -> Option<&str> {
    let s = s.trim();
    for q in ['\'', '"'] {
        if let Some(rest) = s.strip_prefix(q) {
            if let Some(end) = rest.find(q) {
                return Some(&rest[..end]);
            }
        }
    }
    let ident = s.split(|c: char| c.is_whitespace() || c == ',').next()?;
    if ident.is_empty() || ident == "none" {
        None
    } else {
        Some(ident)
    }
}

fn is_ident(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
