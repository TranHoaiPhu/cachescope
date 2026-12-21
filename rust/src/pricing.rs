use crate::types::ModelPricing;

fn anthropic_pricing(input: f64, output: f64) -> ModelPricing {
    ModelPricing {
        input,
        output,
        cache_read: input * 0.1,
        cache_write_5m: input * 1.25,
        cache_write_1h: input * 2.0,
    }
}

fn flat_cache_pricing(input: f64, output: f64, cache_read: f64) -> ModelPricing {
    ModelPricing {
        input,
        output,
        cache_read,
        cache_write_5m: input,
        cache_write_1h: input,
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

/// Strip provider/region prefixes and version suffixes like `-v1:0`.
pub fn normalize_model_name(raw: &str) -> String {
    let mut s = raw.trim();
    for region in ["global.", "us.", "eu.", "ap."] {
        if let Some(rest) = strip_prefix_ci(s, region) {
            s = rest;
            break;
        }
    }
    for prov in ["anthropic.", "openai/", "anthropic/", "google/"] {
        if let Some(rest) = strip_prefix_ci(s, prov) {
            s = rest;
            break;
        }
    }
    // Strip trailing `-v<digits>:<digits>`.
    if let Some(pos) = s.rfind("-v") {
        let tail = &s[pos + 2..];
        if let Some(colon) = tail.find(':') {
            let a = &tail[..colon];
            let b = &tail[colon + 1..];
            if !a.is_empty() && !b.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit()) {
                s = &s[..pos];
            }
        }
    }
    s.to_string()
}

fn is_opus_40_41(lower: &str) -> bool {
    if let Some(idx) = lower.find("claude-opus-4") {
        let after = &lower[idx + "claude-opus-4".len()..];
        if after.is_empty() {
            return true;
        }
        let b = after.as_bytes();
        if (b[0] == b'-' || b[0] == b'.') && b.len() >= 2 && (b[1] == b'0' || b[1] == b'1') {
            return b.len() == 2 || !b[2].is_ascii_digit();
        }
        if b[0] == b'-' && b.len() >= 9 && b[1..9].iter().all(|c| c.is_ascii_digit()) {
            return true;
        }
        if !b[0].is_ascii_digit() && b[0] != b'.' && b[0] != b'-' {
            return true;
        }
    }
    false
}

fn is_opus_45_plus(lower: &str) -> bool {
    if let Some(idx) = lower.find("claude-opus-4") {
        let after = &lower[idx + "claude-opus-4".len()..];
        let b = after.as_bytes();
        if b.len() >= 2 && (b[0] == b'-' || b[0] == b'.') && (b'5'..=b'9').contains(&b[1]) {
            return true;
        }
    }
    false
}

fn contains_word_o3(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(rel) = lower[start..].find("o3") {
        let idx = start + rel;
        let left_ok = idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_');
        let end = idx + 2;
        let right_ok = end == bytes.len() || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_');
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

pub fn get_model_pricing(model_id: &str) -> Option<ModelPricing> {
    let normalized = normalize_model_name(model_id);
    let lower = normalized.to_ascii_lowercase();

    if is_opus_40_41(&lower) {
        return Some(anthropic_pricing(15.0, 75.0));
    }
    if is_opus_45_plus(&lower) || lower.contains("claude-opus-5") {
        return Some(anthropic_pricing(5.0, 25.0));
    }
    if lower.contains("claude-3-opus") {
        return Some(anthropic_pricing(15.0, 75.0));
    }
    if lower.contains("claude-fable") {
        return Some(anthropic_pricing(8.0, 40.0));
    }
    if lower.contains("claude-sonnet") || lower.contains("claude-3-5-sonnet") || lower.contains("claude-3-7-sonnet") {
        return Some(anthropic_pricing(3.0, 15.0));
    }
    if lower.contains("claude-haiku-4") || lower.contains("claude-haiku-5") {
        return Some(anthropic_pricing(1.0, 5.0));
    }
    if lower.contains("claude-3-5-haiku") {
        return Some(anthropic_pricing(0.8, 4.0));
    }
    if lower.contains("claude-3-haiku") {
        return Some(anthropic_pricing(0.25, 1.25));
    }

    // OpenAI families
    if lower.contains("gpt-5") && lower.contains("-mini") {
        return Some(flat_cache_pricing(0.25, 2.0, 0.025));
    }
    if lower.contains("gpt-5") && lower.contains("-nano") {
        return Some(flat_cache_pricing(0.05, 0.4, 0.005));
    }
    if lower.contains("gpt-5") || lower.contains("gpt-6") {
        return Some(flat_cache_pricing(1.25, 10.0, 0.125));
    }
    if lower.contains("gpt-4.1-mini") {
        return Some(flat_cache_pricing(0.4, 1.6, 0.1));
    }
    if lower.contains("gpt-4.1-nano") {
        return Some(flat_cache_pricing(0.1, 0.4, 0.025));
    }
    if lower.contains("gpt-4.1") {
        return Some(flat_cache_pricing(2.0, 8.0, 0.5));
    }
    if lower.contains("gpt-4o-mini") {
        return Some(flat_cache_pricing(0.15, 0.6, 0.075));
    }
    if lower.contains("gpt-4o") {
        return Some(flat_cache_pricing(2.5, 10.0, 1.25));
    }
    if lower.contains("o3-mini") || lower.contains("o4-mini") {
        return Some(flat_cache_pricing(1.1, 4.4, 0.275));
    }
    if contains_word_o3(&lower) {
        return Some(flat_cache_pricing(2.0, 8.0, 0.5));
    }

    // Google Gemini families
    if lower.contains("gemini-2.5-pro") || (lower.contains("gemini-3") && lower.contains("-pro")) || lower.contains("gemini-4") {
        return Some(flat_cache_pricing(1.25, 10.0, 0.3125));
    }
    if lower.contains("gemini-2.5-flash-lite") {
        return Some(flat_cache_pricing(0.1, 0.4, 0.025));
    }
    if lower.contains("gemini-2.5-flash") || (lower.contains("gemini-3") && lower.contains("-flash")) {
        return Some(flat_cache_pricing(0.3, 2.5, 0.075));
    }

    // DeepSeek
    if lower.contains("deepseek") {
        return Some(flat_cache_pricing(0.28, 0.42, 0.028));
    }

    None
}

pub fn supports_anthropic_ttl_tiers(model_id: &str) -> bool {
    normalize_model_name(model_id).to_ascii_lowercase().contains("claude")
}
