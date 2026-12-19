use serde_json::{Value, json};
use tauri::{AppHandle, PackageInfo};

const BUILD: &str = env!("LISTCOVE_REVISION");

pub fn version_line(package: &PackageInfo) -> String {
    format!(
        "{} {} ({})",
        package.name,
        package.version,
        if BUILD.is_empty() { "unknown" } else { BUILD }
    )
}

#[tauri::command]
pub fn build_info(app: AppHandle) -> Value {
    json!({
        "version": app.package_info().version.to_string(),
        "build": (!BUILD.is_empty()).then_some(BUILD),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
    })
}

#[cfg(target_os = "macos")]
pub fn install_menu(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    use tauri::{
        Emitter, Listener, Manager,
        menu::{Menu, MenuItem},
    };
    const ABOUT: &str = "about-listcove";
    builder
        .menu(|app| {
            // Tauri 2.13 puts its stock About panel first in the application menu.
            // Keep the native Services, Hide, Quit, editing and window shortcuts.
            let menu = Menu::default(app)?;
            let items = menu.items()?;
            let application = items
                .first()
                .and_then(|i| i.as_submenu())
                .ok_or_else(|| std::io::Error::other("Missing macOS application menu"))?;
            let about = MenuItem::with_id(app, ABOUT, "About ListCove", true, None::<&str>)?;
            application.remove_at(0)?;
            application.prepend(&about)?;
            app.listen("about-language", move |event| {
                let title = if event.payload() == r#""zh-CN""# {
                    "关于 ListCove"
                } else {
                    "About ListCove"
                };
                let _ = about.set_text(title);
            });
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == ABOUT
                && let Some(window) = app.get_webview_window("main")
            {
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.emit("show-about", ());
            }
        })
}
