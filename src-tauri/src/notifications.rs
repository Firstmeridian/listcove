use anyhow::Result;

#[cfg(windows)]
const WINDOWS_APP_ID: &str = "org.listcove.desktop";

#[cfg(windows)]
fn register_windows_notifier(notifier: &windows::UI::Notifications::ToastNotifier) -> Result<()> {
    use windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::{DateTime, IReference, PropertyValue},
        UI::Notifications::{ToastNotification, ToastNotificationManager},
        core::{HSTRING, Interface},
    };
    // Unpackaged Win32 notifiers may return ERROR_NOT_FOUND for Setting until
    // their first Show. The CommunityToolkit preregisters with a suppressed,
    // short-lived toast and removes only its own tag before reading Setting.
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(r#"<toast><visual><binding template="ToastGeneric"><text>ListCove</text></binding></visual><audio silent="true"/></toast>"#))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    let group = HSTRING::from("setup");
    let tag = HSTRING::from("registration");
    toast.SetTag(&tag)?;
    toast.SetGroup(&group)?;
    toast.SetSuppressPopup(true)?;
    // WinRT uses 100 ns ticks since 1601-01-01 UTC.
    let expiry = DateTime {
        UniversalTime: (chrono::Utc::now().timestamp_millis() + 15_000 + 11_644_473_600_000)
            * 10_000,
    };
    let expiry: IReference<DateTime> = PropertyValue::CreateDateTime(expiry)?.cast()?;
    toast.SetExpirationTime(&expiry)?;
    notifier.Show(&toast)?;
    ToastNotificationManager::History()?.RemoveGroupedTagWithId(
        &tag,
        &group,
        &HSTRING::from(WINDOWS_APP_ID),
    )?;
    Ok(())
}

#[cfg(windows)]
fn windows_permission(register: bool) -> Result<&'static str> {
    use anyhow::Context;
    use std::sync::Mutex;
    use windows::{
        UI::Notifications::{NotificationSetting, ToastNotificationManager},
        core::HSTRING,
    };
    static REGISTRATION: Mutex<()> = Mutex::new(());
    const NOT_FOUND: i32 = 0x80070490u32 as i32;
    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(WINDOWS_APP_ID))
            .context("CreateToastNotifierWithId(org.listcove.desktop)")?;
    let setting = match notifier.Setting() {
        Err(e) if e.code().0 == NOT_FOUND => {
            if !register {
                return Ok("not-registered");
            }
            let _guard = REGISTRATION
                .lock()
                .map_err(|_| anyhow::anyhow!("notification registration lock unavailable"))?;
            match notifier.Setting() {
                Err(e) if e.code().0 == NOT_FOUND => {
                    register_windows_notifier(&notifier)
                        .context("register ListCove for Windows notifications")?;
                    notifier.Setting()
                }
                current => current,
            }
        }
        current => current,
    }
    .context("ToastNotifier.Setting")?;
    Ok(match setting {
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
        windows_permission(false).unwrap_or("unavailable")
    }
}
pub fn authorize() -> Result<()> {
    #[cfg(windows)]
    {
        let state = windows_permission(true)?;
        anyhow::ensure!(
            state == "authorized",
            "Windows notification setting: {state}"
        );
    }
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
            let permission = windows_permission(true)?;
            anyhow::ensure!(
                permission == "authorized",
                "Windows notification setting: {permission}"
            );
        }
        let mut notice = notify_rust::Notification::new();
        notice.summary("ListCove").body(&body);
        #[cfg(windows)]
        notice.app_id(WINDOWS_APP_ID);
        #[cfg(target_os = "linux")]
        notice.appname("ListCove");
        notice.show()?;
    }
    Ok(())
}
