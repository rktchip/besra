//! Native Tree-sitter Ruby / Rails extractor (`tree-sitter-ruby = "0.23.1"`).

use tree_sitter::{Node, Parser};

use crate::tier_types::{first_line_sig, TierEdge, TierExtraction, TierSymbol};

pub fn extract_ruby(module_fqn: &str, src: &str) -> Result<TierExtraction, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_ruby::LANGUAGE.into())
        .map_err(|e| format!("ruby set_language failed: {e}"))?;

    let tree = parser
        .parse(src, None)
        .ok_or_else(|| "ruby parse returned None".to_string())?;

    let mut ex = TierExtraction {
        language: "ruby",
        ..Default::default()
    };
    walk(tree.root_node(), src, module_fqn, &mut Vec::new(), &mut ex);
    Ok(ex)
}

fn node_text<'a>(n: Node, src: &'a str) -> &'a str {
    n.utf8_text(src.as_bytes()).unwrap_or("")
}

fn strip_quotes(s: &str) -> String {
    s.trim().trim_matches(|c| c == '\'' || c == '"').to_string()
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
        format!("{module_fqn}::{}", scope.join("::"))
    };

    match kind {
        "module" | "class" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let fqn = format!("{current_fqn}::{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn: fqn.clone(),
                    kind: if kind == "module" { "module" } else { "class" },
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: true,
                });

                if let Some(sup) = node.child_by_field_name("superclass") {
                    let base = node_text(sup, src).trim_start_matches('<').trim();
                    if !base.is_empty() {
                        ex.edges.push(TierEdge {
                            from_fqn: fqn,
                            target: base.to_string(),
                            kind: "extends",
                            line,
                            type_only: false,
                        });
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
        "method" | "singleton_method" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).trim().to_string())
                .unwrap_or_default();
            if !name.is_empty() {
                let fqn = format!("{current_fqn}#{name}");
                ex.symbols.push(TierSymbol {
                    name: name.clone(),
                    fqn,
                    kind: if scope.is_empty() { "function" } else { "method" },
                    start_line: line,
                    end_line,
                    signature: Some(first_line_sig(src, node.start_byte(), node.end_byte())),
                    exported: !name.starts_with('_'),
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
        "call" => {
            let method = node
                .child_by_field_name("method")
                .map(|n| node_text(n, src).trim())
                .unwrap_or("");
            if matches!(method, "require" | "require_relative") {
                if let Some(args) = node.child_by_field_name("arguments") {
                    let target = strip_quotes(node_text(args, src).trim_matches(|c| c == '(' || c == ')'));
                    if !target.is_empty() {
                        ex.edges.push(TierEdge {
                            from_fqn: current_fqn,
                            target,
                            kind: "imports",
                            line,
                            type_only: false,
                        });
                    }
                }
            } else if matches!(method, "include" | "extend" | "prepend") {
                if let Some(args) = node.child_by_field_name("arguments") {
                    let target = node_text(args, src).trim().to_string();
                    if !target.is_empty() {
                        ex.edges.push(TierEdge {
                            from_fqn: current_fqn,
                            target,
                            kind: "implements",
                            line,
                            type_only: false,
                        });
                    }
                }
            } else if !method.is_empty()
                && !matches!(
                    method,
                    "puts" | "p" | "raise" | "attr_reader" | "attr_accessor" | "attr_writer"
                )
            {
                ex.edges.push(TierEdge {
                    from_fqn: current_fqn,
                    target: method.to_string(),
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
