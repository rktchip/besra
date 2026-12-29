// Adapted for Besra from MIT codegraph-kernel (Copyright 2026 Google LLC).

use tree_sitter::Language;

extern "C" {
    fn tree_sitter_kotlin() -> *const ();
}

pub const LANGUAGES: [&str; 20] = [
    "typescript",
    "tsx",
    "javascript",
    "jsx",
    "java",
    "python",
    "go",
    "c",
    "cpp",
    "rust",
    "csharp",
    "php",
    "kotlin",
    "swift",
    "dart",
    "ruby",
    "lua",
    "luau",
    "solidity",
    "liquid",
];

pub fn grammar_for(language: &str) -> Option<Language> {
    match language {
        "typescript" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "javascript" | "jsx" => Some(tree_sitter_javascript::LANGUAGE.into()),
        "java" => Some(tree_sitter_java::LANGUAGE.into()),
        "python" => Some(tree_sitter_python::LANGUAGE.into()),
        "go" => Some(tree_sitter_go::LANGUAGE.into()),
        "c" => Some(tree_sitter_c::LANGUAGE.into()),
        "cpp" => Some(tree_sitter_cpp::LANGUAGE.into()),
        "rust" => Some(tree_sitter_rust::LANGUAGE.into()),
        "csharp" => Some(tree_sitter_c_sharp::LANGUAGE.into()),
        "php" => Some(tree_sitter_php::LANGUAGE_PHP.into()),
        "kotlin" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_kotlin) }.into())
        }
        "swift" => Some(tree_sitter_swift::LANGUAGE.into()),
        "dart" => Some(tree_sitter_dart::LANGUAGE.into()),
        "ruby" => Some(tree_sitter_ruby::LANGUAGE.into()),
        "lua" | "luau" => Some(tree_sitter_lua::LANGUAGE.into()),
        "solidity" => Some(tree_sitter_solidity::LANGUAGE.into()),
        _ => None,
    }
}
