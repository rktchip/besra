pub mod codec;

pub use crate::codec::encode_label;

pub fn normalize_tag(input: &str) -> String {
    let trimmed = input.trim().to_ascii_lowercase();
    encode_label(&trimmed)
}
