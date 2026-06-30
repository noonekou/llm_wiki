use llm_wiki_server::{config::Config, run};

#[tokio::main]
async fn main() {
    let config = Config::from_env().expect("failed to load config");
    if let Err(err) = run(config).await {
        eprintln!("server error: {err}");
        std::process::exit(1);
    }
}
