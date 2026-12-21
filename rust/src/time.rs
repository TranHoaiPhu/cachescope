use std::time::{SystemTime, UNIX_EPOCH};

/// Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe as i64 - 719_468)
}

/// Parse an ISO-8601 / RFC3339 timestamp or YYYY-MM-DD date into epoch milliseconds.
pub fn parse_timestamp_ms(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.len() < 10 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let days = days_from_civil(year, month, day)?;

    if s.len() == 10 {
        return Some((days * 86_400_000) as f64);
    }

    let sep = bytes[10];
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    let rest = &s[11..];
    if rest.len() < 5 || rest.as_bytes()[2] != b':' {
        return None;
    }
    let hour: i64 = rest[0..2].parse().ok()?;
    let min: i64 = rest[3..5].parse().ok()?;
    let mut idx = 5;
    let sec: i64 = if idx + 3 <= rest.len() && rest.as_bytes()[idx] == b':' {
        idx += 1;
        let v: i64 = rest[idx..idx + 2].parse().ok()?;
        idx += 2;
        v
    } else {
        0
    };
    let mut ms: i64 = 0;
    if idx < rest.len() && rest.as_bytes()[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < rest.len() && rest.as_bytes()[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &rest[frac_start..idx];
        let mut scale = 100;
        for ch in frac.bytes().take(3) {
            ms += (ch - b'0') as i64 * scale;
            scale /= 10;
        }
    }

    let mut offset_ms: i64 = 0;
    if idx < rest.len() {
        let tz = &rest[idx..];
        if tz == "Z" || tz == "z" {
            offset_ms = 0;
        } else if tz.starts_with('+') || tz.starts_with('-') {
            let sign = if tz.starts_with('-') { -1i64 } else { 1i64 };
            let tz_body = &tz[1..];
            let (tz_h, tz_m): (i64, i64) = if let Some(colon) = tz_body.find(':') {
                (tz_body[..colon].parse().ok()?, tz_body[colon + 1..].parse().ok()?)
            } else if tz_body.len() == 4 {
                (tz_body[..2].parse().ok()?, tz_body[2..].parse().ok()?)
            } else if tz_body.len() == 2 {
                (tz_body.parse().ok()?, 0)
            } else {
                return None;
            };
            offset_ms = sign * (tz_h * 3_600_000 + tz_m * 60_000);
        } else {
            return None;
        }
    }

    if !(0..=23).contains(&hour) || !(0..=59).contains(&min) || !(0..=60).contains(&sec) {
        return None;
    }
    let total_ms = days * 86_400_000 + hour * 3_600_000 + min * 60_000 + sec * 1_000 + ms - offset_ms;
    Some(total_ms as f64)
}

pub fn now_epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn parse_since(value: &str, now_ms: f64) -> Result<f64, String> {
    let trimmed = value.trim();
    if trimmed.len() >= 2 {
        let (digits, unit) = trimmed.split_at(trimmed.len() - 1);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            let mult = match unit.to_ascii_lowercase().as_str() {
                "m" => Some(60_000.0),
                "h" => Some(3_600_000.0),
                "d" => Some(86_400_000.0),
                "w" => Some(7.0 * 86_400_000.0),
                _ => None,
            };
            if let Some(m) = mult {
                let amount: f64 = digits
                    .parse()
                    .map_err(|_| format!("Invalid --since value: {value}"))?;
                return Ok(now_ms - amount * m);
            }
        }
    }
    parse_timestamp_ms(trimmed).ok_or_else(|| format!("Invalid --since value: {value}"))
}
