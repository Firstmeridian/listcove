//! Test-only desktop host. Stdin drives a fixed vocabulary of actions in the installed React UI.
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    io::{self, BufRead},
    path::PathBuf,
};
use tauri::{Listener, Manager, webview::PageLoadEvent};

fn main() -> Result<()> {
    let root = PathBuf::from(std::env::var_os("LISTCOVE_WORKSPACE").context("test workspace")?);
    ensure!(
        root.parent().is_some_and(|p| p.join("pair-test").is_file())
            && root.file_name().is_some_and(|s| s == "A" || s == "B"),
        "use the isolated workspace prepared by desktop_pair.py"
    );
    let app = listcove::desktop()
        .on_page_load(|view, event| {
            if view.label() == "main" && event.event() == PageLoadEvent::Finished {
                view.eval(include_str!("desktop_pair.js"))
                    .expect("load pair probe");
            }
        })
        .build(tauri::generate_context!())?;
    app.listen("qc-pair-reply", |event| {
        println!("pair {}", event.payload())
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let result = (|| -> Result<()> {
            for line in io::stdin().lock().lines() {
                let input: Value = serde_json::from_str(&line?)?;
                let view = handle.get_webview_window("main").context("main window")?;
                view.eval(format!("window.qcPairStep({input})"))?;
            }
            Ok(())
        })();
        if let Err(error) = &result {
            eprintln!("pair controller: {error}");
        }
        handle.exit(i32::from(result.is_err()));
    });
    app.run(|_, _| {});
    Ok(())
}
