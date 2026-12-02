param(
    [Parameter(Mandatory = $true)][string]$StatePath,
    [Parameter(Mandatory = $true)][string]$CommandPath,
    [switch]$Headed
)

$ErrorActionPreference = 'Stop'
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') {
    throw 'Run this fixture with powershell.exe -STA.'
}
if (-not [IO.Path]::IsPathRooted($StatePath) -or -not [IO.Path]::IsPathRooted($CommandPath)) {
    throw 'Fixture state and command paths must be absolute.'
}
if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($StatePath))) {
    throw 'Create the isolated fixture directory before starting the fixture.'
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Specialized;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class FixtureWindow : Form
{
    public bool Headed { get; set; }
    protected override bool ShowWithoutActivation { get { return !Headed; } }
}

public static class FixtureForeground
{
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    public static uint ForegroundProcessId()
    {
        uint processId;
        GetWindowThreadProcessId(GetForegroundWindow(), out processId);
        return processId;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetForegroundWindow(IntPtr window);
}

public static class FixtureClipboard
{
    private static DataObject saved;

    public static void Backup()
    {
        IDataObject current = Clipboard.GetDataObject();
        DataObject copy = new DataObject();
        if (current != null)
        {
            foreach (string format in current.GetFormats(false))
            {
                object value = current.GetData(format, false);
                if (value == null) continue;
                object clone;
                if (value is string) clone = value;
                else if (value is byte[]) clone = ((byte[])value).Clone();
                else if (value is string[]) clone = ((string[])value).Clone();
                else if (value is MemoryStream) clone = new MemoryStream(((MemoryStream)value).ToArray());
                else if (value is Image) clone = ((Image)value).Clone();
                else if (value is StringCollection)
                {
                    StringCollection strings = new StringCollection();
                    foreach (string item in (StringCollection)value) strings.Add(item);
                    clone = strings;
                }
                else throw new InvalidOperationException("Clipboard contains an unsupported preservation format.");
                copy.SetData(format, false, clone);
            }
        }
        saved = copy;
    }

    public static void Restore()
    {
        if (saved == null) throw new InvalidOperationException("No complete clipboard backup exists.");
        Clipboard.SetDataObject(saved, true);
        saved = null;
    }
}
'@ -ReferencedAssemblies System.Windows.Forms, System.Drawing

[Windows.Forms.Application]::EnableVisualStyles()
$script:originalForeground = [FixtureForeground]::GetForegroundWindow()
$script:state = [ordered]@{
    version = 1
    pid = $PID
    windowTitle = 'Nexum Desktop Fixture'
    ready = $false
    sequence = 0
    clickCount = 0
    contextActionCount = 0
    doubleClickCount = 0
    tripleClickCount = 0
    lastCommandId = $null
    error = $null
    clipboardBackupComplete = $false
    notificationRequested = $false
    keyEvents = @()
    mouseEvents = @()
}
$script:lastCommandId = $null
$script:mouseClickTimes = @()
$script:lastMouseButton = $null

$form = New-Object FixtureWindow
$form.Headed = [bool]$Headed
$form.Text = $script:state.windowTitle
$form.Name = 'fixture-window'
$form.AccessibleName = $script:state.windowTitle
$form.StartPosition = [Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object Drawing.Point(120, 120)
$form.ClientSize = New-Object Drawing.Size(720, 600)
$form.MinimumSize = New-Object Drawing.Size(600, 500)
$form.KeyPreview = $true

$layout = New-Object Windows.Forms.TableLayoutPanel
$layout.Dock = [Windows.Forms.DockStyle]::Fill
$layout.ColumnCount = 2
$layout.RowCount = 7
$layout.Padding = New-Object Windows.Forms.Padding(16)
[void]$layout.ColumnStyles.Add((New-Object Windows.Forms.ColumnStyle([Windows.Forms.SizeType]::Percent, 50)))
[void]$layout.ColumnStyles.Add((New-Object Windows.Forms.ColumnStyle([Windows.Forms.SizeType]::Percent, 50)))
foreach ($height in @(38, 38, 38, 105, 105, 160, 48)) {
    [void]$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle([Windows.Forms.SizeType]::Absolute, $height)))
}
$form.Controls.Add($layout)

$button = New-Object Windows.Forms.Button
$button.Name = 'fixture-action'
$button.AccessibleName = 'Run fixture action'
$button.Text = 'Run fixture action'
$button.Dock = [Windows.Forms.DockStyle]::Fill
$layout.Controls.Add($button, 0, 0)

$statusLabel = New-Object Windows.Forms.Label
$statusLabel.Name = 'fixture-status'
$statusLabel.AccessibleName = 'Fixture status'
$statusLabel.Text = 'Fixture ready'
$statusLabel.Dock = [Windows.Forms.DockStyle]::Fill
$statusLabel.TextAlign = [Drawing.ContentAlignment]::MiddleLeft
$layout.Controls.Add($statusLabel, 1, 0)

$text = New-Object Windows.Forms.TextBox
$text.Name = 'fixture-text'
$text.AccessibleName = 'Fixture text'
$text.Text = 'Initial fixture text'
$text.Dock = [Windows.Forms.DockStyle]::Fill
$layout.Controls.Add($text, 0, 1)

$checkbox = New-Object Windows.Forms.CheckBox
$checkbox.Name = 'fixture-checkbox'
$checkbox.AccessibleName = 'Fixture checkbox'
$checkbox.Text = 'Fixture checkbox'
$checkbox.Dock = [Windows.Forms.DockStyle]::Fill
$layout.Controls.Add($checkbox, 1, 1)

$choice = New-Object Windows.Forms.ComboBox
$choice.Name = 'fixture-choice'
$choice.AccessibleName = 'Fixture choice'
$choice.DropDownStyle = [Windows.Forms.ComboBoxStyle]::DropDownList
$choice.Dock = [Windows.Forms.DockStyle]::Fill
$choice.Items.AddRange(@('Alpha', 'Beta', 'Gamma'))
$choice.SelectedIndex = 0
$layout.Controls.Add($choice, 0, 2)

$tree = New-Object Windows.Forms.TreeView
$tree.Name = 'fixture-tree'
$tree.AccessibleName = 'Fixture tree'
$tree.Dock = [Windows.Forms.DockStyle]::Fill
$branch = $tree.Nodes.Add('fixture-branch', 'Fixture branch')
[void]$branch.Nodes.Add('fixture-leaf', 'Fixture leaf')
$layout.Controls.Add($tree, 0, 3)

$list = New-Object Windows.Forms.ListBox
$list.Name = 'fixture-list'
$list.AccessibleName = 'Fixture scroll list'
$list.Dock = [Windows.Forms.DockStyle]::Fill
1..80 | ForEach-Object { [void]$list.Items.Add(('Fixture item {0:D2}' -f $_)) }
$list.SelectedIndex = 0
$layout.Controls.Add($list, 1, 3)
$layout.SetRowSpan($list, 2)

$editor = New-Object Windows.Forms.RichTextBox
$editor.Name = 'fixture-editor'
$editor.AccessibleName = 'Fixture editor'
$editor.Dock = [Windows.Forms.DockStyle]::Fill
$editor.Text = "Fixture editor first line`nFixture editor second line`nFixture editor third line"
$layout.Controls.Add($editor, 0, 4)

$pointer = New-Object Windows.Forms.Panel
$pointer.Name = 'fixture-pointer'
$pointer.AccessibleName = 'Fixture pointer area'
$pointer.AccessibleRole = [Windows.Forms.AccessibleRole]::Pane
$pointer.BackColor = [Drawing.Color]::LightSteelBlue
$pointer.BorderStyle = [Windows.Forms.BorderStyle]::FixedSingle
$pointer.Dock = [Windows.Forms.DockStyle]::Fill
$pointer.TabStop = $true
$layout.Controls.Add($pointer, 0, 5)
$layout.SetColumnSpan($pointer, 2)

$pointerLabel = New-Object Windows.Forms.Label
$pointerLabel.Text = 'Fixture pointer area'
$pointerLabel.AutoSize = $true
$pointerLabel.Location = New-Object Drawing.Point(12, 12)
$pointer.Controls.Add($pointerLabel)

$contextMenu = New-Object Windows.Forms.ContextMenuStrip
$contextAction = $contextMenu.Items.Add('Fixture context action')
$button.ContextMenuStrip = $contextMenu
$pointer.ContextMenuStrip = $contextMenu
$contextAction.Add_Click({ $script:state.contextActionCount++ })

$notification = New-Object Windows.Forms.NotifyIcon
$notification.Icon = [Drawing.SystemIcons]::Application
$notification.Text = 'Nexum Desktop Fixture'
$notification.BalloonTipTitle = 'Nexum Desktop Fixture'
$notification.BalloonTipText = 'Fixture notification'
$notification.Add_BalloonTipClicked({ $script:state.notificationClicked = $true })

function Write-FixtureState {
    $script:state.sequence++
    $script:state.text = $text.Text
    $script:state.checked = $checkbox.Checked
    $script:state.selected = [string]$choice.SelectedItem
    $script:state.expanded = $branch.IsExpanded
    $script:state.selectedItem = [string]$list.SelectedItem
    $script:state.topIndex = $list.TopIndex
    $script:state.editorText = $editor.Text
    $script:state.selectedText = $editor.SelectedText
    $script:state.selectionStart = $editor.SelectionStart
    $script:state.selectionLength = $editor.SelectionLength
    $script:state.width = $form.Width
    $script:state.height = $form.Height
    $script:state.x = $form.Left
    $script:state.y = $form.Top
    $script:state.windowState = ([string]$form.WindowState).ToLowerInvariant()
    $script:state.shiftHeld = ([Windows.Forms.Control]::ModifierKeys -band [Windows.Forms.Keys]::Shift) -ne 0
    $script:state.leftMouseHeld = ([Windows.Forms.Control]::MouseButtons -band [Windows.Forms.MouseButtons]::Left) -ne 0
    $script:state.frontmostPid = [FixtureForeground]::ForegroundProcessId()
    $script:state.physicalPointer = @{ x = [Windows.Forms.Cursor]::Position.X; y = [Windows.Forms.Cursor]::Position.Y }
    $script:state.focused = $form.ContainsFocus
    $script:state.status = $statusLabel.Text
    $point = $pointer.PointToScreen((New-Object Drawing.Point(0, 0)))
    $script:state.pointerBounds = @{ x = $point.X; y = $point.Y; width = $pointer.Width; height = $pointer.Height }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($script:state | ConvertTo-Json -Depth 8 -Compress))
    $temporary = $StatePath + '.tmp'
    [IO.File]::WriteAllBytes($temporary, $bytes)
    if ([IO.File]::Exists($StatePath)) {
        [IO.File]::Replace($temporary, $StatePath, $null)
    } else {
        [IO.File]::Move($temporary, $StatePath)
    }
}

function Reset-Fixture {
    $text.Text = 'Initial fixture text'
    $checkbox.Checked = $false
    $choice.SelectedIndex = 0
    $branch.Collapse()
    $list.SelectedIndex = 0
    $list.TopIndex = 0
    $editor.Text = "Fixture editor first line`nFixture editor second line`nFixture editor third line"
    $editor.Select(0, 0)
    $statusLabel.Text = 'Fixture ready'
    $script:state.clickCount = 0
    $script:state.contextActionCount = 0
    $script:state.doubleClickCount = 0
    $script:state.tripleClickCount = 0
    $script:state.keyEvents = @()
    $script:state.mouseEvents = @()
    $script:mouseClickTimes = @()
}

$button.Add_Click({
    $script:state.clickCount++
    $statusLabel.Text = 'Fixture action verified'
})
$form.Add_KeyDown({
    param($sender, $event)
    $script:state.keyEvents = @($script:state.keyEvents | Select-Object -Last 63) + @(@{
        type = 'down'; key = [string]$event.KeyCode; modifiers = [string]$event.Modifiers
    })
})
$form.Add_KeyUp({
    param($sender, $event)
    $script:state.keyEvents = @($script:state.keyEvents | Select-Object -Last 63) + @(@{
        type = 'up'; key = [string]$event.KeyCode; modifiers = [string]$event.Modifiers
    })
})
$pointer.Add_MouseDown({
    param($sender, $event)
    $pointer.Focus()
    $now = [Environment]::TickCount
    if ($script:lastMouseButton -ne [string]$event.Button) { $script:mouseClickTimes = @() }
    $script:lastMouseButton = [string]$event.Button
    $script:mouseClickTimes = @($script:mouseClickTimes | Where-Object {
        ($now - $_) -ge 0 -and ($now - $_) -le [Windows.Forms.SystemInformation]::DoubleClickTime
    }) + @($now)
    if ($script:mouseClickTimes.Count -eq 2) { $script:state.doubleClickCount++ }
    if ($script:mouseClickTimes.Count -eq 3) { $script:state.tripleClickCount++ }
    $script:state.mouseEvents = @($script:state.mouseEvents | Select-Object -Last 63) + @(@{
        type = 'down'; button = [string]$event.Button; x = $event.X; y = $event.Y
    })
})
$pointer.Add_MouseUp({
    param($sender, $event)
    $script:state.mouseEvents = @($script:state.mouseEvents | Select-Object -Last 63) + @(@{
        type = 'up'; button = [string]$event.Button; x = $event.X; y = $event.Y
    })
})
$pointer.Add_MouseMove({
    param($sender, $event)
    $script:state.lastPointer = @{ x = $event.X; y = $event.Y }
    if ($event.Button -ne [Windows.Forms.MouseButtons]::None) {
        $script:state.mouseEvents = @($script:state.mouseEvents | Select-Object -Last 63) + @(@{
            type = 'drag'; button = [string]$event.Button; x = $event.X; y = $event.Y
        })
    }
})
$pointer.Add_MouseWheel({
    param($sender, $event)
    $script:state.lastWheelDelta = $event.Delta
    $script:state.mouseEvents = @($script:state.mouseEvents | Select-Object -Last 63) + @(@{
        type = 'wheel'; delta = $event.Delta; x = $event.X; y = $event.Y
    })
})

$timer = New-Object Windows.Forms.Timer
$timer.Interval = 100
$timer.Add_Tick({
    try {
        if ([IO.File]::Exists($CommandPath)) {
            $command = [IO.File]::ReadAllText($CommandPath) | ConvertFrom-Json
            if ($null -ne $command.id -and [string]$command.id -ne $script:lastCommandId) {
                $script:lastCommandId = [string]$command.id
                $script:state.error = $null
                switch ([string]$command.action) {
                    'query' { }
                    'reset' { Reset-Fixture }
                    'clipboardBackup' {
                        [FixtureClipboard]::Backup()
                        $script:state.clipboardBackupComplete = $true
                    }
                    'clipboardRestore' {
                        [FixtureClipboard]::Restore()
                        $script:state.clipboardBackupComplete = $false
                    }
                    'notify' {
                        $notification.Visible = $true
                        $notification.ShowBalloonTip(5000)
                        $script:state.notificationRequested = $true
                    }
                    'close' { $form.Close() }
                    default { throw 'Unknown fixture control command.' }
                }
                $script:state.lastCommandId = $script:lastCommandId
            }
        }
    } catch {
        $script:state.error = $_.Exception.Message
        $script:state.lastCommandId = $script:lastCommandId
    }
    if (-not $form.IsDisposed) { Write-FixtureState }
})
$form.Add_Shown({
    $script:state.ready = $true
    Write-FixtureState
    $timer.Start()
})
$form.Add_FormClosing({
    if ($script:state.clipboardBackupComplete) {
        try {
            [FixtureClipboard]::Restore()
            $script:state.clipboardBackupComplete = $false
        } catch {
            $script:state.error = 'Clipboard restoration failed.'
        }
    }
    $script:state.ready = $false
    Write-FixtureState
})

try {
    [Windows.Forms.Application]::Run($form)
} finally {
    $timer.Stop()
    $timer.Dispose()
    $notification.Visible = $false
    $notification.Dispose()
    $contextMenu.Dispose()
    $form.Dispose()
    if ([FixtureForeground]::ForegroundProcessId() -eq $PID -and $script:originalForeground -ne [IntPtr]::Zero -and [FixtureForeground]::IsWindow($script:originalForeground)) {
        [void][FixtureForeground]::SetForegroundWindow($script:originalForeground)
    }
}
