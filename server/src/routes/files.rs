use std::path::{Path, PathBuf};

use axum::{
    extract::{Multipart, Path as AxumPath, Query, State},
    Json,
};
use uuid::Uuid;

use crate::{
    app_state::SharedState,
    error::ApiError,
    models::{
        FileContentQuery, FileContentResponse, FileNode, FileWriteResponse, FilesQuery,
        FilesResponse, PutFileContentRequest, UploadItem, UploadsResponse,
    },
};

pub async fn list_files(
    State(state): State<SharedState>,
    AxumPath(project_id): AxumPath<Uuid>,
    Query(query): Query<FilesQuery>,
) -> Result<Json<FilesResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let root = query.root.unwrap_or_else(|| "wiki".to_string());
    let recursive = query.recursive.unwrap_or(true);
    let rel_root = match root.as_str() {
        "wiki" => "wiki",
        "sources" | "raw" | "raw/sources" => "raw/sources",
        "all" => "",
        _ => {
            return Err(ApiError::BadRequest(
                "root must be wiki, sources, or all".to_string(),
            ))
        }
    };
    let base = if rel_root.is_empty() {
        project.workspace_dir.clone()
    } else {
        project.workspace_dir.join(rel_root)
    };
    let files = list_tree(&project.workspace_dir, &base, recursive).await?;
    Ok(Json(FilesResponse {
        ok: true,
        root,
        files,
    }))
}

pub async fn get_file_content(
    State(state): State<SharedState>,
    AxumPath(project_id): AxumPath<Uuid>,
    Query(query): Query<FileContentQuery>,
) -> Result<Json<FileContentResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let rel = normalize_rel_path(&query.path)?;
    let abs = safe_join(&project.workspace_dir, &rel)?;
    let content = tokio::fs::read_to_string(abs).await?;
    let revision = state.current_revision(project_id, &rel).await;
    Ok(Json(FileContentResponse {
        ok: true,
        path: rel,
        content,
        revision,
        mime_type: "text/markdown",
    }))
}

pub async fn put_file_content(
    State(state): State<SharedState>,
    AxumPath(project_id): AxumPath<Uuid>,
    Query(query): Query<FileContentQuery>,
    Json(payload): Json<PutFileContentRequest>,
) -> Result<Json<FileWriteResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let rel = normalize_rel_path(&query.path)?;
    enforce_writable_path(&rel)?;
    let current = state.current_revision(project_id, &rel).await;
    if let Some(expected) = payload.expected_revision {
        if expected != current {
            return Err(ApiError::Conflict(format!(
                "revision mismatch for {rel}: expected {expected}, current {current}"
            )));
        }
    }
    let abs = safe_join(&project.workspace_dir, &rel)?;
    if let Some(parent) = abs.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(abs, payload.content).await?;
    let revision = state.next_revision(project_id, &rel).await;
    Ok(Json(FileWriteResponse {
        ok: true,
        path: rel,
        revision,
    }))
}

pub async fn delete_file_content(
    State(state): State<SharedState>,
    AxumPath(project_id): AxumPath<Uuid>,
    Query(query): Query<FileContentQuery>,
) -> Result<Json<FileWriteResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let rel = normalize_rel_path(&query.path)?;
    enforce_writable_path(&rel)?;
    let abs = safe_join(&project.workspace_dir, &rel)?;
    tokio::fs::remove_file(abs).await?;
    let revision = state.next_revision(project_id, &rel).await;
    Ok(Json(FileWriteResponse {
        ok: true,
        path: rel,
        revision,
    }))
}

pub async fn upload_files(
    State(state): State<SharedState>,
    AxumPath(project_id): AxumPath<Uuid>,
    mut multipart: Multipart,
) -> Result<Json<UploadsResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let mut uploaded = Vec::new();

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|err| ApiError::BadRequest(err.to_string()))?
    {
        let name = field.file_name().unwrap_or("upload.bin").to_string();
        let safe_name = sanitize_upload_relative_path(&name);
        let rel = format!("raw/sources/{safe_name}");
        let abs = safe_join(&project.workspace_dir, &rel)?;
        if let Some(parent) = abs.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let data = field
            .bytes()
            .await
            .map_err(|err| ApiError::BadRequest(err.to_string()))?;
        tokio::fs::write(&abs, &data).await?;
        uploaded.push(UploadItem {
            path: rel.clone(),
            size_bytes: data.len() as u64,
        });
        let _ = state.next_revision(project_id, &rel).await;
    }

    Ok(Json(UploadsResponse { ok: true, uploaded }))
}

async fn list_tree(
    project_root: &Path,
    dir: &Path,
    recursive: bool,
) -> Result<Vec<FileNode>, ApiError> {
    list_tree_sync(project_root, dir, recursive)
}

fn list_tree_sync(
    project_root: &Path,
    dir: &Path,
    recursive: bool,
) -> Result<Vec<FileNode>, ApiError> {
    let read_dir = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut out = Vec::new();
    for entry in read_dir {
        let entry = entry?;
        let meta = entry.metadata()?;
        let path = entry.path();
        let is_dir = meta.is_dir();
        let rel = path
            .strip_prefix(project_root)
            .map_err(|_| ApiError::Internal("failed to strip project root".to_string()))?
            .to_string_lossy()
            .replace('\\', "/");
        let children = if recursive && is_dir {
            Some(list_tree_sync(project_root, &path, true)?)
        } else {
            None
        };
        out.push(FileNode {
            name: entry.file_name().to_string_lossy().to_string(),
            path: rel,
            is_dir,
            children,
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn normalize_rel_path(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw
        .trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string();
    if trimmed.is_empty() {
        return Err(ApiError::BadRequest("path is required".to_string()));
    }
    if trimmed.contains("..") {
        return Err(ApiError::BadRequest(
            "path must not contain '..'".to_string(),
        ));
    }
    Ok(trimmed)
}

fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, ApiError> {
    let path = root.join(rel);
    let normalized = path
        .components()
        .fold(PathBuf::new(), |mut acc, component| {
            match component {
                std::path::Component::Normal(part) => acc.push(part),
                std::path::Component::RootDir => acc.push("/"),
                _ => {}
            }
            acc
        });
    if !normalized.starts_with(root) {
        return Err(ApiError::BadRequest(
            "resolved path escapes workspace".to_string(),
        ));
    }
    Ok(path)
}

fn enforce_writable_path(rel: &str) -> Result<(), ApiError> {
    let lower = rel.to_ascii_lowercase();
    let allowed = lower == "purpose.md" || lower == "schema.md" || lower.starts_with("wiki/");
    if !allowed {
        return Err(ApiError::Unauthorized(format!(
            "writes are only allowed to purpose.md, schema.md, and wiki/* in the skeleton server: {rel}"
        )));
    }
    Ok(())
}

fn sanitize_upload_relative_path(name: &str) -> String {
    let normalized = name.replace('\\', "/");
    let mut segments = Vec::new();

    for segment in normalized.split('/') {
        let trimmed = segment.trim();
        if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
            continue;
        }

        let mut safe_segment = String::new();
        for ch in trimmed.chars() {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                safe_segment.push(ch);
            } else {
                safe_segment.push('_');
            }
        }

        if safe_segment.is_empty() {
            safe_segment.push_str("unnamed");
        }

        segments.push(safe_segment);
    }

    if segments.is_empty() {
        "upload.bin".to_string()
    } else {
        segments.join("/")
    }
}
