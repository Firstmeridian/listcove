#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]
fn main() {
    let mode = std::env::args_os().nth(1);
    if mode.as_deref() == Some(std::ffi::OsStr::new("--notification-status")) {
        println!("{}", listcove::notification_permission());
        return;
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--mcp")) {
        if let Err(e) = listcove_host::directory().and_then(|root| listcove_host::ipc::stdio(&root))
        {
            eprintln!("ListCove MCP: {e:#}");
            std::process::exit(1)
        }
        return;
    }
    let context = tauri::generate_context!();
    if mode.as_deref() == Some(std::ffi::OsStr::new("--version")) {
        println!("{}", listcove::version_line(context.package_info()));
        return;
    }
    listcove::desktop()
        .run(context)
        .expect("ListCove desktop host");
}
