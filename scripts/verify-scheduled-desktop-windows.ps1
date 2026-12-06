param(
    [Parameter(Mandatory)] [ValidateSet('desktop','window','close','state','notification','tray','home-enter','home-confirm')] [string] $Action,
    [int] $AppPid,
    [long] $Handle,
    [string] $Product,
    [string] $Identifier,
    [string] $Prompt
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ScheduledDesktopWindows {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extraInfo);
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

function Get-TrayWindows([uint32] $ShellPid) {
    foreach ($kind in 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'NotifyIconOverflowWindow', 'TopLevelWindowForOverflowXamlIsland') {
        $window = [IntPtr]::Zero
        while ($true) {
            $window = [ScheduledDesktopWindows]::FindWindowEx([IntPtr]::Zero, $window, $kind, [NullString]::Value)
            if ($window -eq [IntPtr]::Zero) { break }
            [uint32] $owner = 0
            [void] [ScheduledDesktopWindows]::GetWindowThreadProcessId($window, [ref] $owner)
            if ($owner -eq $ShellPid -and [ScheduledDesktopWindows]::IsWindowVisible($window)) {
                [pscustomobject] @{ Handle = $window; Kind = $kind; Overflow = $kind -notlike 'Shell_*' }
            }
        }
    }
}

function Test-TrayAncestry($Element) {
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $node = $Element
    for ($depth = 0; $null -ne $node -and $depth -lt 16; $depth++) {
        $info = $node.Current
        if ($info.ClassName -match '^(TrayNotifyWnd$|SystemTray\.)' -or
            $info.AutomationId -match '^(SystemTrayFrame|NotifyIconStack|NotificationAreaIcons)$' -or
            $info.Name -eq 'Notification Area') { return $true }
        $node = $walker.GetParent($node)
    }
    return $false
}

function Get-TrayButtons($Surface) {
    $element = [System.Windows.Automation.AutomationElement]::FromHandle($Surface.Handle)
    $button = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $element.FindAll([System.Windows.Automation.TreeScope]::Descendants, $button)
}

function Get-ClickableTrayPoint($Surface, $Element) {
    $info = $Element.Current
    if ($info.IsOffscreen -or -not $info.IsEnabled) { return }
    $rect = $info.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) { return }
    $point = New-Object 'ScheduledDesktopWindows+Point'
    $point.X = [int] [Math]::Floor($rect.X + $rect.Width / 2)
    $point.Y = [int] [Math]::Floor($rect.Y + $rect.Height / 2)
    # A hidden, cloaked or occluded accessible element can still report bounds.
    # Click only when native hit testing confirms the point is on this shell surface.
    $hit = [ScheduledDesktopWindows]::WindowFromPoint($point)
    if ([ScheduledDesktopWindows]::GetAncestor($hit, 2) -eq $Surface.Handle) { return $point }
}

function Click-TrayPoint($Point) {
    if (-not [ScheduledDesktopWindows]::SetCursorPos($Point.X, $Point.Y)) {
        throw 'The runner could not move the pointer on its input desktop.'
    }
    [ScheduledDesktopWindows]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [ScheduledDesktopWindows]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
}

function Focus-Tray {
    # Windows+B gives keyboard focus to the notification area without reopening the app.
    [ScheduledDesktopWindows]::keybd_event(0x5b, 0, 0, [UIntPtr]::Zero)
    [ScheduledDesktopWindows]::keybd_event(0x42, 0, 0, [UIntPtr]::Zero)
    [ScheduledDesktopWindows]::keybd_event(0x42, 0, 2, [UIntPtr]::Zero)
    [ScheduledDesktopWindows]::keybd_event(0x5b, 0, 2, [UIntPtr]::Zero)
}

# Keep fixture selectors ASCII for inbox PowerShell while allowing the app's three locales.
$homeStartName = '^(?:Start Now|\u9a6c\u4e0a\u5f00\u59cb|\u99ac\u4e0a\u958b\u59cb)$'
$homeEditorName = '^(?:Ask anything|\u6709\u4ec0\u4e48\u53ef\u4ee5\u5e2e\u5230\u4f60|\u6709\u4ec0\u9ebc\u53ef\u4ee5\u5e6b\u5230\u4f60)(?:\u2026|\.\.\.)?$'
$homeCreateName = '^(?:Create and enable|\u521b\u5efa\u5e76\u542f\u7528|\u5efa\u7acb\u4e26\u555f\u7528)$'

function Get-NativeControls($Root, $ControlType) {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
    $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Wait-HomeControl($ControlType, [string] $NamePattern, [string] $Label, [switch] $Composer) {
    $window = [IntPtr] $Handle
    $deadline = [DateTime]::UtcNow.AddSeconds(9)
    $details = 'UI Automation has not produced descendants'
    do {
        if ((Get-WindowState $window) -ne 'visible') { throw "The installed app HWND $Handle is no longer visible or owned by PID $AppPid." }
        try {
            $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
            $candidates = @()
            $namedControls = @()
            $seen = @()
            foreach ($control in (Get-NativeControls $root $ControlType)) {
                $info = $control.Current
                if ($seen.Count -lt 12) { $seen += "'$($info.Name)' [$($info.ClassName)|enabled=$($info.IsEnabled)|offscreen=$($info.IsOffscreen)]" }
                if (-not $info.IsEnabled -or $info.IsOffscreen -or ($Composer -and -not $info.IsKeyboardFocusable)) { continue }
                $candidates += $control
                if ($info.Name -match $NamePattern -or ($Composer -and $info.HelpText -match $NamePattern)) { $namedControls += $control }
            }
            if ($namedControls.Count -eq 1) { return $namedControls[0] }
            if ($Composer -and $namedControls.Count -eq 0 -and $candidates.Count -eq 1) {
                # WebView2 may only expose the placeholder as rendered text. Require
                # the Home-only Start Now control before using the sole editable field.
                $homeButtons = @(Get-NativeControls $root ([System.Windows.Automation.ControlType]::Button) | Where-Object {
                    -not $_.Current.IsOffscreen -and $_.Current.Name -match $homeStartName
                })
                if ($homeButtons.Count -eq 1) { return $candidates[0] }
            }
            $details = "matches=$($namedControls.Count), visible enabled=$($candidates.Count): $($seen -join ', ')"
        } catch [System.Windows.Automation.ElementNotAvailableException], [System.Runtime.InteropServices.COMException] {
            $details = $_.Exception.Message
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "No unique $Label on installed app HWND $Handle within the UI Automation deadline. $details"
}

function Assert-ComposerFocus($Editor) {
    $deadline = [DateTime]::UtcNow.AddSeconds(2)
    $expected = $Editor.GetRuntimeId() -join ','
    do {
        if ([ScheduledDesktopWindows]::GetForegroundWindow() -eq [IntPtr] $Handle) {
            $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($null -ne $focused -and ($focused.GetRuntimeId() -join ',') -eq $expected) { return }
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "The installed Home editor did not own focus in HWND $Handle for the requested key input."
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
    'home-enter' {
        if ($Prompt -notmatch '^[a-zA-Z0-9 ,:-]{1,200}$') { throw 'Expected an inert ASCII scheduling fixture prompt.' }
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms
        $editor = Wait-HomeControl ([System.Windows.Automation.ControlType]::Edit) $homeEditorName 'Home text editor' -Composer
        $editor.SetFocus()
        Assert-ComposerFocus $editor
        [System.Windows.Forms.SendKeys]::SendWait('^a')
        [System.Windows.Forms.SendKeys]::SendWait($Prompt)
        $null = Wait-HomeControl ([System.Windows.Automation.ControlType]::Button) $homeCreateName 'enabled Home Create and enable button'
        Assert-ComposerFocus $editor
        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
        $null = Wait-HomeControl ([System.Windows.Automation.ControlType]::Button) $homeCreateName 'enabled Home Create and enable button after Enter'
    }
    'home-confirm' {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
        $button = Wait-HomeControl ([System.Windows.Automation.ControlType]::Button) $homeCreateName 'enabled Home Create and enable button'
        $pattern = $null
        if (-not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref] $pattern)) {
            throw 'The installed Home Create and enable button does not expose the native Invoke pattern.'
        }
        $pattern.Invoke()
    }
    'tray' {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
        [uint32] $shellPid = 0
        [void] [ScheduledDesktopWindows]::GetWindowThreadProcessId([ScheduledDesktopWindows]::GetShellWindow(), [ref] $shellPid)
        if ($shellPid -eq 0) { throw 'The runner has no accessible Explorer shell for its tray.' }
        $deadline = [DateTime]::UtcNow.AddSeconds(18)
        $lastChevronClick = [DateTime]::MinValue
        $windowDetails = @()
        $lastError = 'none'
        Focus-Tray
        do {
            $surfaces = @(Get-TrayWindows $shellPid)
            $windowDetails = @()
            $chevron = $null
            foreach ($surface in $surfaces) {
                $seen = @()
                try {
                    foreach ($button in (Get-TrayButtons $surface)) {
                        $info = $button.Current
                        $name = $info.Name
                        $id = $info.AutomationId
                        if ($seen.Count -lt 30) { $seen += "'$name' [$($info.ClassName)|$id|offscreen=$($info.IsOffscreen)]" }
                        if ($name -eq $Product -and ($surface.Overflow -or (Test-TrayAncestry $button))) {
                            $point = Get-ClickableTrayPoint $surface $button
                            if ($null -ne $point) {
                                Click-TrayPoint $point
                                "Clicked '$name' in $($surface.Kind) HWND $($surface.Handle)"
                                return
                            }
                        }
                        if (-not $surface.Overflow -and $null -eq $chevron -and
                            ($name -match '^(Show )?Hidden Icons?\b|^Notification\s*Chevron$' -or
                             $id -match '^(SystemTrayIconOverflowButton|NotificationChevron)$')) {
                            $chevron = Get-ClickableTrayPoint $surface $button
                        }
                    }
                } catch [System.Windows.Automation.ElementNotAvailableException], [System.Runtime.InteropServices.COMException] {
                    $lastError = $_.Exception.Message
                }
                $windowDetails += "$($surface.Kind) HWND $($surface.Handle): $($seen -join ', ')"
            }
            $overflowOpen = @($surfaces | Where-Object Overflow).Count -gt 0
            if ($null -ne $chevron -and -not $overflowOpen -and ([DateTime]::UtcNow - $lastChevronClick).TotalSeconds -ge 3) {
                Click-TrayPoint $chevron
                $lastChevronClick = [DateTime]::UtcNow
            }
            Start-Sleep -Milliseconds 300
        } while ([DateTime]::UtcNow -lt $deadline)
        throw "The installed $Product tray icon was not clickable. Windows $([Environment]::OSVersion.Version); Explorer PID $shellPid; last UIA error: $lastError; shell windows: $($windowDetails -join '; ')"
    }
}
