param(
    [Parameter(Mandatory)] [ValidateSet('desktop','window','close','state','notification','tray')] [string] $Action,
    [int] $AppPid,
    [long] $Handle,
    [string] $Product,
    [string] $Identifier
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ScheduledDesktopWindows {
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string kind, string title);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extraInfo);
}
'@

function Get-WindowState([IntPtr] $Window) {
    [uint32] $owner = 0
    $thread = [ScheduledDesktopWindows]::GetWindowThreadProcessId($Window, [ref] $owner)
    if ($thread -eq 0 -or $owner -ne $AppPid) { return 'missing' }
    if ([ScheduledDesktopWindows]::IsWindowVisible($Window)) { return 'visible' }
    return 'hidden'
}

function Find-Element([IntPtr] $Root, [string] $Name, [string] $AutomationId = '') {
    if ($Root -eq [IntPtr]::Zero) { return $null }
    $element = [System.Windows.Automation.AutomationElement]::FromHandle($Root)
    $conditions = @()
    if ($Name) {
        $conditions += [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    }
    if ($AutomationId) {
        $conditions += [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $AutomationId)
    }
    foreach ($condition in $conditions) {
        $match = $element.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
        if ($null -ne $match -and -not $match.Current.IsOffscreen) { return $match }
    }
    return $null
}

function Click-Element($Element) {
    $point = $Element.GetClickablePoint()
    if (-not [ScheduledDesktopWindows]::SetCursorPos([int] $point.X, [int] $point.Y)) {
        throw 'The runner could not move the pointer on its input desktop.'
    }
    [ScheduledDesktopWindows]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [ScheduledDesktopWindows]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}

switch ($Action) {
    'desktop' {
        $session = (Get-Process -Id $PID).SessionId
        $desktop = [ScheduledDesktopWindows]::OpenInputDesktop(0, $false, 0x0001)
        if ($desktop -ne [IntPtr]::Zero) { [void] [ScheduledDesktopWindows]::CloseDesktop($desktop) }
        if ($session -eq 0 -or $desktop -eq [IntPtr]::Zero -or [ScheduledDesktopWindows]::GetShellWindow() -eq [IntPtr]::Zero) {
            throw "Hosted runner has no accessible interactive Explorer desktop in session $session."
        }
        "interactive-session:$session"
    }
    'window' {
        $window = (Get-Process -Id $AppPid).MainWindowHandle
        if ($window -ne [IntPtr]::Zero -and (Get-WindowState $window) -eq 'visible') { $window.ToInt64() }
    }
    'state' { Get-WindowState ([IntPtr] $Handle) }
    'close' {
        if ((Get-WindowState ([IntPtr] $Handle)) -ne 'visible') { throw 'The app window is not visible.' }
        if (-not [ScheduledDesktopWindows]::PostMessage([IntPtr] $Handle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
            throw 'Windows refused the app close request.'
        }
    }
    'notification' {
        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
        $toasts = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($Identifier)
        $count = 0
        foreach ($toast in $toasts) {
            $xml = $toast.Content.GetXml()
            # Keep the script ASCII so inbox Windows PowerShell can parse it with any code page.
            if ($xml -match 'A scheduled task completed|\u5b9a\u65f6\u4efb\u52a1\u5df2\u5b8c\u6210|\u5b9a\u6642\u4efb\u52d9\u5df2\u5b8c\u6210') { $count++ }
        }
        $count
    }
    'tray' {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
        $taskbar = [ScheduledDesktopWindows]::FindWindow('Shell_TrayWnd', $null)
        $button = Find-Element $taskbar $Product
        if ($null -eq $button) {
            $overflow = Find-Element $taskbar 'Show hidden icons' 'SystemTrayIconOverflowButton'
            if ($null -ne $overflow) { Click-Element $overflow }
            $deadline = [DateTime]::UtcNow.AddSeconds(5)
            do {
                $flyout = [ScheduledDesktopWindows]::FindWindow('NotifyIconOverflowWindow', $null)
                $button = Find-Element $flyout $Product
                if ($null -eq $button) {
                    $flyout = [ScheduledDesktopWindows]::FindWindow('TopLevelWindowForOverflowXamlIsland', $null)
                    $button = Find-Element $flyout $Product
                }
                if ($null -eq $button) { Start-Sleep -Milliseconds 250 }
            } while ($null -eq $button -and [DateTime]::UtcNow -lt $deadline)
        }
        if ($null -eq $button) { throw "The installed $Product tray icon was not visible in the taskbar or overflow." }
        Click-Element $button
    }
}
