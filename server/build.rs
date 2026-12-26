//! Lists the built web app (`app/dist`) for `src/web.rs` to embed. Without it the server still builds,
//! and serves a page that says the web app isn't in this build. Without the feature `web` it does nothing.

use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var_os("CARGO_FEATURE_WEB").is_none() {
        return;
    }
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app/dist");
    println!("cargo:rerun-if-changed={}", dist.display());
    if !dist.is_dir() {
        // A path that is never there counts as changed at every build. The folder alone wouldn't do:
        // one that comes back with files older than this build (a cache, a copy) looks unchanged.
        println!("cargo:rerun-if-changed={}", dist.join("missing").display());
    }
    let mut files = Vec::new();
    collect(&dist, &dist, &mut files);
    files.sort();
    let mut source = String::from("static FILES: &[(&str, &[u8])] = &[\n");
    for (name, path) in files {
        source.push_str(&format!("    ({name:?}, include_bytes!({:?})),\n", path.display().to_string()));
    }
    source.push_str("];\n");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    std::fs::write(out.join("web.rs"), source).expect("the build folder is writable");
}

fn collect(root: &Path, folder: &Path, files: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        if path.is_dir() {
            collect(root, &path, files);
        } else if let Ok(name) = path.strip_prefix(root) {
            files.push((format!("/{}", name.to_string_lossy().replace('\\', "/")), path));
        }
    }
}
