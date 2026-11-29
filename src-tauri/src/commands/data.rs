use std::sync::Arc;

use tauri::State;

use crate::error::HbtError;
use crate::model::CapabilityStatus;
use crate::request::{DataRequest, DataResponse};
use crate::service::DataService;

/// Rejects with the serialized `HbtError` (`{ kind, message, retryable }`); Tauri accepts any
/// `Serialize` error type for commands.
#[tauri::command]
pub async fn query(
    state: State<'_, Arc<DataService>>,
    req: DataRequest,
) -> Result<DataResponse, HbtError> {
    state.query(req).await
}

#[tauri::command]
pub fn list_capabilities(state: State<'_, Arc<DataService>>) -> Vec<CapabilityStatus> {
    state.capabilities()
}
