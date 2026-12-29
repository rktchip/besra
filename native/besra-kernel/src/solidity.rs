//! Native Tree-sitter Solidity extractor (`tree-sitter-solidity = "1.2.13"`).

use tree_sitter::{Node, Parser};

use crate::tier_types::{first_line_sig, TierEdge, TierExtraction, TierSymbol};

pub fn extract_solidity(module_fqn: &str, src: &str) -> Result<TierExtraction, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_solidity::LANGUAGE.into())
        .map_err(|e| format!("solidity set_language failed: {e}"))?;

    let tree = parser
        .parse(src, None)
        .ok_or_else(|| "solidity parse returned None".to_string())?;

    let mut ex = TierExtraction {
        language: "solidity",
        ..Default::default()
    };
    walk(tree.root_node(), src, module_fqn, &mut Vec::new(), &mut ex);
    Ok(ex)
}

fn node_text<'a>(n: Node, src: &'a str) -> &'a str {
    n.utf8_text(src.as_bytes()).unwrap_or("")
}

fn extract_quoted(text: &str) -> Option<String> {
    for q in ['"', '\''] {
        if let Some(s) = text.find(q) {
            let rest = &text[s + 1..];
            if let Some(e) = rest.find(q) {
                return Some(rest[..e].to_string());
            }
        }
    }
    None
}

fn walk(node: Node, src: &str, module_fqn: &str, scope: &mut Vec<String>, ex: &mut TierExtraction) {
    if node.is_error() {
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
        "import_directive" => {
            if let Some(path) = extract_quoted(node_text(node, src)) {
                ex.edges.push(TierEdge {
                    from_fqn: current_fqn,
                    target: path,
                    kind: "imports",
                    line,
                    type_only: false,
                });
            }
            return;
        }
        "contract_declaration" | "interface_declaration" | "library_declaration" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let fqn = format!("{current_fqn}.{name}");
                let sym_kind = match kind {
                    "interface_declaration" => "interface",
                    "library_declaration" => "module",
                    _ => "contract",
                };
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn: fqn.clone(),
                    kind: sym_kind,
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: true,
                });

                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if child.kind() == "inheritance_specifier" {
                        let base = node_text(child, src)
                            .split('(')
                            .next()
                            .unwrap_or("")
                            .trim();
                        if !base.is_empty() {
                            ex.edges.push(TierEdge {
                                from_fqn: fqn.clone(),
                                target: base.to_string(),
                                kind: "extends",
                                line,
                                type_only: false,
                            });
                        }
                    }
                }

                scope.push(name);
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    walk(child, src, module_fqn, scope, ex);
                }
                scope.pop();
                return;
            }
        }
        "function_definition"
        | "modifier_definition"
        | "constructor_definition"
        | "event_definition"
        | "error_declaration"
        | "struct_declaration"
        | "enum_declaration" => {
            let name = if kind == "constructor_definition" {
                "constructor".to_string()
            } else {
                node.child_by_field_name("name")
                    .map(|n| node_text(n, src).trim().to_string())
                    .unwrap_or_default()
            };
            if !name.is_empty() {
                let sig = first_line_sig(src, node.start_byte(), node.end_byte());
                let sym_kind = match kind {
                    "modifier_definition" => "modifier",
                    "event_definition" => "event",
                    "error_declaration" => "type",
                    "struct_declaration" => "struct",
                    "enum_declaration" => "enum",
                    _ => {
                        if scope.is_empty() {
                            "function"
                        } else {
                            "method"
                        }
                    }
                };
                let exported = sig.contains("external")
                    || sig.contains("public")
                    || matches!(sym_kind, "event" | "type" | "struct" | "enum" | "modifier");
                let fqn = format!("{current_fqn}.{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn,
                    kind: sym_kind,
                    start_line: line,
                    end_line,
                    signature: Some(sig),
                    exported,
                });

                if matches!(
                    kind,
                    "function_definition" | "modifier_definition" | "constructor_definition"
                ) {
                    scope.push(name);
                    let mut c = node.walk();
                    for child in node.children(&mut c) {
                        walk(child, src, module_fqn, scope, ex);
                    }
                    scope.pop();
                    return;
                }
            }
        }
        "call_expression" => {
            if let Some(func) = node.child_by_field_name("function") {
                let raw = node_text(func, src).trim();
                let target = raw.rsplit('.').next().unwrap_or(raw);
                if !target.is_empty()
                    && !matches!(target, "require" | "revert" | "assert" | "keccak256" | "abi")
                {
                    ex.edges.push(TierEdge {
                        from_fqn: current_fqn,
                        target: target.to_string(),
                        kind: "calls",
                        line,
                        type_only: false,
                    });
                }
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk(child, src, module_fqn, scope, ex);
    }
}
