use std::path::Path;

const MAX_SOURCE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PAGES: usize = 100;

fn extract(path: &Path) -> Option<String> {
    let document = lopdf::Document::load(path).ok()?;
    let pages = document.get_pages();
    if pages.len() > MAX_PAGES {
        return None;
    }

    let mut text = String::new();
    for page in pages.into_keys() {
        let content = document.extract_text(&[page]).ok()?;
        if text.len() + content.len() > MAX_TEXT_BYTES {
            return None;
        }
        text.push_str(&content);
    }
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

pub async fn read_pdf_text(path: &Path) -> Option<String> {
    if tokio::fs::metadata(path).await.ok()?.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || extract(&path))
        .await
        .ok()
        .flatten()
}
