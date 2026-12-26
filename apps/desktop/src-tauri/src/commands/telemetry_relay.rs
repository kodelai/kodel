//! `telemetry_relay`: one request to the usage data of this computer (`docs/telemetry.md`), handed to the bundled
//! `kodel telemetry relay` on its standard input. The person's answer, the random id and the sending are all `kodel`'s:
//! the shell only carries the request and the one line it answers.

use serde_json::Value;
use tauri::State;

use crate::error::{CommandError, KODEL_BAD_OUTPUT, TELEMETRY_REQUEST_INVALID};
use crate::kodel::Kodel;

/// More than a full batch of events; anything larger is no request of the window's.
const MAX_REQUEST: usize = 256 * 1024;

#[tauri::command]
pub async fn telemetry_relay(
    request: Value,
    kodel: State<'_, Kodel>,
) -> Result<Value, CommandError> {
    let input = request.to_string();
    if !request.is_object() || input.len() > MAX_REQUEST {
        return Err(CommandError::new(
            TELEMETRY_REQUEST_INVALID,
            "the request is not one the usage data takes",
        ));
    }
    let output = kodel
        .run_with_input(&["telemetry", "relay"], Some(input))
        .await?;
    match serde_json::from_str::<Value>(output.stdout.trim()) {
        Ok(answer) if answer.is_object() => Ok(answer),
        _ => Err(CommandError::new(
            KODEL_BAD_OUTPUT,
            "kodel telemetry relay did not answer with JSON",
        )),
    }
}
