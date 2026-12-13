pub const MAX_UPLOAD_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_IMAGE_DIMENSION: i32 = 4096;
pub const MAX_AI_IMAGE_DIMENSION: i32 = 8192;
pub const MAX_FILENAME_LENGTH: usize = 255;
pub const UPLOAD_INTENT_TTL_SECS: i64 = 10 * 60;
pub const UPLOAD_RATE_WINDOW_SECS: i64 = 60 * 60;
pub const MAX_OPEN_UPLOAD_INTENTS: usize = 10;
pub const MAX_UPLOAD_INTENTS_PER_WINDOW: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedImageInfo {
    pub mime_type: &'static str,
    pub extension: &'static str,
    pub width: i32,
    pub height: i32,
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u24_le(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 3)?;
    Some(u32::from(slice[0]) | (u32::from(slice[1]) << 8) | (u32::from(slice[2]) << 16))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn matches_ascii(bytes: &[u8], offset: usize, text: &[u8]) -> bool {
    bytes.get(offset..offset + text.len()) == Some(text)
}

fn parse_png(bytes: &[u8]) -> Option<DecodedImageInfo> {
    if bytes.len() < 24 {
        return None;
    }
    const SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes[..8] != SIG || !matches_ascii(bytes, 12, b"IHDR") {
        return None;
    }
    let width = i32::try_from(read_u32_be(bytes, 16)?).ok()?;
    let height = i32::try_from(read_u32_be(bytes, 20)?).ok()?;
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(DecodedImageInfo {
        mime_type: "image/png",
        extension: "png",
        width,
        height,
    })
}

fn parse_gif(bytes: &[u8]) -> Option<DecodedImageInfo> {
    if bytes.len() < 10 {
        return None;
    }
    if !matches_ascii(bytes, 0, b"GIF87a") && !matches_ascii(bytes, 0, b"GIF89a") {
        return None;
    }
    let width = i32::from(read_u16_le(bytes, 6)?);
    let height = i32::from(read_u16_le(bytes, 8)?);
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(DecodedImageInfo {
        mime_type: "image/gif",
        extension: "gif",
        width,
        height,
    })
}

fn parse_webp(bytes: &[u8]) -> Option<DecodedImageInfo> {
    if bytes.len() < 25 || !matches_ascii(bytes, 0, b"RIFF") || !matches_ascii(bytes, 8, b"WEBP") {
        return None;
    }

    if matches_ascii(bytes, 12, b"VP8X") {
        if bytes.len() < 30 {
            return None;
        }
        let width = i32::try_from(read_u24_le(bytes, 24)? + 1).ok()?;
        let height = i32::try_from(read_u24_le(bytes, 27)? + 1).ok()?;
        return (width > 0 && height > 0).then_some(DecodedImageInfo {
            mime_type: "image/webp",
            extension: "webp",
            width,
            height,
        });
    }

    if matches_ascii(bytes, 12, b"VP8L") {
        if *bytes.get(20)? != 0x2f {
            return None;
        }
        let bits = u32::from_le_bytes([
            *bytes.get(21)?,
            *bytes.get(22)?,
            *bytes.get(23)?,
            *bytes.get(24)?,
        ]);
        let width = i32::try_from((bits & 0x3fff) + 1).ok()?;
        let height = i32::try_from(((bits >> 14) & 0x3fff) + 1).ok()?;
        return (width > 0 && height > 0).then_some(DecodedImageInfo {
            mime_type: "image/webp",
            extension: "webp",
            width,
            height,
        });
    }

    if matches_ascii(bytes, 12, b"VP8 ") {
        if bytes.len() < 30 || bytes.get(23..26) != Some(&[0x9d, 0x01, 0x2a]) {
            return None;
        }
        let width = i32::from(read_u16_le(bytes, 26)? & 0x3fff);
        let height = i32::from(read_u16_le(bytes, 28)? & 0x3fff);
        return (width > 0 && height > 0).then_some(DecodedImageInfo {
            mime_type: "image/webp",
            extension: "webp",
            width,
            height,
        });
    }

    None
}

fn parse_jpeg(bytes: &[u8]) -> Option<DecodedImageInfo> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }

    let mut offset = 2;
    while offset + 1 < bytes.len() {
        if bytes[offset] != 0xff {
            return None;
        }
        while offset < bytes.len() && bytes[offset] == 0xff {
            offset += 1;
        }
        if offset >= bytes.len() {
            return None;
        }
        let marker = bytes[offset];
        offset += 1;

        if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if marker == 0xd9 || marker == 0xda {
            return None;
        }

        let segment_length = usize::from(read_u16_be(bytes, offset)?);
        if segment_length < 2 || offset + segment_length > bytes.len() {
            return None;
        }

        let is_sof = (0xc0..=0xc3).contains(&marker)
            || (0xc5..=0xc7).contains(&marker)
            || (0xc9..=0xcb).contains(&marker)
            || (0xcd..=0xcf).contains(&marker);

        if is_sof {
            if segment_length < 7 || offset + 7 > bytes.len() {
                return None;
            }
            let height = i32::from(read_u16_be(bytes, offset + 3)?);
            let width = i32::from(read_u16_be(bytes, offset + 5)?);
            if width <= 0 || height <= 0 {
                return None;
            }
            return Some(DecodedImageInfo {
                mime_type: "image/jpeg",
                extension: "jpg",
                width,
                height,
            });
        }

        offset += segment_length;
    }

    None
}

pub fn inspect_image_bytes(bytes: &[u8]) -> Option<DecodedImageInfo> {
    parse_png(bytes)
        .or_else(|| parse_jpeg(bytes))
        .or_else(|| parse_gif(bytes))
        .or_else(|| parse_webp(bytes))
}

pub fn validate_image_dimensions(width: f64, height: f64, max_dim: i32) -> Result<(i32, i32), String> {
    if !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
        || width > f64::from(max_dim)
        || height > f64::from(max_dim)
    {
        return Err(format!("Image dimensions must be between 1 and {max_dim}px"));
    }
    Ok((width.round() as i32, height.round() as i32))
}

pub fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c == '/' || c == '\\' { '_' } else { c })
        .filter(|c| (0x20..=0x7e).contains(&(*c as u32)))
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_FILENAME_LENGTH)
        .collect();

    if cleaned.is_empty() {
        "image".to_owned()
    } else {
        cleaned
    }
}

pub fn sanitize_canvas_dimension(value: Option<f64>, fallback: f64) -> f64 {
    match value {
        Some(v) if v.is_finite() && v > 0.0 => v.min(f64::from(MAX_AI_IMAGE_DIMENSION)),
        _ => fallback,
    }
}

pub fn fit_cover_scale(width: f64, height: f64, canvas_width: f64, canvas_height: f64) -> f64 {
    if width <= 0.0 || height <= 0.0 || canvas_width <= 0.0 || canvas_height <= 0.0 {
        return 1.0;
    }
    let scale_x = canvas_width / width;
    let scale_y = canvas_height / height;
    scale_x.max(scale_y).min(1.0)
}
