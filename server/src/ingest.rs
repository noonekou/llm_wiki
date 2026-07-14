use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

use chrono::Local;
use serde_json::json;
use tokio::fs;
use tracing::{error, warn};
use uuid::Uuid;

use crate::{
    app_state::SharedState,
    error::ApiError,
    llm::{complete_text, HostedLlmMessage},
    models::HostedProject,
};

const MAX_SOURCE_CHARS: usize = 24_000;
const MAX_PAGE_EXCERPT_CHARS: usize = 600;
const MAX_OVERVIEW_CONTEXT_CHARS: usize = 20_000;
const MAX_OVERVIEW_RELATED_PAGES: usize = 8;
const TEXT_SOURCE_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html",
    "htm", "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "java", "kt", "go", "rb", "php",
    "swift", "c", "cc", "cpp", "h", "hpp", "css", "scss", "sql", "sh", "zsh",
];

#[derive(Debug, Clone)]
pub enum HostedJobMode {
    Ingest { paths: Vec<String> },
    Rescan,
    Reindex,
}

#[derive(Debug, Clone)]
struct WikiPageEntry {
    rel_path: String,
    title: String,
    section: String,
    excerpt: String,
}

pub fn spawn_job(state: SharedState, project: HostedProject, job_id: Uuid, mode: HostedJobMode) {
    tokio::spawn(async move {
        if let Err(err) = run_job(state.clone(), project.clone(), job_id, mode).await {
            error!(project_id = %project.summary.id, job_id = %job_id, error = %err, "hosted job failed");
            let _ = state.mark_job_failed(job_id, err.to_string()).await;
        }
    });
}

async fn run_job(
    state: SharedState,
    project: HostedProject,
    job_id: Uuid,
    mode: HostedJobMode,
) -> Result<(), ApiError> {
    match mode {
        HostedJobMode::Ingest { paths } => {
            run_ingest_job(state, project, job_id, &paths, "ingest").await
        }
        HostedJobMode::Rescan => {
            let sources = collect_all_source_paths(&project.workspace_dir)?;
            run_ingest_job(state, project, job_id, &sources, "rescan").await
        }
        HostedJobMode::Reindex => run_reindex_job(state, project, job_id).await,
    }
}

async fn run_ingest_job(
    state: SharedState,
    project: HostedProject,
    job_id: Uuid,
    requested_paths: &[String],
    mode: &str,
) -> Result<(), ApiError> {
    let sources = if mode == "rescan" {
        requested_paths.to_vec()
    } else {
        collect_requested_source_paths(&project.workspace_dir, requested_paths)?
    };

    state
        .mark_job_running(
            job_id,
            format!(
                "{} {} source file(s)",
                if mode == "rescan" {
                    "Rescanning"
                } else {
                    "Ingesting"
                },
                sources.len()
            ),
        )
        .await?;

    let mut written_paths = BTreeSet::new();
    for (index, rel_path) in sources.iter().enumerate() {
        let _ = state
            .append_job_event(
                job_id,
                "progress",
                format!(
                    "{} {} ({}/{})",
                    if mode == "rescan" {
                        "Rescanning"
                    } else {
                        "Summarizing"
                    },
                    file_name_from_rel(rel_path),
                    index + 1,
                    sources.len()
                ),
            )
            .await?;
        let summary_rel = ingest_source_file(state.clone(), &project, job_id, rel_path).await?;
        written_paths.insert(summary_rel);
    }

    written_paths.extend(rebuild_aggregate_pages(state.clone(), &project, job_id).await?);
    if !sources.is_empty() {
        let log_rel = append_ingest_log(state.clone(), &project, &sources).await?;
        written_paths.insert(log_rel);
    }

    state
        .mark_job_succeeded(
            job_id,
            json!({
                "mode": mode,
                "sourceCount": sources.len(),
                "writtenPaths": written_paths.iter().cloned().collect::<Vec<_>>(),
            }),
            if sources.is_empty() {
                "No matching source files were found. Aggregate pages were refreshed.".to_string()
            } else {
                format!(
                    "{} {} source file(s)",
                    if mode == "rescan" {
                        "Rescanned"
                    } else {
                        "Ingested"
                    },
                    sources.len()
                )
            },
        )
        .await?;

    Ok(())
}

async fn run_reindex_job(
    state: SharedState,
    project: HostedProject,
    job_id: Uuid,
) -> Result<(), ApiError> {
    state
        .mark_job_running(job_id, "Rebuilding wiki overview and index")
        .await?;
    let written_paths = rebuild_aggregate_pages(state.clone(), &project, job_id).await?;
    state
        .mark_job_succeeded(
            job_id,
            json!({
                "mode": "reindex",
                "writtenPaths": written_paths,
            }),
            "Rebuilt wiki overview and index",
        )
        .await?;
    Ok(())
}

async fn ingest_source_file(
    state: SharedState,
    project: &HostedProject,
    job_id: Uuid,
    rel_path: &str,
) -> Result<String, ApiError> {
    let abs_path = workspace_join(&project.workspace_dir, rel_path);
    let source_name = file_name_from_rel(rel_path);
    let source_text = read_source_text(&abs_path).await?;
    let summary_rel = source_summary_rel_path(&source_name);
    let purpose = read_optional_text(workspace_join(&project.workspace_dir, "purpose.md")).await;
    let schema = read_optional_text(workspace_join(&project.workspace_dir, "schema.md")).await;
    let current_index =
        read_optional_text(workspace_join(&project.workspace_dir, "wiki/index.md")).await;

    let effective_config = state.effective_llm().await;
    let llm_body = if let Some(config) = effective_config.as_ref() {
        let system_prompt = build_source_summary_system_prompt(
            &project.summary.name,
            &purpose,
            &schema,
            &current_index,
            &source_name,
        );
        let user_prompt = build_source_summary_user_prompt(
            &source_name,
            &trim_chars(&source_text, MAX_SOURCE_CHARS),
        );
        match complete_text(
            config,
            &system_prompt,
            &[HostedLlmMessage {
                role: "user".to_string(),
                content: user_prompt,
            }],
        )
        .await
        {
            Ok(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Ok(_) => None,
            Err(err) => {
                let _ = state
                    .append_job_event(
                        job_id,
                        "warn",
                        format!(
                            "LLM summary failed for {}; using local fallback: {}",
                            source_name, err
                        ),
                    )
                    .await?;
                None
            }
        }
    } else {
        None
    };

    let markdown =
        render_source_summary_markdown(&source_name, rel_path, &source_text, llm_body.as_deref());
    write_workspace_file(state.clone(), project, &summary_rel, &markdown).await?;

    // Extract entities and concepts from the source using the LLM
    if let Some(config) = effective_config.as_ref() {
        let _ = state
            .append_job_event(job_id, "progress", format!("Extracting entities/concepts from {}", source_name))
            .await?;
        match extract_entities_concepts(config, &source_name, &trim_chars(&source_text, MAX_SOURCE_CHARS)).await {
            Ok(extracted) => {
                for item in extracted {
                    let slug = slugify(&item.name);
                    if slug.is_empty() {
                        continue;
                    }
                    let wiki_rel = format!(
                        "wiki/{}/{}.md",
                        if item.kind == "entity" { "entities" } else { "concepts" },
                        slug,
                    );
                    // Don't overwrite existing pages
                    let abs = workspace_join(&project.workspace_dir, &wiki_rel);
                    if abs.exists() {
                        continue;
                    }
                    let page_md = render_extracted_page(&item, &source_name);
                    let _ = write_workspace_file(state.clone(), project, &wiki_rel, &page_md).await;
                }
            }
            Err(err) => {
                let _ = state
                    .append_job_event(job_id, "warn", format!("Entity/concept extraction failed for {}: {}", source_name, err))
                    .await?;
            }
        }
    }

    Ok(summary_rel)
}

async fn rebuild_aggregate_pages(
    state: SharedState,
    project: &HostedProject,
    job_id: Uuid,
) -> Result<Vec<String>, ApiError> {
    let pages = collect_wiki_pages(&project.workspace_dir).await?;

    let _ = state
        .append_job_event(job_id, "progress", "Rebuilding wiki index")
        .await?;
    let index_content = render_index_markdown(&pages);
    write_workspace_file(state.clone(), project, "wiki/index.md", &index_content).await?;

    let _ = state
        .append_job_event(job_id, "progress", "Rebuilding wiki overview")
        .await?;
    let overview_content = build_overview_markdown(state.clone(), project, job_id, &pages).await?;
    write_workspace_file(state, project, "wiki/overview.md", &overview_content).await?;

    Ok(vec![
        "wiki/index.md".to_string(),
        "wiki/overview.md".to_string(),
    ])
}

async fn build_overview_markdown(
    state: SharedState,
    project: &HostedProject,
    job_id: Uuid,
    pages: &[WikiPageEntry],
) -> Result<String, ApiError> {
    let purpose = read_optional_text(workspace_join(&project.workspace_dir, "purpose.md")).await;

    if let Some(config) = state.effective_llm().await {
        let context = build_overview_context(pages);
        if !context.is_empty() {
            let prompt = build_overview_prompt(&project.summary.name, &purpose, &context);
            match complete_text(
                &config,
                "You maintain wiki overview pages. Return only markdown body content without code fences.",
                &[HostedLlmMessage {
                    role: "user".to_string(),
                    content: prompt,
                }],
            )
            .await
            {
                Ok(text) if !text.trim().is_empty() => {
                    return Ok(append_overview_related_pages(
                        &format!("# Wiki Overview\n\n{}\n", text.trim()),
                        pages,
                    ));
                }
                Ok(_) => {}
                Err(err) => {
                    let _ = state
                        .append_job_event(
                            job_id,
                            "warn",
                            format!("LLM overview generation failed; using local fallback: {err}"),
                        )
                        .await?;
                }
            }
        }
    }

    Ok(render_overview_fallback(
        &project.summary.name,
        &purpose,
        pages,
    ))
}

async fn append_ingest_log(
    state: SharedState,
    project: &HostedProject,
    sources: &[String],
) -> Result<String, ApiError> {
    let rel_path = "wiki/log.md";
    let existing = read_optional_text(workspace_join(&project.workspace_dir, rel_path)).await;
    let title = if sources.len() == 1 {
        file_name_from_rel(&sources[0])
    } else {
        format!("{} files", sources.len())
    };
    let entry = format!(
        "## [{}] ingest | {}\n\n- Imported sources: {}\n",
        today_string(),
        title,
        sources
            .iter()
            .map(|rel| file_name_from_rel(rel))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let content = if existing.trim().is_empty() {
        format!("# Wiki Log\n\n{}", entry)
    } else if existing.ends_with('\n') {
        format!("{existing}\n{entry}")
    } else {
        format!("{existing}\n\n{entry}")
    };
    write_workspace_file(state, project, rel_path, &content).await?;
    Ok(rel_path.to_string())
}

async fn collect_wiki_pages(project_root: &Path) -> Result<Vec<WikiPageEntry>, ApiError> {
    let wiki_root = project_root.join("wiki");
    let mut files = Vec::new();
    collect_markdown_files(&wiki_root, &wiki_root, &mut files)?;

    let mut pages = Vec::new();
    for rel_path in files {
        if matches!(rel_path.as_str(), "index.md" | "overview.md" | "log.md")
            || rel_path.starts_with("media/")
        {
            continue;
        }
        let abs_path = wiki_root.join(&rel_path);
        let content = match fs::read_to_string(&abs_path).await {
            Ok(content) => content,
            Err(err) => {
                warn!(path = %abs_path.display(), error = %err, "failed to read wiki page during reindex");
                continue;
            }
        };
        pages.push(WikiPageEntry {
            rel_path: format!("wiki/{}", normalize_rel_path(Path::new(&rel_path))),
            title: extract_page_title(&rel_path, &content),
            section: section_label_from_rel(&rel_path),
            excerpt: extract_page_excerpt(&content),
        });
    }
    pages.sort_by(|left, right| left.rel_path.cmp(&right.rel_path));
    Ok(pages)
}

fn collect_requested_source_paths(
    project_root: &Path,
    requested_paths: &[String],
) -> Result<Vec<String>, ApiError> {
    if requested_paths.is_empty() {
        return collect_all_source_paths(project_root);
    }

    let mut out = BTreeSet::new();
    for raw in requested_paths {
        let rel = sanitize_relative_path(raw)?;
        let abs = workspace_join(project_root, &rel);
        if abs.is_dir() {
            collect_source_files_under(project_root, &abs, &mut out)?;
        } else if abs.is_file() && is_source_rel_path(&rel) {
            out.insert(rel);
        }
    }
    Ok(out.into_iter().collect())
}

fn collect_all_source_paths(project_root: &Path) -> Result<Vec<String>, ApiError> {
    let mut out = BTreeSet::new();
    collect_source_files_under(
        project_root,
        &project_root.join("raw").join("sources"),
        &mut out,
    )?;
    Ok(out.into_iter().collect())
}

fn collect_source_files_under(
    project_root: &Path,
    current_dir: &Path,
    out: &mut BTreeSet<String>,
) -> Result<(), ApiError> {
    if !current_dir.exists() {
        return Ok(());
    }

    for entry in std::fs::read_dir(current_dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_source_files_under(project_root, &path, out)?;
            continue;
        }
        let rel = normalize_rel_path(
            path.strip_prefix(project_root)
                .map_err(|_| ApiError::Internal("failed to strip project root".to_string()))?,
        );
        if is_source_rel_path(&rel) {
            out.insert(rel);
        }
    }
    Ok(())
}

fn collect_markdown_files(
    root: &Path,
    current_dir: &Path,
    out: &mut Vec<String>,
) -> Result<(), ApiError> {
    if !current_dir.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(current_dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_markdown_files(root, &path, out)?;
            continue;
        }
        let is_markdown = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("md"))
            .unwrap_or(false);
        if is_markdown {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| ApiError::Internal("failed to strip wiki root".to_string()))?;
            out.push(normalize_rel_path(rel));
        }
    }
    Ok(())
}

async fn read_source_text(path: &Path) -> Result<String, ApiError> {
    if let Some(cached) = read_preprocessed_cache(path).await? {
        return Ok(cached);
    }

    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if TEXT_SOURCE_EXTENSIONS.contains(&extension.as_str()) {
        return Ok(fs::read_to_string(path).await.unwrap_or_default());
    }

    match fs::read_to_string(path).await {
        Ok(content) => Ok(content),
        Err(_) => {
            let size_bytes = fs::metadata(path).await.map(|meta| meta.len()).unwrap_or(0);
            Ok(format!(
                "[Binary source: {} | size={} bytes | text extraction unavailable in hosted mode]",
                path.file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or("source"),
                size_bytes
            ))
        }
    }
}

async fn read_preprocessed_cache(path: &Path) -> Result<Option<String>, ApiError> {
    let source_meta = fs::metadata(path)
        .await
        .map_err(|err| ApiError::Internal(format!("failed to stat {}: {err}", path.display())))?;
    let cache_path = cache_path_for(path);
    let cache_meta = match fs::metadata(&cache_path).await {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(ApiError::Internal(format!(
                "failed to stat cache {}: {err}",
                cache_path.display()
            )))
        }
    };

    if cache_meta.modified().ok() >= source_meta.modified().ok() {
        return Ok(Some(
            fs::read_to_string(cache_path).await.unwrap_or_default(),
        ));
    }
    Ok(None)
}

async fn write_workspace_file(
    state: SharedState,
    project: &HostedProject,
    rel_path: &str,
    contents: &str,
) -> Result<(), ApiError> {
    let abs_path = workspace_join(&project.workspace_dir, rel_path);
    if let Some(parent) = abs_path.parent() {
        fs::create_dir_all(parent).await?;
    }
    fs::write(&abs_path, contents).await?;
    let _ = state.next_revision(project.summary.id, rel_path).await;
    Ok(())
}

// ---------- Entity / concept extraction ----------

struct ExtractedItem {
    kind: String, // "entity" or "concept"
    name: String,
    description: String,
}

async fn extract_entities_concepts(
    config: &crate::config::HostedLlmConfig,
    source_name: &str,
    source_content: &str,
) -> Result<Vec<ExtractedItem>, ApiError> {
    let system = "\
You extract named entities and key concepts from documents for a knowledge wiki.\n\
Use this EXACT line-based format — one item per line, no JSON:\n\
  ENTITY: <name> | <one-sentence description>\n\
  CONCEPT: <name> | <one-sentence description>\n\
Entities are specific named things: people, organizations, places, products, drugs/medications,\n\
chemical compounds, medical tests, treatment protocols, diseases, pathogens, biological substances.\n\
Concepts are abstract ideas, principles, terms, processes, mechanisms, or domain knowledge.\n\
Aim for 3-10 entities and 3-10 concepts.\n\
Output ONLY lines starting with ENTITY: or CONCEPT:, nothing else.";

    let user = format!(
        "Extract entities and concepts from this source.\n\nSource: {source_name}\n\n---\n{source_content}\n---"
    );

    let raw = complete_text(
        config,
        system,
        &[HostedLlmMessage { role: "user".to_string(), content: user }],
    )
    .await?;

    parse_extracted_items(&raw)
}

fn parse_extracted_items(raw: &str) -> Result<Vec<ExtractedItem>, ApiError> {
    let mut items = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        let (kind, rest) = if let Some(r) = line.strip_prefix("ENTITY:") {
            ("entity", r)
        } else if let Some(r) = line.strip_prefix("CONCEPT:") {
            ("concept", r)
        } else {
            continue;
        };
        // Split on first ` | ` or `|`
        let (name, description) = if let Some(idx) = rest.find(" | ") {
            (rest[..idx].trim(), rest[idx + 3..].trim())
        } else if let Some(idx) = rest.find('|') {
            (rest[..idx].trim(), rest[idx + 1..].trim())
        } else {
            (rest.trim(), "")
        };
        if !name.is_empty() {
            items.push(ExtractedItem {
                kind: kind.to_string(),
                name: name.to_string(),
                description: description.to_string(),
            });
        }
    }
    Ok(items)
}

fn render_extracted_page(item: &ExtractedItem, source_name: &str) -> String {
    // Derive the wiki source page ID (file stem of the source summary page)
    let source_stem = source_name
        .trim_end_matches(".md")
        .trim_end_matches(".txt")
        .trim_end_matches(".pdf");
    let source_link = slugify(source_stem);

    let mut lines = vec![
        "---".to_string(),
        format!("type: {}", item.kind),
        format!("title: \"{}\"", escape_yaml_string(&item.name)),
        format!("created: {}", today_string()),
        format!("updated: {}", today_string()),
        format!("tags: [{}]", item.kind),
        "related: []".to_string(),
        format!("sources: [\"{}\"]", escape_yaml_string(source_name)),
        "---".to_string(),
        String::new(),
        format!("# {}", item.name),
        String::new(),
        item.description.clone(),
    ];

    // Add wikilink to source page so graph edges are created
    if !source_link.is_empty() {
        lines.push(String::new());
        lines.push(format!("**来源**: [[{}]]", source_stem));
    }

    lines.join("\n")
}

fn build_source_summary_system_prompt(
    project_name: &str,
    purpose: &str,
    schema: &str,
    current_index: &str,
    source_name: &str,
) -> String {
    [
        format!(
            "You are summarizing a source file for the hosted LLM Wiki project \"{}\".",
            project_name
        ),
        "Return markdown body content only. Do not use code fences or YAML frontmatter.".to_string(),
        "Use the same language as the source when it is clear; otherwise default to Chinese.".to_string(),
        if !purpose.trim().is_empty() {
            format!("## Wiki Purpose\n{}", trim_chars(purpose, 2_000))
        } else {
            String::new()
        },
        if !schema.trim().is_empty() {
            format!("## Wiki Schema\n{}", trim_chars(schema, 2_000))
        } else {
            String::new()
        },
        if !current_index.trim().is_empty() {
            format!("## Current Wiki Index\n{}", trim_chars(current_index, 4_000))
        } else {
            String::new()
        },
        format!(
            "The output will become the source summary page for `{}`. Use concrete names, facts, and themes from the source.",
            source_name
        ),
    ]
    .into_iter()
    .filter(|section| !section.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n\n")
}

fn build_source_summary_user_prompt(source_name: &str, source_content: &str) -> String {
    format!(
        "Summarize this source for the wiki.\n\nSource file: {source_name}\n\n---\n{source_content}\n---"
    )
}

fn build_overview_prompt(project_name: &str, purpose: &str, page_context: &str) -> String {
    [
        format!(
            "Generate the body of `wiki/overview.md` for \"{}\".",
            project_name
        ),
        "Return only markdown paragraphs and optional bullet lists, without code fences."
            .to_string(),
        "Write a high-level 2-4 paragraph overview of what the wiki currently covers.".to_string(),
        "End with a `## Related Pages` section that links representative wiki pages using markdown links like `[Page](sources/page.md)`."
            .to_string(),
        if !purpose.trim().is_empty() {
            format!("## Wiki Purpose\n{}", trim_chars(purpose, 2_000))
        } else {
            String::new()
        },
        format!("## Current Wiki Pages\n{page_context}"),
    ]
    .into_iter()
    .filter(|section| !section.trim().is_empty())
    .collect::<Vec<_>>()
    .join("\n\n")
}

fn render_source_summary_markdown(
    source_name: &str,
    source_rel_path: &str,
    source_text: &str,
    llm_body: Option<&str>,
) -> String {
    let body = if let Some(body) = llm_body {
        body.trim().to_string()
    } else {
        let excerpt = trim_chars(source_text, 1_600);
        if excerpt.trim().is_empty() {
            "## Summary\n\nThis source was uploaded to the hosted wiki, but no text content could be extracted.\n".to_string()
        } else {
            format!(
                "## Summary\n\nThis source has been imported into the hosted wiki. The system generated a local fallback summary because no hosted LLM summary was available.\n\n## Source Excerpt\n\n{}\n",
                blockquote(&excerpt)
            )
        }
    };

    [
        "---".to_string(),
        "type: source".to_string(),
        format!("title: \"Source: {}\"", escape_yaml_string(source_name)),
        format!("created: {}", today_string()),
        format!("updated: {}", today_string()),
        "tags: [source]".to_string(),
        "related: []".to_string(),
        format!("sources: [\"{}\"]", escape_yaml_string(source_name)),
        "---".to_string(),
        String::new(),
        format!("# Source: {}", source_name),
        String::new(),
        format!("Imported from `{}` on {}.", source_rel_path, today_string()),
        String::new(),
        body,
    ]
    .join("\n")
}

fn render_index_markdown(pages: &[WikiPageEntry]) -> String {
    let mut by_section = BTreeMap::<String, Vec<&WikiPageEntry>>::new();
    for page in pages {
        by_section
            .entry(page.section.clone())
            .or_default()
            .push(page);
    }

    let mut out = vec![
        "# Wiki Index".to_string(),
        String::new(),
        format!("_Updated: {}_", today_string()),
        String::new(),
    ];

    if by_section.is_empty() {
        out.push("No wiki pages have been generated yet.".to_string());
        return out.join("\n");
    }

    for (section, entries) in by_section {
        out.push(format!("## {}", section));
        out.push(String::new());
        for entry in entries {
            let rel_link = entry
                .rel_path
                .strip_prefix("wiki/")
                .unwrap_or(&entry.rel_path);
            if entry.excerpt.is_empty() {
                out.push(format!("- [{}]({})", entry.title, rel_link));
            } else {
                out.push(format!(
                    "- [{}]({})\n  - {}",
                    entry.title,
                    rel_link,
                    trim_single_line(&entry.excerpt, 180)
                ));
            }
        }
        out.push(String::new());
    }

    out.join("\n").trim_end().to_string() + "\n"
}

fn render_overview_fallback(project_name: &str, purpose: &str, pages: &[WikiPageEntry]) -> String {
    let mut by_section = BTreeMap::<String, usize>::new();
    for page in pages {
        *by_section.entry(page.section.clone()).or_insert(0) += 1;
    }

    let section_summary = if by_section.is_empty() {
        "no generated sections yet".to_string()
    } else {
        by_section
            .iter()
            .map(|(section, count)| format!("{section} ({count})"))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let highlights = pages
        .iter()
        .take(5)
        .map(|page| format!("- {}", page.title))
        .collect::<Vec<_>>()
        .join("\n");

    let mut out = vec![
        "# Wiki Overview".to_string(),
        String::new(),
        format!(
            "{} currently contains {} wiki page(s) across {}.",
            project_name,
            pages.len(),
            section_summary
        ),
    ];

    if !purpose.trim().is_empty() {
        out.push(String::new());
        out.push(format!(
            "Project purpose: {}",
            trim_single_line(purpose, 220)
        ));
    }

    if !highlights.is_empty() {
        out.push(String::new());
        out.push("Current highlights:".to_string());
        out.push(highlights);
    }

    append_overview_related_pages(&(out.join("\n") + "\n"), pages)
}

fn build_overview_context(pages: &[WikiPageEntry]) -> String {
    let mut total = 0usize;
    let mut out = Vec::new();
    for page in pages {
        let block = format!(
            "- {} ({})\n{}\n",
            page.title,
            page.rel_path,
            trim_chars(&page.excerpt, MAX_PAGE_EXCERPT_CHARS)
        );
        if total + block.len() > MAX_OVERVIEW_CONTEXT_CHARS {
            break;
        }
        total += block.len();
        out.push(block);
    }
    out.join("\n")
}

fn append_overview_related_pages(content: &str, pages: &[WikiPageEntry]) -> String {
    let section = render_overview_related_pages(pages);
    if section.is_empty() {
        return strip_existing_overview_related_pages(content)
            .trim_end()
            .to_string()
            + "\n";
    }
    let base = strip_existing_overview_related_pages(content);
    format!("{}\n\n{}\n", base.trim_end(), section)
}

fn render_overview_related_pages(pages: &[WikiPageEntry]) -> String {
    let entries = pages
        .iter()
        .take(MAX_OVERVIEW_RELATED_PAGES)
        .map(|page| {
            let rel_link = page
                .rel_path
                .strip_prefix("wiki/")
                .unwrap_or(&page.rel_path);
            if page.excerpt.is_empty() {
                format!("- [{}]({})", page.title, rel_link)
            } else {
                format!(
                    "- [{}]({}) — {}",
                    page.title,
                    rel_link,
                    trim_single_line(&page.excerpt, 120)
                )
            }
        })
        .collect::<Vec<_>>();

    if entries.is_empty() {
        return String::new();
    }

    format!("## Related Pages\n\n{}", entries.join("\n"))
}

fn strip_existing_overview_related_pages(content: &str) -> String {
    let lines = content.lines().collect::<Vec<_>>();
    let mut out = Vec::with_capacity(lines.len());
    let mut index = 0usize;

    while index < lines.len() {
        if lines[index].trim() == "## Related Pages" {
            index += 1;
            while index < lines.len() {
                let trimmed = lines[index].trim();
                if lines[index].starts_with("## ") && trimmed != "## Related Pages" {
                    break;
                }
                index += 1;
            }
            while out.last().is_some_and(|line: &&str| line.trim().is_empty()) {
                out.pop();
            }
            continue;
        }
        out.push(lines[index]);
        index += 1;
    }

    out.join("\n")
}

fn extract_page_title(rel_path: &str, content: &str) -> String {
    if let Some(frontmatter) = extract_frontmatter(content) {
        for line in frontmatter.lines() {
            let trimmed = line.trim();
            if let Some(value) = trimmed.strip_prefix("title:") {
                return trim_yaml_scalar(value);
            }
        }
    }

    for line in content.lines() {
        if let Some(value) = line.trim().strip_prefix("# ") {
            let title = value.trim();
            if !title.is_empty() {
                return title.to_string();
            }
        }
    }

    Path::new(rel_path)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(rel_path)
        .to_string()
}

fn extract_page_excerpt(content: &str) -> String {
    let mut body = content.trim();
    if let Some(frontmatter) = extract_frontmatter(content) {
        if let Some(rest) = content.strip_prefix(frontmatter) {
            body = rest.trim();
        }
    }
    trim_single_line(body, MAX_PAGE_EXCERPT_CHARS)
}

fn extract_frontmatter(content: &str) -> Option<&str> {
    let trimmed = content.trim_start();
    if !trimmed.starts_with("---\n") {
        return None;
    }
    let after_open = &trimmed[4..];
    let end = after_open.find("\n---\n")?;
    trimmed.get(..4 + end + 5)
}

fn section_label_from_rel(rel_path: &str) -> String {
    match rel_path.split('/').next().unwrap_or("other") {
        "sources" => "Sources".to_string(),
        "entities" => "Entities".to_string(),
        "concepts" => "Concepts".to_string(),
        "queries" => "Queries".to_string(),
        "comparisons" => "Comparisons".to_string(),
        "synthesis" => "Synthesis".to_string(),
        other => title_case_path_segment(other),
    }
}

fn title_case_path_segment(value: &str) -> String {
    value
        .split(['-', '_', ' '])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    let mut out = first.to_uppercase().collect::<String>();
                    out.push_str(chars.as_str());
                    out
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn source_summary_rel_path(source_name: &str) -> String {
    let stem = Path::new(source_name)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(source_name);
    let slug = slugify(stem);
    format!(
        "wiki/sources/{}.md",
        if slug.is_empty() {
            "source"
        } else {
            slug.as_str()
        }
    )
}

fn cache_path_for(source_path: &Path) -> PathBuf {
    let parent = source_path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = source_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("source");
    parent.join(".cache").join(format!("{file_name}.txt"))
}

fn workspace_join(root: &Path, rel: &str) -> PathBuf {
    root.join(rel)
}

fn sanitize_relative_path(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw
        .trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string();
    if trimmed.is_empty() {
        return Err(ApiError::BadRequest("path is required".to_string()));
    }
    if trimmed.split('/').any(|part| part == "..") {
        return Err(ApiError::BadRequest(
            "path must not contain '..'".to_string(),
        ));
    }
    Ok(trimmed)
}

fn normalize_rel_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn is_source_rel_path(rel_path: &str) -> bool {
    rel_path.starts_with("raw/sources/")
}

fn file_name_from_rel(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(rel_path)
        .to_string()
}

fn today_string() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn escape_yaml_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn trim_yaml_scalar(value: &str) -> String {
    value
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .to_string()
}

fn trim_chars(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    value.chars().take(max_chars).collect::<String>()
}

fn trim_single_line(value: &str, max_chars: usize) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= max_chars {
        return compact;
    }
    let mut out = compact.chars().take(max_chars).collect::<String>();
    out.push_str("...");
    out
}

fn blockquote(value: &str) -> String {
    value
        .lines()
        .map(|line| {
            if line.trim().is_empty() {
                ">".to_string()
            } else {
                format!("> {}", line)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn slugify(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_dash = false;
    for ch in input.chars() {
        let lowered = ch.to_ascii_lowercase();
        if lowered.is_ascii_alphanumeric() {
            out.push(lowered);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

async fn read_optional_text(path: PathBuf) -> String {
    fs::read_to_string(path).await.unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{run_job, HostedJobMode};
    use crate::{
        app_state::AppState,
        config::Config,
        models::{JobStatus, JobType},
    };
    use serde_json::json;
    use std::{
        net::{IpAddr, Ipv4Addr},
        path::{Path, PathBuf},
        sync::Arc,
    };
    use tokio::fs;
    use uuid::Uuid;

    fn test_config(root: &Path) -> Config {
        Config {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            workspace_root: root.join("workspaces"),
            database_url: None,
            metadata_path: root.join("metadata.json"),
            desktop_app_state_path: None,
            hosted_llm: None,
            web_search: None,
            demo_user_id: Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap(),
            demo_user_email: "demo@llm-wiki.local".to_string(),
            demo_user_name: "Demo User".to_string(),
        }
    }

    async fn temp_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("llm-wiki-server-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).await.unwrap();
        root
    }

    #[tokio::test]
    async fn ingest_job_generates_source_summary_and_aggregate_pages() {
        let root = temp_root("ingest").await;
        let state = Arc::new(AppState::new(test_config(&root), None).await.unwrap());
        let summary = state
            .create_project("Hosted Wiki".to_string())
            .await
            .unwrap();
        let project = state.project(summary.id).await.unwrap();

        let source_rel = "raw/sources/notes.md";
        let source_abs = project.workspace_dir.join(source_rel);
        if let Some(parent) = source_abs.parent() {
            fs::create_dir_all(parent).await.unwrap();
        }
        fs::write(
            &source_abs,
            "# Example Notes\n\nThis document explains why uploads should regenerate overview and index pages.",
        )
        .await
        .unwrap();

        let job = state
            .create_job(
                summary.id,
                JobType::Ingest,
                json!({ "paths": [source_rel] }),
            )
            .await
            .unwrap();

        run_job(
            state.clone(),
            project.clone(),
            job.summary.id,
            HostedJobMode::Ingest {
                paths: vec![source_rel.to_string()],
            },
        )
        .await
        .unwrap();

        let source_summary =
            fs::read_to_string(project.workspace_dir.join("wiki/sources/notes.md"))
                .await
                .unwrap();
        let index = fs::read_to_string(project.workspace_dir.join("wiki/index.md"))
            .await
            .unwrap();
        let overview = fs::read_to_string(project.workspace_dir.join("wiki/overview.md"))
            .await
            .unwrap();
        let log = fs::read_to_string(project.workspace_dir.join("wiki/log.md"))
            .await
            .unwrap();
        let final_job = state.job(job.summary.id).await.unwrap();

        assert!(source_summary.contains("Source: notes.md"));
        assert!(index.contains("sources/notes.md"));
        assert!(overview.contains("Hosted Wiki"));
        assert!(log.contains("notes.md"));
        assert!(matches!(final_job.summary.status, JobStatus::Succeeded));
    }
}
