use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::json;
use uuid::Uuid;

use crate::{
    app_state::SharedState,
    error::ApiError,
    llm::{complete_text, HostedLlmMessage},
    models::JobType,
    models::{
        ChatReference, ChatRequest, ChatResponse, ConversationsResponse, CreateConversationRequest,
        CreateMessageRequest, MessageResponse, MessagesResponse,
    },
    routes::search::search_workspace,
    web_search,
};

const MAX_CHAT_REFERENCES: usize = 3;
const MAX_SNIPPET_CHARS: usize = 180;
const MAX_CONTEXT_CHARS_PER_REF: usize = 3_000;
const MAX_HISTORY_MESSAGES: usize = 8;

pub async fn list_conversations(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<ConversationsResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(ConversationsResponse {
        ok: true,
        conversations: state.list_conversations(project_id).await?,
    }))
}

pub async fn create_conversation(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
    Json(payload): Json<CreateConversationRequest>,
) -> Result<Json<ConversationsResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    let title = payload
        .title
        .unwrap_or_else(|| "New Conversation".to_string());
    let _ = state.create_conversation(project_id, title).await?;
    Ok(Json(ConversationsResponse {
        ok: true,
        conversations: state.list_conversations(project_id).await?,
    }))
}

pub async fn list_messages(
    State(state): State<SharedState>,
    Path((project_id, conversation_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<MessagesResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    let _ = state.conversation(project_id, conversation_id).await?;
    Ok(Json(MessagesResponse {
        ok: true,
        messages: state.list_messages(conversation_id).await?,
    }))
}

pub async fn create_message(
    State(state): State<SharedState>,
    Path((project_id, conversation_id)): Path<(Uuid, Uuid)>,
    Json(payload): Json<CreateMessageRequest>,
) -> Result<Json<MessageResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    let _ = state.conversation(project_id, conversation_id).await?;
    let message = state
        .add_message(conversation_id, payload.role, payload.content_text)
        .await?;
    Ok(Json(MessageResponse { ok: true, message }))
}

pub async fn chat(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
    Json(payload): Json<ChatRequest>,
) -> Result<Json<ChatResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let prompt = payload.message.trim().to_string();
    if prompt.is_empty() {
        return Err(ApiError::BadRequest("message is required".to_string()));
    }

    let conversation = match payload.conversation_id {
        Some(conversation_id) => state.conversation(project_id, conversation_id).await?,
        None => {
            let title = payload
                .title
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| derive_conversation_title(&prompt));
            state.create_conversation(project_id, title).await?
        }
    };
    let user_message = state
        .add_message(conversation.id, "user".to_string(), prompt.clone())
        .await?;
    let job = state
        .create_job(
            project_id,
            JobType::Chat,
            json!({
                "conversationId": conversation.id,
                "message": prompt,
            }),
        )
        .await?;

    let outcome = async {
        let _ = state
            .mark_job_running(job.summary.id, "Searching project context")
            .await?;

        let (references, total_hits, search_results) = if is_greeting(&prompt) {
            (Vec::new(), 0, Vec::new())
        } else {
            let search = search_workspace(&project.workspace_dir, &prompt, Some(8), Some(true))?;
            let references = search
                .results
                .iter()
                .take(MAX_CHAT_REFERENCES)
                .map(|result| ChatReference {
                    title: result.title.clone(),
                    path: result.path.clone(),
                    snippet: normalize_snippet(&result.snippet),
                })
                .collect::<Vec<_>>();
            (references, search.token_hits, search.results)
        };

        // Web search (optional, only when requested and configured)
        let web_results = if payload.use_web_search.unwrap_or(false) {
            match &state.config.web_search {
                Some(ws_config) => {
                    let _ = state
                        .append_job_event(job.summary.id, "progress", "Running web search")
                        .await?;
                    match web_search::search(ws_config, &prompt, 5).await {
                        Ok(results) => results,
                        Err(err) => {
                            let _ = state
                                .append_job_event(
                                    job.summary.id,
                                    "warn",
                                    format!("Web search failed: {err}"),
                                )
                                .await?;
                            Vec::new()
                        }
                    }
                }
                None => {
                    let _ = state
                        .append_job_event(
                            job.summary.id,
                            "warn",
                            "Web search requested but not configured on server",
                        )
                        .await?;
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };

        if references.is_empty() && !is_greeting(&prompt) {
            let _ = state
                .append_job_event(
                    job.summary.id,
                    "warn",
                    "No matching project files were found for this query",
                )
                .await?;
        } else if !references.is_empty() {
            let _ = state
                .append_job_event(
                    job.summary.id,
                    "info",
                    format!("Grounded reply using {} references", references.len()),
                )
                .await?;
        }

        let assistant_text = if is_greeting(&prompt)
            || (references.is_empty() && web_results.is_empty())
            || state.config.hosted_llm.is_none()
        {
            if state.config.hosted_llm.is_none() && (!references.is_empty() || !web_results.is_empty()) && !is_greeting(&prompt)
            {
                let _ = state
                    .append_job_event(
                        job.summary.id,
                        "warn",
                        "Hosted LLM config is missing; returning retrieval summary fallback",
                    )
                    .await?;
            }
            build_assistant_reply(&project.summary.name, &prompt, &references, total_hits)
        } else {
            let llm_config = state
                .config
                .hosted_llm
                .as_ref()
                .ok_or_else(|| ApiError::Internal("hosted LLM config missing".to_string()))?;
            let history = state
                .list_messages(conversation.id)
                .await?
                .into_iter()
                .rev()
                .take(MAX_HISTORY_MESSAGES)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|message| HostedLlmMessage {
                    role: message.role,
                    content: message.content_text,
                })
                .collect::<Vec<_>>();
            let system_prompt = build_llm_system_prompt(
                &project.summary.name,
                &project.summary.slug,
                &prompt,
                &references,
                &search_results,
                &web_results,
            );
            let _ = state
                .append_job_event(job.summary.id, "progress", "Calling hosted LLM provider")
                .await?;
            match complete_text(llm_config, &system_prompt, &history).await {
                Ok(text) => text,
                Err(err) => {
                    let _ = state
                        .append_job_event(
                            job.summary.id,
                            "warn",
                            format!(
                                "Hosted LLM failed; returning retrieval summary fallback: {}",
                                err
                            ),
                        )
                        .await?;
                    build_assistant_reply(&project.summary.name, &prompt, &references, total_hits)
                }
            }
        };
        let assistant_message = state
            .add_message_with_source(
                conversation.id,
                "assistant".to_string(),
                assistant_text,
                Some(job.summary.id),
            )
            .await?;

        let job = state
            .mark_job_succeeded(
                job.summary.id,
                json!({
                    "conversationId": conversation.id,
                    "userMessageId": user_message.id,
                    "assistantMessageId": assistant_message.id,
                    "referenceCount": references.len(),
                    "totalHits": total_hits,
                }),
                "Chat reply generated",
            )
            .await?;
        let conversation = state.conversation(project_id, conversation.id).await?;

        Ok::<_, ApiError>((conversation, assistant_message, job, references))
    }
    .await;

    match outcome {
        Ok((conversation, assistant_message, job, references)) => Ok(Json(ChatResponse {
            ok: true,
            conversation,
            user_message,
            assistant_message,
            job,
            references,
        })),
        Err(err) => {
            let _ = state.mark_job_failed(job.summary.id, err.to_string()).await;
            Err(err)
        }
    }
}

fn derive_conversation_title(prompt: &str) -> String {
    let trimmed = prompt.trim();
    let title = if trimmed.chars().count() > 48 {
        let mut out = trimmed.chars().take(48).collect::<String>();
        out.push_str("...");
        out
    } else {
        trimmed.to_string()
    };
    if title.is_empty() {
        "New Conversation".to_string()
    } else {
        title
    }
}

fn is_greeting(prompt: &str) -> bool {
    let normalized = prompt.trim().to_lowercase();
    matches!(
        normalized.as_str(),
        "hi" | "hello" | "hey" | "yo" | "你好" | "您好" | "嗨" | "哈喽" | "在吗" | "在么"
    )
}

fn prefers_chinese(text: &str) -> bool {
    text.chars()
        .any(|ch| ('\u{3400}'..='\u{9fff}').contains(&ch))
}

fn normalize_snippet(snippet: &str) -> String {
    let compact = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut normalized = compact.trim().to_string();
    if normalized.chars().count() > MAX_SNIPPET_CHARS {
        normalized = normalized
            .chars()
            .take(MAX_SNIPPET_CHARS)
            .collect::<String>();
        normalized.push_str("...");
    }
    normalized
}

fn normalize_context(content: &str) -> String {
    let compact = content.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut normalized = compact.trim().to_string();
    if normalized.chars().count() > MAX_CONTEXT_CHARS_PER_REF {
        normalized = normalized
            .chars()
            .take(MAX_CONTEXT_CHARS_PER_REF)
            .collect::<String>();
        normalized.push_str("...");
    }
    normalized
}

fn build_llm_system_prompt(
    project_name: &str,
    project_slug: &str,
    prompt: &str,
    references: &[ChatReference],
    results: &[crate::models::SearchResult],
    web_results: &[web_search::WebSearchResult],
) -> String {
    let mut lines = vec![
        format!("You are the hosted LLM Wiki assistant for project \"{project_name}\" ({project_slug})."),
        "Answer using the provided project context and web search results when available.".to_string(),
        "If the context is insufficient, say so clearly instead of guessing.".to_string(),
        "Prefer the user's language when replying.".to_string(),
        "Cite supporting project file paths inline in parentheses, for example (wiki/transformer.md).".to_string(),
        "Cite web sources with their URL inline, for example (https://example.com).".to_string(),
        format!("Current user request: {prompt}"),
        String::new(),
        "Project context:".to_string(),
    ];

    for reference in references {
        let context = results
            .iter()
            .find(|result| result.path == reference.path)
            .and_then(|result| result.content.as_deref())
            .map(normalize_context)
            .unwrap_or_else(|| reference.snippet.clone());
        lines.push(format!("### {} ({})", reference.title, reference.path));
        lines.push(context);
        lines.push(String::new());
    }

    if !web_results.is_empty() {
        lines.push("Web search results:".to_string());
        for (i, result) in web_results.iter().enumerate() {
            lines.push(format!("### [W{}] {} ({})", i + 1, result.title, result.url));
            let snippet = if result.snippet.chars().count() > 500 {
                result.snippet.chars().take(500).collect::<String>() + "..."
            } else {
                result.snippet.clone()
            };
            lines.push(snippet);
            lines.push(String::new());
        }
    }

    lines.join("\n")
}

fn build_assistant_reply(
    project_name: &str,
    prompt: &str,
    references: &[ChatReference],
    total_hits: usize,
) -> String {
    if is_greeting(prompt) {
        if prefers_chinese(prompt) {
            return format!(
                "你好，我可以基于项目“{project_name}”里的 wiki 和原始资料协助你。直接问一个主题、页面或文件，我会按项目内容给你整理结果。"
            );
        }
        return format!(
            "Hi. I can answer against the files in project \"{project_name}\". Ask about a topic, page, or source file and I will ground the reply in project content."
        );
    }

    if references.is_empty() {
        if prefers_chinese(prompt) {
            return "我已检查这个项目的 `wiki/` 和 `raw/sources/`，但没有找到足够匹配的内容。可以换一个更具体的关键词，或者先上传资料并执行 ingest / reindex。".to_string();
        }
        return "I checked this project's `wiki/` and `raw/sources/`, but did not find enough matching content. Try a more specific query, or upload material and run ingest / reindex first.".to_string();
    }

    if prefers_chinese(prompt) {
        let mut lines = vec![
            format!("我在项目“{project_name}”里找到了与“{prompt}”最相关的内容。"),
            "当前最值得先看的文件：".to_string(),
        ];
        for (index, reference) in references.iter().enumerate() {
            lines.push(format!(
                "{}. {}（{}）: {}",
                index + 1,
                reference.title,
                reference.path,
                reference.snippet
            ));
        }
        if total_hits > references.len() {
            lines.push(format!(
                "另外还有 {} 个相关结果，可以继续展开。",
                total_hits - references.len()
            ));
        }
        lines.push(
            "这是基于项目文件的检索式摘要；如果你要，我可以继续围绕其中某个文件、页面或概念往下展开。"
                .to_string(),
        );
        return lines.join("\n");
    }

    let mut lines = vec![
        format!("I found the strongest project matches for \"{prompt}\" in \"{project_name}\"."),
        "Start with these files:".to_string(),
    ];
    for (index, reference) in references.iter().enumerate() {
        lines.push(format!(
            "{}. {} ({}) : {}",
            index + 1,
            reference.title,
            reference.path,
            reference.snippet
        ));
    }
    if total_hits > references.len() {
        lines.push(format!(
            "There are {} more related hits if you want to drill further.",
            total_hits - references.len()
        ));
    }
    lines.push(
        "This is a retrieval-grounded summary from project files; if you want, I can continue on one specific page, file, or concept."
            .to_string(),
    );
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr},
        path::PathBuf,
        sync::Arc,
    };

    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::{
        app_state::AppState,
        config::{Config, HostedLlmApiMode, HostedLlmConfig, HostedLlmProvider},
        models::JobStatus,
        routes::router,
    };

    fn test_config() -> Config {
        let workspace_root =
            PathBuf::from(format!("/tmp/llm-wiki-server-chat-test-{}", Uuid::new_v4()));
        Config {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            workspace_root: workspace_root.clone(),
            database_url: None,
            metadata_path: workspace_root.join("hosted-metadata.json"),
            desktop_app_state_path: None,
            hosted_llm: None,
            web_search: None,
            demo_user_id: Uuid::new_v4(),
            demo_user_email: "demo@llm-wiki.local".to_string(),
            demo_user_name: "Demo User".to_string(),
        }
    }

    #[tokio::test]
    async fn chat_endpoint_creates_grounded_reply_and_completed_job() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = Arc::new(AppState::new(config, None).await.expect("state"));
        let project = state
            .create_project("Hosted Chat".to_string())
            .await
            .expect("project");
        tokio::fs::write(
            PathBuf::from(&project.workspace_path).join("wiki").join("transformer.md"),
            "# Transformer\n\nTransformer is a sequence model architecture used for NLP and retrieval.\n",
        )
        .await
        .expect("wiki page");

        let app = router(state.clone());
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/v1/projects/{}/chat", project.id))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"message":"transformer"}"#))
            .expect("request");

        let response = app.oneshot(request).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");

        assert_eq!(body["ok"], true);
        assert_eq!(body["references"].as_array().map(|v| v.len()), Some(1));
        assert_eq!(body["job"]["status"], "succeeded");
        assert_eq!(body["userMessage"]["contentText"], "transformer");
        assert_eq!(body["assistantMessage"]["role"], "assistant");

        let conversation_id = Uuid::parse_str(
            body["conversation"]["id"]
                .as_str()
                .expect("conversation id"),
        )
        .expect("uuid");
        let messages = state
            .list_messages(conversation_id)
            .await
            .expect("messages");
        assert_eq!(messages.len(), 2);

        let jobs = state.list_jobs(project.id).await.expect("jobs");
        assert_eq!(jobs.len(), 1);
        assert!(matches!(jobs[0].status, JobStatus::Succeeded));

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn chat_endpoint_rejects_foreign_conversation_id() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = Arc::new(AppState::new(config, None).await.expect("state"));
        let project_a = state
            .create_project("Alpha".to_string())
            .await
            .expect("project a");
        let project_b = state
            .create_project("Beta".to_string())
            .await
            .expect("project b");
        let conversation = state
            .create_conversation(project_a.id, "Thread".to_string())
            .await
            .expect("conversation");

        let app = router(state);
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/v1/projects/{}/chat", project_b.id))
            .header("content-type", "application/json")
            .body(Body::from(format!(
                r#"{{"message":"hello","conversationId":"{}"}}"#,
                conversation.id
            )))
            .expect("request");

        let response = app.oneshot(request).await.expect("response");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn chat_endpoint_uses_hosted_llm_when_configured() {
        let mut config = test_config();
        config.hosted_llm = Some(HostedLlmConfig {
            provider: HostedLlmProvider::Custom,
            api_key: String::new(),
            model: "mock-model".to_string(),
            base_url: "mock://Hosted LLM answer from mock provider.".to_string(),
            api_mode: HostedLlmApiMode::ChatCompletions,
            max_tokens: Some(512),
            temperature: Some(0.1),
        });
        let workspace_root = config.workspace_root.clone();
        let state = Arc::new(AppState::new(config, None).await.expect("state"));
        let project = state
            .create_project("Hosted Chat".to_string())
            .await
            .expect("project");
        tokio::fs::write(
            PathBuf::from(&project.workspace_path)
                .join("wiki")
                .join("transformer.md"),
            "# Transformer\n\nTransformer is a sequence model architecture.\n",
        )
        .await
        .expect("wiki page");

        let app = router(state);
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/v1/projects/{}/chat", project.id))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"message":"transformer"}"#))
            .expect("request");

        let response = app.oneshot(request).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(
            body["assistantMessage"]["contentText"],
            "Hosted LLM answer from mock provider."
        );

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn chat_endpoint_falls_back_when_hosted_llm_fails() {
        let mut config = test_config();
        config.hosted_llm = Some(HostedLlmConfig {
            provider: HostedLlmProvider::Custom,
            api_key: String::new(),
            model: "mock-model".to_string(),
            base_url: "mock-error://upstream failure".to_string(),
            api_mode: HostedLlmApiMode::ChatCompletions,
            max_tokens: Some(512),
            temperature: Some(0.1),
        });
        let workspace_root = config.workspace_root.clone();
        let state = Arc::new(AppState::new(config, None).await.expect("state"));
        let project = state
            .create_project("Hosted Chat".to_string())
            .await
            .expect("project");
        tokio::fs::write(
            PathBuf::from(&project.workspace_path)
                .join("wiki")
                .join("transformer.md"),
            "# Transformer\n\nTransformer is a sequence model architecture.\n",
        )
        .await
        .expect("wiki page");

        let app = router(state.clone());
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/v1/projects/{}/chat", project.id))
            .header("content-type", "application/json")
            .body(Body::from(r#"{"message":"transformer"}"#))
            .expect("request");

        let response = app.oneshot(request).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        let assistant_text = body["assistantMessage"]["contentText"]
            .as_str()
            .expect("assistant text");
        assert!(assistant_text.contains("Transformer is a sequence model architecture."));

        let jobs = state.list_jobs(project.id).await.expect("jobs");
        let job = state.job(jobs[0].id).await.expect("job with events");
        assert!(job.events.iter().any(|event| {
            event.level == "warn"
                && event
                    .message
                    .contains("Hosted LLM failed; returning retrieval summary fallback")
        }));

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }
}
