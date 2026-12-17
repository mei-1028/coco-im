use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    match coco_server::run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            // Startup errors are deliberately concise and never echo secrets.
            eprintln!("coco-im-server failed to start: {err}");
            ExitCode::FAILURE
        }
    }
}
