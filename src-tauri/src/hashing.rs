use sha2::Digest;
use sha2::Sha256;
use std::fs;
use std::io::Read;

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    bytes_to_hex(&hasher.finalize())
}

pub(crate) fn sha256_from_path(path: Option<&str>) -> Result<Option<String>, String> {
    let Some(path) = path else {
        return Ok(None);
    };
    let mut file =
        fs::File::open(path).map_err(|e| format!("Could not open output file for SHA-256: {e}"))?;
    sha256_from_reader(&mut file, |_| Ok(())).map(Some)
}

/// Share the streaming hash implementation with cancellable local imports.
pub(crate) fn sha256_from_reader(
    reader: &mut impl Read,
    mut progress: impl FnMut(u64) -> Result<(), String>,
) -> Result<String, String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0;
    loop {
        progress(total)?;
        let read = reader
            .read(&mut buffer)
            .map_err(|e| format!("Could not read output file for SHA-256: {e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        total += read as u64;
    }
    Ok(bytes_to_hex(&hasher.finalize()))
}

pub(crate) fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}
