use serde::Deserialize;

use crate::config::WebSearchConfig;

#[derive(Debug, Clone)]
pub struct WebSearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

pub async fn search(
    config: &WebSearchConfig,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, String> {
    match config {
        WebSearchConfig::Tavily { api_key } => {
            tavily_search(api_key, query, max_results).await
        }
        WebSearchConfig::SearXng { instance_url } => {
            searxng_search(instance_url, query, max_results).await
        }
    }
}

async fn tavily_search(
    api_key: &str,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, String> {
    let body = serde_json::json!({
        "api_key": api_key,
        "query": query,
        "max_results": max_results,
        "search_depth": "basic",
        "include_answer": false,
    });

    let response = reqwest::Client::new()
        .post("https://api.tavily.com/search")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Tavily request failed: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("Tavily search failed ({status}): {text}"));
    }

    #[derive(Deserialize)]
    struct TavilyResponse {
        results: Option<Vec<TavilyResult>>,
    }
    #[derive(Deserialize)]
    struct TavilyResult {
        title: Option<String>,
        url: Option<String>,
        content: Option<String>,
    }

    let data: TavilyResponse = response
        .json()
        .await
        .map_err(|e| format!("Tavily response parse error: {e}"))?;

    Ok(data
        .results
        .unwrap_or_default()
        .into_iter()
        .take(max_results)
        .filter_map(|r| {
            let url = r.url?;
            if url.is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: r.title.unwrap_or_else(|| "Untitled".to_string()),
                url,
                snippet: r.content.unwrap_or_default(),
            })
        })
        .collect())
}

async fn searxng_search(
    instance_url: &str,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, String> {
    let base = instance_url.trim_end_matches('/');
    let url = if base.ends_with("/search") {
        base.to_string()
    } else {
        format!("{base}/search")
    };

    let response = reqwest::Client::new()
        .get(&url)
        .query(&[
            ("q", query),
            ("format", "json"),
            ("categories", "general"),
        ])
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("SearXNG request failed: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("SearXNG search failed ({status}): {text}"));
    }

    #[derive(Deserialize)]
    struct SearXngResponse {
        results: Option<Vec<SearXngResult>>,
    }
    #[derive(Deserialize)]
    struct SearXngResult {
        title: Option<String>,
        url: Option<String>,
        content: Option<String>,
    }

    let data: SearXngResponse = response
        .json()
        .await
        .map_err(|e| format!("SearXNG response parse error: {e}"))?;

    Ok(data
        .results
        .unwrap_or_default()
        .into_iter()
        .take(max_results)
        .filter_map(|r| {
            let url = r.url?;
            if url.is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: r.title.unwrap_or_else(|| "Untitled".to_string()),
                url,
                snippet: r.content.unwrap_or_default(),
            })
        })
        .collect())
}
