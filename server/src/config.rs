use std::env;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

const DEFAULT_DEMO_USER_ID: &str = "11111111-1111-4111-8111-111111111111";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostedLlmProvider {
    OpenAi,
    Anthropic,
    Custom,
}

impl HostedLlmProvider {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "openai" => Some(Self::OpenAi),
            "anthropic" => Some(Self::Anthropic),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }

    pub fn parse_pub(raw: &str) -> Option<Self> {
        Self::parse(raw)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
            Self::Custom => "custom",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostedLlmApiMode {
    ChatCompletions,
    Responses,
    AnthropicMessages,
}

impl HostedLlmApiMode {
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_lowercase().as_str() {
            "chat_completions" | "chat-completions" | "chatcompletions" => {
                Some(Self::ChatCompletions)
            }
            "responses" => Some(Self::Responses),
            "anthropic_messages" | "anthropic-messages" | "anthropicmessages" => {
                Some(Self::AnthropicMessages)
            }
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat_completions",
            Self::Responses => "responses",
            Self::AnthropicMessages => "anthropic_messages",
        }
    }

    pub fn parse_pub(raw: &str) -> Option<Self> {
        Self::parse(raw)
    }
}

#[derive(Debug, Clone)]
pub struct HostedLlmConfig {
    pub provider: HostedLlmProvider,
    pub api_key: String,
    pub model: String,
    pub base_url: String,
    pub api_mode: HostedLlmApiMode,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f32>,
}

/// Serializable version of HostedLlmConfig for persistence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedLlmConfigFile {
    pub provider: String,
    pub api_key: String,
    pub model: String,
    pub base_url: String,
    pub api_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
}

impl From<&HostedLlmConfig> for HostedLlmConfigFile {
    fn from(c: &HostedLlmConfig) -> Self {
        Self {
            provider: c.provider.as_str().to_string(),
            api_key: c.api_key.clone(),
            model: c.model.clone(),
            base_url: c.base_url.clone(),
            api_mode: c.api_mode.as_str().to_string(),
            max_tokens: c.max_tokens,
            temperature: c.temperature,
        }
    }
}

impl TryFrom<HostedLlmConfigFile> for HostedLlmConfig {
    type Error = String;
    fn try_from(f: HostedLlmConfigFile) -> Result<Self, Self::Error> {
        let provider = HostedLlmProvider::parse(&f.provider)
            .ok_or_else(|| format!("unknown provider: {}", f.provider))?;
        let api_mode = HostedLlmApiMode::parse_pub(&f.api_mode)
            .ok_or_else(|| format!("unknown api_mode: {}", f.api_mode))?;
        Ok(Self {
            provider,
            api_key: f.api_key,
            model: f.model,
            base_url: f.base_url,
            api_mode,
            max_tokens: f.max_tokens,
            temperature: f.temperature,
        })
    }
}

#[derive(Debug, Clone)]
pub enum WebSearchConfig {
    Tavily { api_key: String },
    SearXng { instance_url: String },
}

#[derive(Debug, Clone)]
pub struct Config {
    pub host: IpAddr,
    pub port: u16,
    pub workspace_root: PathBuf,
    pub database_url: Option<String>,
    pub metadata_path: PathBuf,
    pub desktop_app_state_path: Option<PathBuf>,
    pub hosted_llm: Option<HostedLlmConfig>,
    /// true when hosted_llm was loaded from env vars (immutable — web UI cannot override)
    pub llm_from_env: bool,
    pub web_search: Option<WebSearchConfig>,
    pub demo_user_id: Uuid,
    pub demo_user_email: String,
    pub demo_user_name: String,
}

impl Config {
    pub fn from_env() -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let host = env::var("LLM_WIKI_SERVER_HOST")
            .ok()
            .map(|raw| raw.parse())
            .transpose()?
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let port = env::var("LLM_WIKI_SERVER_PORT")
            .ok()
            .map(|raw| raw.parse())
            .transpose()?
            .unwrap_or(8787);
        let workspace_root = match env::var("LLM_WIKI_SERVER_WORKSPACE_ROOT") {
            Ok(value) => PathBuf::from(value),
            Err(_) => env::current_dir()?.join("server-data").join("workspaces"),
        };
        let database_url = env::var("LLM_WIKI_SERVER_DATABASE_URL")
            .ok()
            .filter(|value| !value.trim().is_empty());
        let metadata_path = env::var("LLM_WIKI_SERVER_METADATA_PATH")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| default_metadata_path(&workspace_root));
        let desktop_app_state_path = desktop_app_state_path_from_env();
        let llm_from_env = hosted_llm_from_env().is_some();
        let hosted_llm = match hosted_llm_from_env() {
            Some(config) => Some(config?),
            None => hosted_llm_from_desktop_store(desktop_app_state_path.as_deref()).transpose()?,
        };
        let web_search = web_search_from_env();
        let demo_user_id = env::var("LLM_WIKI_SERVER_DEMO_USER_ID")
            .ok()
            .as_deref()
            .map(Uuid::parse_str)
            .transpose()?
            .unwrap_or(Uuid::parse_str(DEFAULT_DEMO_USER_ID)?);
        let demo_user_email = env::var("LLM_WIKI_SERVER_DEMO_USER_EMAIL")
            .unwrap_or_else(|_| "demo@llm-wiki.local".to_string());
        let demo_user_name =
            env::var("LLM_WIKI_SERVER_DEMO_USER_NAME").unwrap_or_else(|_| "Demo User".to_string());

        Ok(Self {
            host,
            port,
            workspace_root,
            database_url,
            metadata_path,
            desktop_app_state_path,
            hosted_llm,
            llm_from_env,
            web_search,
            demo_user_id,
            demo_user_email,
            demo_user_name,
        })
    }
}

fn web_search_from_env() -> Option<WebSearchConfig> {
    let provider = env::var("LLM_WIKI_SERVER_WEB_SEARCH_PROVIDER")
        .ok()
        .map(|v| v.trim().to_lowercase())
        .filter(|v| !v.is_empty())?;
    match provider.as_str() {
        "tavily" => {
            let api_key = env::var("LLM_WIKI_SERVER_WEB_SEARCH_API_KEY")
                .unwrap_or_default()
                .trim()
                .to_string();
            if api_key.is_empty() {
                tracing::warn!("LLM_WIKI_SERVER_WEB_SEARCH_API_KEY is required for Tavily");
                return None;
            }
            Some(WebSearchConfig::Tavily { api_key })
        }
        "searxng" => {
            let instance_url = env::var("LLM_WIKI_SERVER_WEB_SEARCH_URL")
                .unwrap_or_default()
                .trim()
                .to_string();
            if instance_url.is_empty() {
                tracing::warn!("LLM_WIKI_SERVER_WEB_SEARCH_URL is required for SearXNG");
                return None;
            }
            Some(WebSearchConfig::SearXng { instance_url })
        }
        other => {
            tracing::warn!("Unknown LLM_WIKI_SERVER_WEB_SEARCH_PROVIDER: {other}");
            None
        }
    }
}

fn hosted_llm_from_env() -> Option<Result<HostedLlmConfig, Box<dyn std::error::Error + Send + Sync>>>
{
    let model = env::var("LLM_WIKI_SERVER_LLM_MODEL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let provider_raw = env::var("LLM_WIKI_SERVER_LLM_PROVIDER")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let base_url = env::var("LLM_WIKI_SERVER_LLM_BASE_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let api_key = env::var("LLM_WIKI_SERVER_LLM_API_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();

    if model.is_none() && provider_raw.is_none() && base_url.is_none() && api_key.is_empty() {
        return None;
    }

    Some((|| {
        let model = model.ok_or_else(|| {
            "LLM_WIKI_SERVER_LLM_MODEL is required when hosted LLM config is enabled".to_string()
        })?;

        let provider = match provider_raw.as_deref() {
            Some(raw) => HostedLlmProvider::parse(raw)
                .ok_or_else(|| format!("unsupported LLM_WIKI_SERVER_LLM_PROVIDER: {raw}"))?,
            None if base_url.is_some() => HostedLlmProvider::Custom,
            None => HostedLlmProvider::OpenAi,
        };

        let api_mode = match env::var("LLM_WIKI_SERVER_LLM_API_MODE").ok() {
            Some(raw) => HostedLlmApiMode::parse(&raw)
                .ok_or_else(|| format!("unsupported LLM_WIKI_SERVER_LLM_API_MODE: {raw}"))?,
            None => match provider {
                HostedLlmProvider::Anthropic => HostedLlmApiMode::AnthropicMessages,
                _ => HostedLlmApiMode::ChatCompletions,
            },
        };

        let base_url = match provider {
            HostedLlmProvider::OpenAi => {
                base_url.unwrap_or_else(|| "https://api.openai.com/v1".to_string())
            }
            HostedLlmProvider::Anthropic => {
                base_url.unwrap_or_else(|| "https://api.anthropic.com".to_string())
            }
            HostedLlmProvider::Custom => base_url.ok_or_else(|| {
                "LLM_WIKI_SERVER_LLM_BASE_URL is required for custom hosted LLM provider"
                    .to_string()
            })?,
        };

        if matches!(
            provider,
            HostedLlmProvider::OpenAi | HostedLlmProvider::Anthropic
        ) && api_key.is_empty()
        {
            return Err(format!(
                "LLM_WIKI_SERVER_LLM_API_KEY is required for {:?} hosted LLM provider",
                provider
            )
            .into());
        }

        let max_tokens = env::var("LLM_WIKI_SERVER_LLM_MAX_TOKENS")
            .ok()
            .map(|raw| raw.parse::<u32>())
            .transpose()?;
        let temperature = env::var("LLM_WIKI_SERVER_LLM_TEMPERATURE")
            .ok()
            .map(|raw| raw.parse::<f32>())
            .transpose()?;

        Ok(HostedLlmConfig {
            provider,
            api_key,
            model,
            base_url,
            api_mode,
            max_tokens,
            temperature,
        })
    })())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopAppState {
    llm_config: Option<DesktopLlmConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopLlmConfig {
    provider: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    ollama_url: String,
    #[serde(default)]
    custom_endpoint: String,
    api_mode: Option<String>,
}

fn hosted_llm_from_desktop_store(
    path: Option<&Path>,
) -> Option<Result<HostedLlmConfig, Box<dyn std::error::Error + Send + Sync>>> {
    let path = path?;
    if !path.is_file() {
        return None;
    }

    Some((|| {
        let raw = std::fs::read_to_string(path)?;
        let state: DesktopAppState = serde_json::from_str(&raw)?;
        let llm = state
            .llm_config
            .ok_or_else(|| format!("desktop app state at {} has no llmConfig", path.display()))?;
        desktop_llm_to_hosted(llm)
    })())
}

fn desktop_llm_to_hosted(
    llm: DesktopLlmConfig,
) -> Result<HostedLlmConfig, Box<dyn std::error::Error + Send + Sync>> {
    let provider = llm.provider.trim().to_lowercase();
    let model = llm.model.trim().to_string();
    if model.is_empty() {
        return Err("desktop llmConfig.model is empty".into());
    }

    let api_mode = match llm.api_mode.as_deref() {
        Some(raw) => HostedLlmApiMode::parse(raw)
            .ok_or_else(|| format!("unsupported desktop llmConfig.apiMode: {raw}"))?,
        None => HostedLlmApiMode::ChatCompletions,
    };

    match provider.as_str() {
        "custom" => {
            let base_url = llm.custom_endpoint.trim().to_string();
            if base_url.is_empty() {
                return Err("desktop llmConfig.customEndpoint is empty".into());
            }
            Ok(HostedLlmConfig {
                provider: HostedLlmProvider::Custom,
                api_key: llm.api_key.trim().to_string(),
                model,
                base_url,
                api_mode,
                max_tokens: None,
                temperature: None,
            })
        }
        "openai" => Ok(HostedLlmConfig {
            provider: HostedLlmProvider::OpenAi,
            api_key: llm.api_key.trim().to_string(),
            model,
            base_url: "https://api.openai.com/v1".to_string(),
            api_mode: HostedLlmApiMode::ChatCompletions,
            max_tokens: None,
            temperature: None,
        }),
        "anthropic" => Ok(HostedLlmConfig {
            provider: HostedLlmProvider::Anthropic,
            api_key: llm.api_key.trim().to_string(),
            model,
            base_url: "https://api.anthropic.com".to_string(),
            api_mode: HostedLlmApiMode::AnthropicMessages,
            max_tokens: None,
            temperature: None,
        }),
        "ollama" => {
            let base_url = llm.ollama_url.trim().to_string();
            if base_url.is_empty() {
                return Err("desktop llmConfig.ollamaUrl is empty".into());
            }
            Ok(HostedLlmConfig {
                provider: HostedLlmProvider::Custom,
                api_key: String::new(),
                model,
                base_url,
                api_mode: HostedLlmApiMode::ChatCompletions,
                max_tokens: None,
                temperature: None,
            })
        }
        other => Err(format!(
            "desktop llmConfig provider {other} is not supported by hosted server"
        )
        .into()),
    }
}

fn desktop_app_state_path_from_env() -> Option<PathBuf> {
    if let Some(explicit) = env::var("LLM_WIKI_DESKTOP_APP_STATE_PATH")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return Some(PathBuf::from(explicit));
    }

    let home_dir = home::home_dir()?;
    #[cfg(target_os = "macos")]
    {
        return Some(
            home_dir
                .join("Library")
                .join("Application Support")
                .join("com.llmwiki.app")
                .join("app-state.json"),
        );
    }
    #[cfg(target_os = "windows")]
    {
        return env::var_os("APPDATA")
            .map(PathBuf::from)
            .map(|dir| dir.join("com.llmwiki.app").join("app-state.json"));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Some(
            home_dir
                .join(".local")
                .join("share")
                .join("com.llmwiki.app")
                .join("app-state.json"),
        )
    }
}

fn default_metadata_path(workspace_root: &Path) -> PathBuf {
    workspace_root
        .parent()
        .unwrap_or(workspace_root)
        .join("hosted-metadata.json")
}
