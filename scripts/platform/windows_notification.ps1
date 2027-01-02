param([switch] $History)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$appId = 'org.listcove.desktop'
if ($History) {
    try {
        $null = [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]
        foreach ($notification in [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($appId)) {
            if ($notification.Content.GetXml().Contains($env:LISTCOVE_TEST_TOAST)) { exit 0 }
        }
        exit 1
    } catch {
        [Console]::Error.WriteLine($_.Exception.GetBaseException().ToString())
        exit 2
    }
}

$identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
function ReadRegistryValue($Path, $Name) {
    $key = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($key) { return $key.GetValue($Name) }
}
$evidence = [ordered]@{
    session_id = [Diagnostics.Process]::GetCurrentProcess().SessionId
    user_interactive = [Environment]::UserInteractive
    administrator = $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    registered_display_name = ReadRegistryValue "HKCU:\Software\Classes\AppUserModelId\$appId" 'DisplayName'
    uac_enabled = ReadRegistryValue 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' 'EnableLUA'
    toast_enabled_preference = ReadRegistryValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' 'ToastEnabled'
    user_no_toast_policy = ReadRegistryValue 'HKCU:\Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications' 'NoToastApplicationNotification'
    computer_no_toast_policy = ReadRegistryValue 'HKLM:\Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications' 'NoToastApplicationNotification'
    shell_sessions = @(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object Id,SessionId)
}
try {
    $evidence.services = @(Get-CimInstance Win32_Service -Filter "Name LIKE 'Wpn%'" | Select-Object Name,State,StartMode)
} catch { $evidence.services_error = $_.Exception.GetBaseException().Message }
try {
    $programs = [Environment]::GetFolderPath('Programs')
    $link = Get-ChildItem -LiteralPath $programs -Recurse -Filter ListCove.lnk | Select-Object -First 1
    if ($link) {
        $shell = New-Object -ComObject Shell.Application
        $evidence.shortcut_app_id = $shell.NameSpace($link.DirectoryName).ParseName($link.Name).ExtendedProperty('System.AppUserModel.ID')
        $evidence.shortcut_target = (New-Object -ComObject WScript.Shell).CreateShortcut($link.FullName).TargetPath
    }
} catch { $evidence.shortcut_error = $_.Exception.GetBaseException().Message }
try {
    $null = [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]
    $evidence.winrt_setting = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Setting.ToString()
} catch { $evidence.winrt_error = $_.Exception.GetBaseException().ToString() }
$evidence | ConvertTo-Json -Depth 4 -Compress
