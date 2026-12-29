//! Native Tree-sitter Dart / Flutter extractor (`tree-sitter-dart = "0.3.0"`).

use tree_sitter::{Node, Parser};

use crate::tier_types::{first_line_sig, TierEdge, TierExtraction, TierSymbol};

pub fn extract_dart(module_fqn: &str, src: &str) -> Result<TierExtraction, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_dart::LANGUAGE.into())
        .map_err(|e| format!("dart set_language failed: {e}"))?;

    let tree = parser
        .parse(src, None)
        .ok_or_else(|| "dart parse returned None".to_string())?;

    let mut ex = TierExtraction {
        language: "dart",
        ..Default::default()
    };
    walk(tree.root_node(), src, module_fqn, &mut Vec::new(), &mut ex);
    Ok(ex)
}

fn node_text<'a>(n: Node, src: &'a str) -> &'a str {
    n.utf8_text(src.as_bytes()).unwrap_or("")
}

fn extract_quoted(text: &str) -> Option<String> {
    for q in ['\'', '"'] {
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
        "import_or_export" | "part_directive" | "part_of_directive" => {
            if let Some(uri) = extract_quoted(node_text(node, src)) {
                ex.edges.push(TierEdge {
                    from_fqn: current_fqn,
                    target: uri,
                    kind: "imports",
                    line,
                    type_only: false,
                });
            }
            return;
        }
        "class_definition" | "class_declaration" | "mixin_declaration" | "extension_declaration" | "enum_declaration" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let fqn = format!("{current_fqn}.{name}");
                let sym_kind = match kind {
                    "enum_declaration" => "enum",
                    "mixin_declaration" | "extension_declaration" => "interface",
                    _ => "class",
                };
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn: fqn.clone(),
                    kind: sym_kind,
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: !name.starts_with('_'),
                });

                let mut c = node.walk();
                for child in node.children(&mut c) {
                    if matches!(child.kind(), "superclass" | "interfaces" | "mixins") {
                        let edge_kind = if child.kind() == "superclass" { "extends" } else { "implements" };
                        let mut stack = vec![child];
                        while let Some(cur) = stack.pop() {
                            if cur.kind() == "type_identifier" {
                                ex.edges.push(TierEdge {
                                    from_fqn: fqn.clone(),
                                    target: node_text(cur, src).trim().to_string(),
                                    kind: edge_kind,
                                    line,
                                    type_only: false,
                                });
                                continue;
                            }
                            if matches!(cur.kind(), "type_arguments" | "type_parameters") {
                                continue;
                            }
                            let mut w = cur.walk();
                            for sub in cur.children(&mut w) {
                                stack.push(sub);
                            }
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
        "function_signature" | "method_signature" | "getter_signature" | "setter_signature" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let body_end = node
                    .next_named_sibling()
                    .filter(|s| s.kind() == "function_body")
                    .map(|s| s.end_position().row as u32 + 1)
                    .unwrap_or(end_line);
                let fqn = format!("{current_fqn}.{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn,
                    kind: if scope.is_empty() { "function" } else { "method" },
                    start_line: line,
                    end_line: body_end,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: !name.starts_with('_'),
                });
            }
        }
        "selector" => {
            let text = node_text(node, src);
            if text.contains('(') {
                if let Some(id) = find_first_ident(node, src) {
                    ex.edges.push(TierEdge {
                        from_fqn: current_fqn,
                        target: id,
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

fn find_first_ident(node: Node, src: &str) -> Option<String> {
    let mut c = node.walk();
    for child in node.children(&mut c) {
        if child.kind() == "identifier" {
            return Some(node_text(child, src).trim().to_string());
        }
        if let Some(found) = find_first_ident(child, src) {
            return Some(found);
        }
    }
    None
}
