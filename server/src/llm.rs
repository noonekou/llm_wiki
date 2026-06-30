use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::{
    config::{HostedLlmApiMode, HostedLlmConfig},
    error::ApiError,
};

const JSON_CONTENT_TYPE: &str = "application/json";

#[derive(Debug, Clone)]
pub struct HostedLlmMessage {
    pub role: String,
    pub content: String,
}

pub async fn complete_text(
    config: &HostedLlmConfig,
    system_prompt: &str,
    messages: &[HostedLlmMessage],
) -> Result<String, ApiError> {
    #[cfg(test)]
    if let Some(text) = config.base_url.strip_prefix("mock://") {
        return Ok(text.to_string());
    }
    #[cfg(test)]
    if let Some(text) = config.base_url.strip_prefix("mock-error://") {
        return Err(ApiError::Internal(text.to_string()));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|err| ApiError::Internal(format!("failed to build LLM client: {err}")))?;
    let url = endpoint_url(config);
    let response = client
        .post(&url)
        .headers(headers(config)?)
        .json(&request_body(config, system_prompt, messages))
        .send()
        .await
        .map_err(|err| ApiError::Internal(format!("hosted LLM request failed: {err}")))?;

    let status = response.status();
    let body: Value = response
        .json()
        .await
        .map_err(|err| ApiError::Internal(format!("failed to parse hosted LLM response: {err}")))?;

    if !status.is_success() {
        return Err(ApiError::Internal(format!(
            "hosted LLM returned HTTP {}: {}",
            status.as_u16(),
            summarized_json(&body)
        )));
    }

    extract_text(config.api_mode, &body).ok_or_else(|| {
        ApiError::Internal(format!(
            "hosted LLM response did not contain assistant text: {}",
            summarized_json(&body)
        ))
    })
}

fn endpoint_url(config: &HostedLlmConfig) -> String {
    match config.api_mode {
        HostedLlmApiMode::ChatCompletions => {
            let base = config.base_url.trim_end_matches('/');
            if base.ends_with("/chat/completions") {
                base.to_string()
            } else {
                format!("{base}/chat/completions")
            }
        }
        HostedLlmApiMode::Responses => {
            let base = config.base_url.trim_end_matches('/');
            if base.ends_with("/responses") {
                base.to_string()
            } else {
                format!("{base}/responses")
            }
        }
        HostedLlmApiMode::AnthropicMessages => build_anthropic_url(&config.base_url),
    }
}

fn build_anthropic_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/messages") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") || trimmed.ends_with("/v1beta") {
        format!("{trimmed}/messages")
    } else {
        format!("{trimmed}/v1/messages")
    }
}

fn headers(config: &HostedLlmConfig) -> Result<HeaderMap, ApiError> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(JSON_CONTENT_TYPE));

    match config.api_mode {
        HostedLlmApiMode::AnthropicMessages => {
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
            if !config.api_key.is_empty() {
                if is_official_anthropic_url(&config.base_url) {
                    headers.insert("x-api-key", header_value(&config.api_key)?);
                } else {
                    headers.insert("x-api-key", header_value(&config.api_key)?);
                    headers.insert(
                        AUTHORIZATION,
                        header_value(&format!("Bearer {}", config.api_key))?,
                    );
                }
            }
        }
        HostedLlmApiMode::ChatCompletions | HostedLlmApiMode::Responses => {
            if !config.api_key.is_empty() {
                headers.insert(
                    AUTHORIZATION,
                    header_value(&format!("Bearer {}", config.api_key))?,
                );
            }
        }
    }

    Ok(headers)
}

fn header_value(value: &str) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(value)
        .map_err(|err| ApiError::Internal(format!("invalid hosted LLM header value: {err}")))
}

fn is_official_anthropic_url(url: &str) -> bool {
    url.to_lowercase().contains("api.anthropic.com")
}

fn request_body(
    config: &HostedLlmConfig,
    system_prompt: &str,
    messages: &[HostedLlmMessage],
) -> Value {
    match config.api_mode {
        HostedLlmApiMode::ChatCompletions => {
            let mut wire_messages =
                Vec::with_capacity(messages.len() + usize::from(!system_prompt.is_empty()));
            if !system_prompt.trim().is_empty() {
                wire_messages.push(json!({
                    "role": "system",
                    "content": system_prompt,
                }));
            }
            wire_messages.extend(messages.iter().map(|message| {
                json!({
                    "role": message.role,
                    "content": message.content,
                })
            }));

            let mut body = json!({
                "model": config.model,
                "messages": wire_messages,
                "stream": false,
            });
            if let Some(max_tokens) = config.max_tokens {
                body["max_tokens"] = json!(max_tokens);
            }
            if let Some(temperature) = config.temperature {
                body["temperature"] = json!(temperature);
            }
            body
        }
        HostedLlmApiMode::Responses => {
            let mut body = json!({
                "model": config.model,
                "input": messages.iter().map(|message| {
                    json!({
                        "role": message.role,
                        "content": [{
                            "type": "input_text",
                            "text": message.content,
                        }],
                    })
                }).collect::<Vec<_>>(),
                "stream": false,
            });
            if !system_prompt.trim().is_empty() {
                body["instructions"] = json!(system_prompt);
            }
            if let Some(max_tokens) = config.max_tokens {
                body["max_output_tokens"] = json!(max_tokens);
            }
            if let Some(temperature) = config.temperature {
                body["temperature"] = json!(temperature);
            }
            body
        }
        HostedLlmApiMode::AnthropicMessages => {
            let mut body = json!({
                "model": config.model,
                "messages": messages.iter().map(|message| {
                    json!({
                        "role": message.role,
                        "content": message.content,
                    })
                }).collect::<Vec<_>>(),
                "stream": false,
                "max_tokens": config.max_tokens.unwrap_or(4096),
            });
            if !system_prompt.trim().is_empty() {
                body["system"] = json!(system_prompt);
            }
            if let Some(temperature) = config.temperature {
                body["temperature"] = json!(temperature);
            }
            body
        }
    }
}

fn extract_text(api_mode: HostedLlmApiMode, body: &Value) -> Option<String> {
    match api_mode {
        HostedLlmApiMode::ChatCompletions => extract_openai_text(body),
        HostedLlmApiMode::Responses => extract_responses_text(body),
        HostedLlmApiMode::AnthropicMessages => extract_anthropic_text(body),
    }
}

fn extract_openai_text(body: &Value) -> Option<String> {
    let content = body
        .get("choices")?
        .as_array()?
        .first()?
        .get("message")?
        .get("content")?;
    match content {
        Value::String(text) => Some(text.trim().to_string()).filter(|text| !text.is_empty()),
        Value::Array(parts) => {
            let text = parts
                .iter()
                .filter_map(|part| {
                    part.get("text")
                        .and_then(Value::as_str)
                        .or_else(|| part.get("content").and_then(Value::as_str))
                })
                .collect::<Vec<_>>()
                .join("");
            Some(text.trim().to_string()).filter(|text| !text.is_empty())
        }
        _ => None,
    }
}

fn extract_responses_text(body: &Value) -> Option<String> {
    if let Some(text) = body.get("output_text").and_then(Value::as_str) {
        let text = text.trim().to_string();
        if !text.is_empty() {
            return Some(text);
        }
    }

    let mut parts = Vec::new();
    for output in body.get("output")?.as_array()? {
        let Some(content) = output.get("content").and_then(Value::as_array) else {
            continue;
        };
        for part in content {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    parts.push(text.trim().to_string());
                }
            }
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

fn extract_anthropic_text(body: &Value) -> Option<String> {
    let content = body.get("content")?.as_array()?;
    let text = content
        .iter()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Some(text).filter(|text| !text.is_empty())
}

fn summarized_json(body: &Value) -> String {
    let raw = body.to_string();
    const MAX_LEN: usize = 400;
    if raw.chars().count() <= MAX_LEN {
        raw
    } else {
        let mut out = raw.chars().take(MAX_LEN).collect::<String>();
        out.push_str("...");
        out
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        build_anthropic_url, endpoint_url, extract_anthropic_text, extract_openai_text,
        extract_responses_text, HostedLlmMessage,
    };
    use crate::config::{HostedLlmApiMode, HostedLlmConfig, HostedLlmProvider};

    fn config(api_mode: HostedLlmApiMode, base_url: &str) -> HostedLlmConfig {
        HostedLlmConfig {
            provider: HostedLlmProvider::Custom,
            api_key: "token".to_string(),
            model: "demo-model".to_string(),
            base_url: base_url.to_string(),
            api_mode,
            max_tokens: Some(512),
            temperature: Some(0.1),
        }
    }

    #[test]
    fn builds_expected_endpoints() {
        assert_eq!(
            endpoint_url(&config(
                HostedLlmApiMode::ChatCompletions,
                "http://127.0.0.1:9999/v1"
            )),
            "http://127.0.0.1:9999/v1/chat/completions"
        );
        assert_eq!(
            endpoint_url(&config(
                HostedLlmApiMode::Responses,
                "http://127.0.0.1:9999/v1"
            )),
            "http://127.0.0.1:9999/v1/responses"
        );
        assert_eq!(
            build_anthropic_url("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_anthropic_url("https://proxy.example.com/v1"),
            "https://proxy.example.com/v1/messages"
        );
    }

    #[test]
    fn extracts_text_from_provider_responses() {
        assert_eq!(
            extract_openai_text(&json!({
                "choices": [{
                    "message": {
                        "content": "hello"
                    }
                }]
            })),
            Some("hello".to_string())
        );
        assert_eq!(
            extract_responses_text(&json!({
                "output": [{
                    "content": [
                        { "type": "output_text", "text": "alpha" },
                        { "type": "output_text", "text": "beta" }
                    ]
                }]
            })),
            Some("alpha\nbeta".to_string())
        );
        assert_eq!(
            extract_anthropic_text(&json!({
                "content": [
                    { "type": "text", "text": "reply" }
                ]
            })),
            Some("reply".to_string())
        );
    }

    #[test]
    fn hosted_llm_message_is_plain_text() {
        let message = HostedLlmMessage {
            role: "user".to_string(),
            content: "hello".to_string(),
        };
        assert_eq!(message.role, "user");
        assert_eq!(message.content, "hello");
    }
}
