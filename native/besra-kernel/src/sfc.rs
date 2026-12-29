//! Zero-crate Single-File Component (SFC) extractor for Vue, Svelte, and Astro.
//! Extracts `<script>` blocks and Astro `---` frontmatter with exact 1-based
//! line alignment (leading `\n` padding) so Besra's existing TS/JS extractor
//! produces exact disk line numbers, plus template `<Component />` render edges.

use crate::tier_types::{line_at_offset, TierEdge, TierExtraction, TierSymbol};

#[derive(Debug, Clone)]
pub struct ScriptBlock {
    pub is_ts: bool,
    pub start_line: u32,
    pub padded_source: String,
}

#[derive(Debug, Clone)]
pub struct SfcSplitResult {
    pub blocks: Vec<ScriptBlock>,
    pub template_components: Vec<(String, u32)>,
}

pub fn split_sfc(ext: &str, src: &str) -> SfcSplitResult {
    let mut blocks = Vec::new();
    let mut template_start = 0usize;

    if ext == "astro" {
        let trimmed_start = src.len()
            - src
                .trim_start_matches(|c| c == '\u{feff}' || c == ' ' || c == '\t' || c == '\r' || c == '\n')
                .len();
        if src[trimmed_start..].starts_with("---") {
            let after_open = trimmed_start + 3;
            let fm_start = src[after_open..]
                .find('\n')
                .map(|i| after_open + i + 1)
                .unwrap_or(src.len());
            if let Some(close_rel) = find_frontmatter_close(&src[fm_start..]) {
                let fm_end = fm_start + close_rel;
                let start_line = line_at_offset(src, fm_start);
                blocks.push(ScriptBlock {
                    is_ts: true,
                    start_line,
                    padded_source: pad_to_line(start_line, &src[fm_start..fm_end]),
                });
                template_start = (fm_end + 3).min(src.len());
            }
        }
    }

    let lower = src.to_ascii_lowercase();
    let mut cursor = template_start;
    while let Some(open_rel) = lower[cursor..].find("<script") {
        let open_pos = cursor + open_rel;
        let after_tag = open_pos + 7;
        if let Some(next_ch) = lower.as_bytes().get(after_tag) {
            if !next_ch.is_ascii_whitespace() && *next_ch != b'>' {
                cursor = after_tag;
                continue;
            }
        }
        let Some(tag_end_rel) = lower[after_tag..].find('>') else {
            break;
        };
        let open_tag_header = &lower[open_pos..after_tag + tag_end_rel];
        let body_start = after_tag + tag_end_rel + 1;
        let Some(close_rel) = lower[body_start..].find("</script>") else {
            break;
        };
        let body_end = body_start + close_rel;

        let body = &src[body_start..body_end];
        if !body.trim().is_empty() {
            let is_ts = ext == "astro"
                || open_tag_header.contains("lang=\"ts\"")
                || open_tag_header.contains("lang='ts'")
                || open_tag_header.contains("lang=\"tsx\"")
                || open_tag_header.contains("lang='tsx'");
            let start_line = line_at_offset(src, body_start);
            blocks.push(ScriptBlock {
                is_ts,
                start_line,
                padded_source: pad_to_line(start_line, body),
            });
        }
        cursor = body_end + "</script>".len();
    }

    let template_components = extract_template_components(src);
    SfcSplitResult {
        blocks,
        template_components,
    }
}

fn find_frontmatter_close(rest: &str) -> Option<usize> {
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim() == "---" {
            return Some(offset);
        }
        offset += line.len();
    }
    None
}

fn pad_to_line(start_line: u32, body: &str) -> String {
    let mut out = String::with_capacity((start_line as usize) + body.len());
    for _ in 1..start_line {
        out.push('\n');
    }
    out.push_str(body);
    out
}

fn extract_template_components(src: &str) -> Vec<(String, u32)> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    let mut line: u32 = 1;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            line += 1;
            i += 1;
            continue;
        }
        if bytes[i] == b'<' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_uppercase() {
            let start = i + 1;
            let mut j = start + 1;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_' || bytes[j] == b'.')
            {
                j += 1;
            }
            if j < bytes.len()
                && (bytes[j].is_ascii_whitespace() || bytes[j] == b'>' || bytes[j] == b'/')
            {
                let name = &src[start..j];
                if !matches!(name, "DOCTYPE" | "Fragment" | "Slot") {
                    out.push((name.to_string(), line));
                }
            }
            i = j;
            continue;
        }
        i += 1;
    }
    out
}

pub fn extract_sfc_shell(ext: &str, file_stem: &str, src: &str) -> (TierExtraction, SfcSplitResult) {
    let split = split_sfc(ext, src);
    let total_lines = src.lines().count().max(1) as u32;
    let lang = match ext {
        "vue" => "vue",
        "svelte" => "svelte",
        _ => "astro",
    };

    let mut ex = TierExtraction {
        language: lang,
        ..Default::default()
    };

    ex.symbols.push(TierSymbol {
        name: file_stem.to_string(),
        fqn: file_stem.to_string(),
        kind: "component",
        start_line: 1,
        end_line: total_lines,
        signature: Some(format!("<{file_stem} /> ({lang} SFC)")),
        exported: true,
    });

    for (comp, line) in &split.template_components {
        ex.edges.push(TierEdge {
            from_fqn: file_stem.to_string(),
            target: comp.clone(),
            kind: "renders",
            line: *line,
            type_only: false,
        });
    }

    (ex, split)
}
