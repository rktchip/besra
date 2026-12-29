//! Native Tree-sitter Lua & Luau extractor (`tree-sitter-lua = "0.5.0"`).

use tree_sitter::{Node, Parser};

use crate::tier_types::{first_line_sig, line_at_offset, TierEdge, TierExtraction, TierSymbol};

pub fn extract_lua(module_fqn: &str, src: &str, is_luau: bool) -> Result<TierExtraction, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_lua::LANGUAGE.into())
        .map_err(|e| format!("lua set_language failed: {e}"))?;

    let mut ex = TierExtraction {
        language: if is_luau { "luau" } else { "lua" },
        ..Default::default()
    };

    if is_luau {
        extract_luau_types(module_fqn, src, &mut ex);
    }

    let tree = parser
        .parse(src, None)
        .ok_or_else(|| "lua parse returned None".to_string())?;
    walk(tree.root_node(), src, module_fqn, &mut Vec::new(), &mut ex);
    Ok(ex)
}

fn extract_luau_types(module_fqn: &str, src: &str, ex: &mut TierExtraction) {
    let mut offset = 0usize;
    for line_str in src.split_inclusive('\n') {
        let trimmed = line_str.trim();
        let (exported, rest) = if let Some(r) = trimmed.strip_prefix("export type ") {
            (true, Some(r))
        } else if let Some(r) = trimmed.strip_prefix("type ") {
            (false, Some(r))
        } else {
            (false, None)
        };
        if let Some(r) = rest {
            if let Some(name) = r.split(|c: char| c.is_whitespace() || c == '<' || c == '=').next() {
                if !name.is_empty() {
                    let line = line_at_offset(src, offset);
                    ex.symbols.push(TierSymbol {
                        name: name.to_string(),
                        fqn: format!("{module_fqn}.{name}"),
                        kind: "type",
                        start_line: line,
                        end_line: line,
                        signature: Some(trimmed.to_string()),
                        exported,
                    });
                }
            }
        }
        offset += line_str.len();
    }
}

fn node_text<'a>(n: Node, src: &'a str) -> &'a str {
    n.utf8_text(src.as_bytes()).unwrap_or("")
}

fn walk(node: Node, src: &str, module_fqn: &str, scope: &mut Vec<String>, ex: &mut TierExtraction) {
    if node.is_error() && ex.language != "luau" {
        ex.parse_errors += 1;
    }

    let kind = node.kind();
    let line = node.start_position().row as u32 + 1;
    let end_line = node.end_position().row as u32 + 1;
    let current_fqn = if scope.is_empty() {
        module_fqn.to_string()
    } else {
        format!("{module_fqn}.{}", scope.join("."))
    };

    match kind {
        "function_declaration" => {
            let raw_name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !raw_name.is_empty() {
                let is_local = node_text(node, src).trim_start().starts_with("local ");
                let short = raw_name
                    .rsplit(|c| c == '.' || c == ':')
                    .next()
                    .unwrap_or(&raw_name)
                    .to_string();
                let fqn = format!("{module_fqn}.{raw_name}");
                ex.symbols.push(TierSymbol {
                    name: short.clone(),
                    fqn,
                    kind: if raw_name.contains(':') || raw_name.contains('.') {
                        "method"
                    } else {
                        "function"
                    },
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: !is_local,
                });

                scope.push(short);
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    walk(child, src, module_fqn, scope, ex);
                }
                scope.pop();
                return;
            }
        }
        "function_call" => {
            let name_str = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim())
                .unwrap_or("");
            if name_str == "require" {
                if let Some(args) = node.child_by_field_name("arguments") {
                    let target = node_text(args, src)
                        .trim()
                        .trim_matches(|c| c == '(' || c == ')' || c == '\'' || c == '"' || c == ' ');
                    if !target.is_empty() {
                        ex.edges.push(TierEdge {
                            from_fqn: current_fqn,
                            target: target.to_string(),
                            kind: "imports",
                            line,
                            type_only: false,
                        });
                    }
                }
            } else if !name_str.is_empty() {
                let callee = name_str.rsplit(|c| c == '.' || c == ':').next().unwrap_or(name_str);
                ex.edges.push(TierEdge {
                    from_fqn: current_fqn,
                    target: callee.to_string(),
                    kind: "calls",
                    line,
                    type_only: false,
                });
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk(child, src, module_fqn, scope, ex);
    }
}
