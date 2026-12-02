use sha2::{Digest, Sha256};

const EXCLUDED_BUNDLES: &[&str] = &[
    "com.1password.",
    "com.agilebits.onepassword",
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.bitwarden.",
    "com.lastpass.",
    "com.dashlane.",
    "com.apple.systempreferences",
    "com.apple.systemsettings",
];

const PRIVATE_WINDOW_MARKERS: &[&str] = &["private browsing", "incognito", "inprivate"];

#[cfg(test)]
const SPARSE_A11Y_CHARS: usize = 80;

pub fn is_excluded(app_name: &str, bundle_id: Option<&str>, window_title: &str, extra: &[String]) -> bool {
    if let Some(bundle) = bundle_id {
        let lower = bundle.to_ascii_lowercase();
        if EXCLUDED_BUNDLES.iter().any(|prefix| lower.starts_with(prefix)) {
            return true;
        }
        if extra.iter().any(|e| lower.contains(&e.to_ascii_lowercase())) {
            return true;
        }
    }
    let app_lower = app_name.to_ascii_lowercase();
    if extra.iter().any(|e| app_lower.contains(&e.to_ascii_lowercase())) {
        return true;
    }
    let win_lower = window_title.to_ascii_lowercase();
    PRIVATE_WINDOW_MARKERS.iter().any(|marker| win_lower.contains(marker))
}

pub fn extract_url(tree: &str) -> Option<String> {
    for line in tree.lines() {
        if let Some(rest) = line.split("url \"").nth(1) {
            if let Some(end) = rest.find('"') {
                let candidate = &rest[..end];
                if candidate.starts_with("http://") || candidate.starts_with("https://") {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    None
}

pub fn content_hash(app: &str, window: &str, text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(app.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(window.trim().as_bytes());
    hasher.update(b"\0");
    for word in text.split_whitespace() {
        hasher.update(word.as_bytes());
        hasher.update(b" ");
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
pub fn needs_ocr(a11y_text: &str, image_hash: Option<&str>, last_ocr_hash: Option<&str>) -> bool {
    let Some(current) = image_hash else {
        return false;
    };
    if a11y_text.trim().len() >= SPARSE_A11Y_CHARS {
        return false;
    }
    last_ocr_hash != Some(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_password_managers_and_private_windows() {
        assert!(is_excluded("1Password", Some("com.1password.1password"), "Vault", &[]));
        assert!(is_excluded("Passwords", Some("com.apple.Passwords"), "Passwords", &[]));
        assert!(is_excluded("Google Chrome", Some("com.google.Chrome"), "Docs - Incognito", &[]));
        assert!(is_excluded("Safari", Some("com.apple.Safari"), "Private Browsing — Example", &[]));
        assert!(!is_excluded("Google Chrome", Some("com.google.Chrome"), "Linear", &[]));
        assert!(is_excluded("Slack", Some("com.tinyspeck.slackmacgap"), "DM", &["slack".into()]));
    }

    #[test]
    fn extracts_first_http_url_from_tree() {
        let tree = "[1] Group \"Toolbar\"\n  [2] TextField \"Address\" url \"https://linear.app/ycm/issue/LAB-729\"\n";
        assert_eq!(extract_url(tree).as_deref(), Some("https://linear.app/ycm/issue/LAB-729"));
        assert_eq!(extract_url("[1] StaticText \"hello\""), None);
    }

    #[test]
    fn content_hash_normalizes_whitespace() {
        assert_eq!(content_hash("Code", "main.rs", "fn  main() {\n}"), content_hash("Code", "main.rs", "fn main() { }"));
        assert_ne!(content_hash("Code", "main.rs", "a"), content_hash("Code", "lib.rs", "a"));
    }

    #[test]
    fn ocr_gate_only_runs_on_sparse_changed_frames() {
        assert!(!needs_ocr("x".repeat(100).as_str(), Some("h1"), None));
        assert!(needs_ocr("short", Some("h1"), None));
        assert!(!needs_ocr("short", Some("h1"), Some("h1")));
        assert!(needs_ocr("short", Some("h2"), Some("h1")));
        assert!(!needs_ocr("short", None, None));
    }
}
