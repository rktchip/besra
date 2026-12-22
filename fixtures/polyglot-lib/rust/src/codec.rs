pub struct Label {
    pub value: String,
    pub length: usize,
}

pub fn encode_label(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    cleaned
}

impl Label {
    pub fn from_raw(raw: &str) -> Self {
        let value = encode_label(raw);
        let length = value.len();
        Self { value, length }
    }
}
