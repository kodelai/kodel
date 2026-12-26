//! `save_file`: the system's Save dialog, for a file a chat was given (the window cannot save a download of its
//! own). The window sends the file's name and its bytes in base64; the person picks where, and the bytes are written
//! there. The window is granted no permission of the dialog or the file system: it never names a path.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

use crate::error::{CommandError, SAVE_FAILED, SAVE_INVALID};

/// The longest name, in characters.
pub const NAME_MAX: usize = 200;
/// The largest file, in bytes: what the node keeps of one attached file.
pub const MAX_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, serde::Serialize)]
pub struct Saved {
    /// Whether the file was written; `false` when the person closed the dialog.
    pub saved: bool,
}

#[tauri::command]
pub async fn save_file<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    body_base64: String,
) -> Result<Saved, CommandError> {
    check(&name)?;
    let bytes = bytes_of(&body_base64)?;
    // The dialog waits for the person: it is shown off the async runtime's threads.
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        app.dialog().file().set_file_name(name).blocking_save_file()
    })
    .await
    .map_err(|e| CommandError::new(SAVE_FAILED, format!("the Save dialog failed: {e}")))?;
    let Some(chosen) = chosen else {
        return Ok(Saved { saved: false });
    };
    let path = chosen.into_path().map_err(|_| {
        CommandError::new(
            SAVE_FAILED,
            "the chosen place is not a path on this machine",
        )
    })?;
    std::fs::write(&path, bytes).map_err(|e| {
        CommandError::new(SAVE_FAILED, format!("the file could not be written: {e}"))
    })?;
    Ok(Saved { saved: true })
}

fn check(name: &str) -> Result<(), CommandError> {
    if name.trim().is_empty()
        || name.chars().count() > NAME_MAX
        || name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
    {
        return Err(CommandError::new(
            SAVE_INVALID,
            format!(
                "a file's name is at most {NAME_MAX} characters, with no separator or control character"
            ),
        ));
    }
    Ok(())
}

fn bytes_of(body: &str) -> Result<Vec<u8>, CommandError> {
    // base64 takes four characters for three bytes: a longer text cannot hold a file the node keeps
    if body.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(CommandError::new(
            SAVE_INVALID,
            "the file is larger than 20 MB",
        ));
    }
    STANDARD
        .decode(body)
        .map_err(|_| CommandError::new(SAVE_INVALID, "the file's bytes are not base64"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_one_plain_file_name() {
        assert!(check("notes.txt").is_ok());
        assert!(check("отчёт 2026.pdf").is_ok());
        assert_eq!(check(" ").unwrap_err().code, SAVE_INVALID);
        assert_eq!(check("../x").unwrap_err().code, SAVE_INVALID);
        assert_eq!(check("a\\b").unwrap_err().code, SAVE_INVALID);
        assert_eq!(check("a\nb").unwrap_err().code, SAVE_INVALID);
        assert_eq!(
            check(&"x".repeat(NAME_MAX + 1)).unwrap_err().code,
            SAVE_INVALID
        );
    }

    #[test]
    fn the_bytes_are_base64_and_no_larger_than_a_kept_file() {
        assert_eq!(bytes_of("aGk=").unwrap(), b"hi");
        assert_eq!(bytes_of("not base64!").unwrap_err().code, SAVE_INVALID);
        let too_large = "A".repeat(MAX_BYTES.div_ceil(3) * 4 + 4);
        assert_eq!(bytes_of(&too_large).unwrap_err().code, SAVE_INVALID);
    }
}
