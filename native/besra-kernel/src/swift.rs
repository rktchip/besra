//! Native Tree-sitter Swift extractor (`tree-sitter-swift = "=0.7.4"`).

use tree_sitter::{Node, Parser};

use crate::tier_types::{first_line_sig, TierEdge, TierExtraction, TierSymbol};

pub fn extract_swift(module_fqn: &str, src: &str) -> Result<TierExtraction, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_swift::LANGUAGE.into())
        .map_err(|e| format!("swift set_language failed: {e}"))?;

    let tree = parser
        .parse(src, None)
        .ok_or_else(|| "swift parse returned None".to_string())?;

    let mut ex = TierExtraction {
        language: "swift",
        ..Default::default()
    };
    walk(tree.root_node(), src, module_fqn, &mut Vec::new(), &mut ex);
    Ok(ex)
}

fn node_text<'a>(n: Node, src: &'a str) -> &'a str {
    n.utf8_text(src.as_bytes()).unwrap_or("")
}

fn is_public(node: Node, src: &str) -> bool {
    let text = first_line_sig(src, node.start_byte(), node.end_byte());
    !text.starts_with("private ") && !text.starts_with("fileprivate ")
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
        "import_declaration" => {
            let text = node_text(node, src);
            if let Some(target) = text.split_whitespace().last() {
                ex.edges.push(TierEdge {
                    from_fqn: current_fqn,
                    target: target.to_string(),
                    kind: "imports",
                    line,
                    type_only: false,
                });
            }
            return;
        }
        "class_declaration" | "protocol_declaration" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let sig = first_line_sig(src, node.start_byte(), node.end_byte());
                let sym_kind = if kind == "protocol_declaration" {
                    "interface"
                } else if sig.contains("struct ") {
                    "struct"
                } else if sig.contains("enum ") {
                    "enum"
                } else if sig.contains("extension ") {
                    "module"
                } else {
                    "class"
                };
                let fqn = format!("{current_fqn}.{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn: fqn.clone(),
                    kind: sym_kind,
                    start_line: line,
                    end_line,
                    signature: Some(sig),
                    exported: is_public(node, src),
                });

                let mut cursor = node.walk();
                for child in node.children(&mut cursor) {
                    if child.kind() == "inheritance_specifier" {
                        let base = node_text(child, src).trim();
                        if !base.is_empty() {
                            ex.edges.push(TierEdge {
                                from_fqn: fqn.clone(),
                                target: base.to_string(),
                                kind: "implements",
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
        "function_declaration" | "init_declaration" | "protocol_function_declaration" => {
            let name = if kind == "init_declaration" {
                "init".to_string()
            } else {
                node.child_by_field_name("name")
                    .map(|n| node_text(n, src).trim().to_string())
                    .unwrap_or_default()
            };
            if !name.is_empty() {
                let fqn = format!("{current_fqn}.{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn,
                    kind: if scope.is_empty() { "function" } else { "method" },
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: is_public(node, src),
                });
                scope.push(name);
                let mut c = node.walk();
                for child in node.children(&mut c) {
                    walk(child, src, module_fqn, scope, ex);
                }
                scope.pop();
                return;
            }
        }
        "call_expression" => {
            if let Some(callee) = node.child(0) {
                let raw = node_text(callee, src).trim();
                let target = raw.rsplit('.').next().unwrap_or(raw).trim();
                if !target.is_empty() && target.len() < 80 {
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
