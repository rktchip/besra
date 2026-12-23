// Adapted for Besra from MIT codegraph-kernel build.rs (Copyright 2026 Google LLC).

fn main() {
    napi_build::setup();

    let mut kotlin = cc::Build::new();
    kotlin.include("third_party/grammars/kotlin");
    kotlin.file("third_party/grammars/kotlin/parser.c");
    kotlin.file("third_party/grammars/kotlin/scanner.c");
    kotlin.flag_if_supported("-Wno-unused-parameter");
    kotlin.flag_if_supported("-Wno-unused-but-set-variable");
    kotlin.flag_if_supported("-Wno-trigraphs");
    kotlin.flag_if_supported("-utf-8");
    kotlin.compile("tree-sitter-kotlin");
    println!("cargo:rerun-if-changed=third_party/grammars/kotlin");
}
