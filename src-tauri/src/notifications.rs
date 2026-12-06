use anyhow::Result;

#[cfg(windows)]
fn windows_permission() -> Result<&'static str> {
    use anyhow::Context;
    use windows::{
        UI::Notifications::{NotificationSetting, ToastNotificationManager},
        core::HSTRING,
    };
    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from("org.listcove.desktop"))
            .context("CreateToastNotifierWithId(org.listcove.desktop)")?;
    Ok(match notifier.Setting().context("ToastNotifier.Setting")? {
        NotificationSetting::Enabled => "authorized",
        NotificationSetting::DisabledForApplication => "disabled-by-application",
        NotificationSetting::DisabledForUser => "disabled-by-user",
        NotificationSetting::DisabledByGroupPolicy => "disabled-by-policy",
        NotificationSetting::DisabledByManifest => "disabled-by-manifest",
        setting => anyhow::bail!("unknown Windows notification setting {}", setting.0),
    })
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn lc_notification_setup();
    fn lc_notification_permission() -> i32;
    fn lc_notification_authorize() -> i32;
    fn lc_notification_send(body: *const std::ffi::c_char) -> i32;
}

pub fn setup() {
    #[cfg(target_os = "macos")]
    // Called on the GUI thread before the process-owned coordinator starts.
    unsafe {
        lc_notification_setup()
    };
}

pub fn permission() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        // The native adapter waits for UNUserNotificationCenter on this worker thread.
        match unsafe { lc_notification_permission() } {
            0 => "not-determined",
            1 => "denied",
            2 => "authorized",
            3 | 4 => "provisional",
            -2 => "app-bundle-required",
            _ => "unavailable",
        }
    }
    #[cfg(target_os = "linux")]
    {
        if notify_rust::get_server_information().is_ok() {
            "service-available"
        } else {
            "service-unavailable"
        }
    }
    #[cfg(windows)]
    {
        windows_permission().unwrap_or("unavailable")
    }
}
pub fn authorize() -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        if permission() == "not-determined" && unsafe { lc_notification_authorize() } != 1 {
            anyhow::bail!("notification permission was not granted");
        }
        anyhow::ensure!(
            matches!(permission(), "authorized" | "provisional"),
            "check macOS notification settings for the installed ListCove application"
        );
    }
    Ok(())
}
pub fn deliver(titles: &[String]) -> Result<()> {
    let body = if titles.len() == 1 {
        titles[0].clone()
    } else {
        format!(
            "{} · {}",
            titles.len(),
            titles
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join(" · ")
        )
    };
    #[cfg(target_os = "macos")]
    {
        anyhow::ensure!(
            matches!(permission(), "authorized" | "provisional"),
            "notification permission unavailable"
        );
        let c = std::ffi::CString::new(body.replace('\0', " "))?;
        // The native bridge copies the UTF-8 contents before returning.
        anyhow::ensure!(
            unsafe { lc_notification_send(c.as_ptr()) } == 1,
            "system notification request failed"
        );
    }
    #[cfg(not(target_os = "macos"))]
    {
        #[cfg(windows)]
        {
            let permission = windows_permission()?;
            anyhow::ensure!(
                permission == "authorized",
                "Windows notification setting: {permission}"
            );
        }
        let mut notice = notify_rust::Notification::new();
        notice.summary("ListCove").body(&body);
        #[cfg(windows)]
        notice.app_id("org.listcove.desktop");
        #[cfg(target_os = "linux")]
        notice.appname("ListCove");
        notice.show()?;
    }
    Ok(())
}
