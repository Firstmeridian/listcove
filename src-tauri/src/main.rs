#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]
fn main() {
    if std::env::args_os().nth(1).is_some_and(|a| a == "--mcp") {
        if let Err(e) = listcove_host::directory().and_then(|root| listcove_host::ipc::stdio(&root))
        {
            eprintln!("ListCove MCP: {e:#}");
            std::process::exit(1)
        }
        return;
    }
    listcove::desktop()
        .run(tauri::generate_context!())
        .expect("ListCove desktop host");
}
