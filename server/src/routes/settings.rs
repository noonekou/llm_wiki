use std::sync::Arc;
use std::time::Instant;

use axum::{extract::State, Json};

use crate::{
    app_state::AppState,
    config::{HostedLlmApiMode, HostedLlmConfig, HostedLlmProvider},
    error::ApiError,
    llm::{complete_text, HostedLlmMessage},
    models::{LlmSettingsResponse, TestLlmResponse, UpdateLlmSettingsRequest},
};

pub async fn get_llm(State(state): State<Arc<AppState>>) -> Result<Json<LlmSettingsResponse>, ApiError> {
    let readonly = state.config.llm_from_env;

    // Determine source and effective config
    let (source, effective) = if state.config.llm_from_env {
        ("env", state.config.hosted_llm.clone())
    } else {
        let saved = state.settings_llm.read().await.clone();
        if saved.is_some() {
            ("saved", saved)
        } else if state.config.hosted_llm.is_some() {
            ("desktop", state.config.hosted_llm.clone())
        } else {
            ("none", None)
        }
    };

    let resp = match effective {
        Some(cfg) => LlmSettingsResponse {
            configured: true,
            readonly,
            source: source.to_string(),
            provider: Some(cfg.provider.as_str().to_string()),
            model: Some(cfg.model.clone()),
            api_key_set: !cfg.api_key.is_empty(),
            base_url: Some(cfg.base_url.clone()),
            api_mode: Some(cfg.api_mode.as_str().to_string()),
        },
        None => LlmSettingsResponse {
            configured: false,
            readonly,
            source: "none".to_string(),
            provider: None,
            model: None,
            api_key_set: false,
            base_url: None,
            api_mode: None,
        },
    };

    Ok(Json(resp))
}

pub async fn put_llm(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateLlmSettingsRequest>,
) -> Result<Json<LlmSettingsResponse>, ApiError> {
    if state.config.llm_from_env {
        return Err(ApiError::forbidden(
            "LLM config is set via environment variables and cannot be changed through the web UI",
        ));
    }

    let provider = HostedLlmProvider::parse_pub(&req.provider).ok_or_else(|| {
        ApiError::bad_request(format!("unsupported provider: {}", req.provider))
    })?;

    let api_mode = HostedLlmApiMode::parse_pub(&req.api_mode).ok_or_else(|| {
        ApiError::bad_request(format!("unsupported api_mode: {}", req.api_mode))
    })?;

    if req.model.trim().is_empty() {
        return Err(ApiError::bad_request("model must not be empty"));
    }

    // If api_key is the sentinel "********", keep the current key
    let api_key = if req.api_key == "********" {
        state
            .settings_llm
            .read()
            .await
            .as_ref()
            .map(|c| c.api_key.clone())
            .unwrap_or_else(|| {
                state
                    .config
                    .hosted_llm
                    .as_ref()
                    .map(|c| c.api_key.clone())
                    .unwrap_or_default()
            })
    } else {
        req.api_key.clone()
    };

    let base_url = match provider {
        HostedLlmProvider::OpenAi => req
            .base_url
            .clone()
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| "https://api.openai.com/v1".to_string()),
        HostedLlmProvider::Anthropic => req
            .base_url
            .clone()
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| "https://api.anthropic.com".to_string()),
        HostedLlmProvider::Custom => req
            .base_url
            .clone()
            .filter(|u| !u.trim().is_empty())
            .ok_or_else(|| ApiError::bad_request("base_url is required for custom provider"))?,
    };

    let new_cfg = HostedLlmConfig {
        provider,
        api_key,
        model: req.model.trim().to_string(),
        base_url,
        api_mode,
        max_tokens: None,
        temperature: None,
    };

    state.save_settings_llm(Some(new_cfg.clone())).await?;

    Ok(Json(LlmSettingsResponse {
        configured: true,
        readonly: false,
        source: "saved".to_string(),
        provider: Some(new_cfg.provider.as_str().to_string()),
        model: Some(new_cfg.model.clone()),
        api_key_set: !new_cfg.api_key.is_empty(),
        base_url: Some(new_cfg.base_url.clone()),
        api_mode: Some(new_cfg.api_mode.as_str().to_string()),
    }))
}

pub async fn delete_llm(State(state): State<Arc<AppState>>) -> Result<Json<LlmSettingsResponse>, ApiError> {
    if state.config.llm_from_env {
        return Err(ApiError::forbidden(
            "LLM config is set via environment variables and cannot be changed through the web UI",
        ));
    }

    state.save_settings_llm(None).await?;

    Ok(Json(LlmSettingsResponse {
        configured: state.config.hosted_llm.is_some(),
        readonly: false,
        source: if state.config.hosted_llm.is_some() { "desktop".to_string() } else { "none".to_string() },
        provider: state.config.hosted_llm.as_ref().map(|c| c.provider.as_str().to_string()),
        model: state.config.hosted_llm.as_ref().map(|c| c.model.clone()),
        api_key_set: state.config.hosted_llm.as_ref().map(|c| !c.api_key.is_empty()).unwrap_or(false),
        base_url: state.config.hosted_llm.as_ref().map(|c| c.base_url.clone()),
        api_mode: state.config.hosted_llm.as_ref().map(|c| c.api_mode.as_str().to_string()),
    }))
}

/// Test the given LLM config (or the current effective config) with a minimal call.
/// Accepts the same body as PUT — use this to test before saving.
pub async fn test_llm(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateLlmSettingsRequest>,
) -> Result<Json<TestLlmResponse>, ApiError> {
    let provider = HostedLlmProvider::parse_pub(&req.provider).ok_or_else(|| {
        ApiError::bad_request(format!("unsupported provider: {}", req.provider))
    })?;

    let api_mode = HostedLlmApiMode::parse_pub(&req.api_mode).ok_or_else(|| {
        ApiError::bad_request(format!("unsupported api_mode: {}", req.api_mode))
    })?;

    if req.model.trim().is_empty() {
        return Err(ApiError::bad_request("model must not be empty"));
    }

    // Resolve api_key: sentinel "********" → use currently saved/effective key
    let api_key = if req.api_key == "********" {
        state.effective_llm().await.map(|c| c.api_key).unwrap_or_default()
    } else {
        req.api_key.clone()
    };

    let base_url = match provider {
        HostedLlmProvider::OpenAi => req
            .base_url.clone().filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| "https://api.openai.com/v1".to_string()),
        HostedLlmProvider::Anthropic => req
            .base_url.clone().filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| "https://api.anthropic.com".to_string()),
        HostedLlmProvider::Custom => req
            .base_url.clone().filter(|u| !u.trim().is_empty())
            .ok_or_else(|| ApiError::bad_request("base_url is required for custom provider"))?,
    };

    let test_cfg = HostedLlmConfig {
        provider,
        api_key,
        model: req.model.trim().to_string(),
        base_url,
        api_mode,
        max_tokens: Some(8),
        temperature: Some(0.0),
    };

    let start = Instant::now();
    match complete_text(
        &test_cfg,
        "You are a test assistant.",
        &[HostedLlmMessage { role: "user".to_string(), content: "Reply with the single word OK.".to_string() }],
    )
    .await
    {
        Ok(_) => Ok(Json(TestLlmResponse {
            ok: true,
            latency_ms: start.elapsed().as_millis() as u64,
            error: None,
        })),
        Err(err) => Ok(Json(TestLlmResponse {
            ok: false,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some(err.to_string()),
        })),
    }
}
