use std::{path::Path, process::Command};

// Use this checkout, never the repository surrounding an unpacked source archive.
fn revision() -> Option<String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent()?;
    if !root.join(".git").exists() {
        return None;
    }
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .ok()?;
        output.status.success().then(|| {
            String::from_utf8(output.stdout)
                .ok()
                .map(|s| s.trim().to_owned())
        })?
    };
    // HEAD may be detached. In a worktree it lives outside the common ref store.
    let watch = |name: &str| {
        if let Some(path) = git(&["rev-parse", "--git-path", name]) {
            println!("cargo:rerun-if-changed={}", root.join(path).display());
        }
    };
    watch("HEAD");
    if let Some(branch) = git(&["symbolic-ref", "-q", "HEAD"]) {
        watch(&branch);
    }
    let sha = git(&["rev-parse", "--verify", "HEAD"])?;
    (sha.len() >= 12 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| sha[..12].to_owned())
}

fn main() {
    println!(
        "cargo:rustc-env=LISTCOVE_REVISION={}",
        revision().unwrap_or_default()
    );
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=native/notifications.m");
        cc::Build::new()
            .file("native/notifications.m")
            .flag("-fobjc-arc")
            .compile("lc_notifications");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    tauri_build::build();
}
