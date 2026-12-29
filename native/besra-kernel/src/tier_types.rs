//! Lightweight intermediate extraction structs used by the Tier 1 + Tier 2
//! language modules. Map these into Besra's existing `FileExtraction` /
//! `buffers.rs` structs inside `native/besra-kernel/src/langs.rs`.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TierSymbol {
    pub name: String,
    pub fqn: String,
    pub kind: &'static str,
    pub start_line: u32, // 1-based inclusive
    pub end_line: u32,   // 1-based inclusive
    pub signature: Option<String>,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TierEdge {
    pub from_fqn: String,
    pub target: String,
    pub kind: &'static str, // "imports" | "calls" | "extends" | "implements" | "renders" | "includes"
    pub line: u32,          // 1-based
    pub type_only: bool,
}

#[derive(Debug, Default)]
pub struct TierExtraction {
    pub language: &'static str,
    pub symbols: Vec<TierSymbol>,
    pub edges: Vec<TierEdge>,
    pub parse_errors: u32,
}

#[inline]
pub fn line_at_offset(src: &str, byte_offset: usize) -> u32 {
    let clamped = byte_offset.min(src.len());
    src[..clamped].bytes().filter(|&b| b == b'\n').count() as u32 + 1
}

pub fn first_line_sig(src: &str, start_byte: usize, end_byte: usize) -> String {
    let slice = &src[start_byte.min(src.len())..end_byte.min(src.len())];
    let first = slice.lines().next().unwrap_or("").trim();
    if first.len() > 160 {
        format!("{}...", &first[..157])
    } else {
        first.to_string()
    }
}
