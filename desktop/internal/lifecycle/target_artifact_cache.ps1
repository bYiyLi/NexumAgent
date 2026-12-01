param([string]$Action, [string]$Profile, [string]$Stage, [string]$Name, [long]$Size, [string]$Digest)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class NexumTargetArtifactFile
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo
    {
        public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh;
        public uint WriteLow, WriteHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    public static extern bool MoveFileEx(string source, string destination, uint flags);

    public static SafeFileHandle PinDirectory(string path)
    {
        if (path.Length > Path.GetPathRoot(path).Length)
            path = path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        // Read attributes with read/write sharing, but prevent rename/delete.
        SafeFileHandle handle = Open(path, 0x80u, 3u, 0x02200000u);
        FileInfo info;
        if (GetFileInformationByHandle(handle, out info) && (info.Attributes & 0x410u) == 0x10u)
            return handle;
        handle.Dispose();
        throw new IOException("invalid artifact cache directory");
    }

    public static FileStream OpenRegularFile(string path, uint share)
    {
        SafeFileHandle handle = Open(path, 0x80000000u, share, 0x00200000u);
        FileInfo info;
        if (GetFileInformationByHandle(handle, out info) && (info.Attributes & 0x410u) == 0 && info.Links == 1)
            return new FileStream(handle, FileAccess.Read);
        handle.Dispose();
        throw new IOException("invalid artifact cache file");
    }

    private static SafeFileHandle Open(string path, uint access, uint share, uint flags)
    {
        SafeFileHandle handle = CreateFile(path, access, share, IntPtr.Zero, 3u, flags, IntPtr.Zero);
        if (!handle.IsInvalid)
            return handle;
        int error = Marshal.GetLastWin32Error();
        handle.Dispose();
        throw new Win32Exception(error);
    }
}
'@

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetOwner($sid)
$security.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$security.AddAccessRule($rule)

function Assert-PrivateCachePath([string]$Path, [bool]$Directory) {
    $item = Get-Item -Force -LiteralPath $Path
    if ($item.PSIsContainer -ne $Directory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'invalid artifact cache entry'
    }
    # Read the owner and DACL without loading a PowerShell security module.
    $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
    if ($Directory) {
        $acl = [IO.Directory]::GetAccessControl($Path, $sections)
    } else {
        $acl = [IO.File]::GetAccessControl($Path, $sections)
    }
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) {
        throw 'invalid artifact cache owner'
    }
    $ownerAllowed = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        if ($rule.IdentityReference.Value -notin $trusted) {
            throw 'artifact cache entry is shared'
        }
        if ($rule.IdentityReference.Value -eq $sid.Value) { $ownerAllowed = $true }
    }
    if (!$ownerAllowed) { throw 'artifact cache owner lacks an access rule' }
}

$pins = [Collections.Generic.List[IDisposable]]::new()
try {
    $temp = [IO.Path]::GetTempPath()
    $pins.Add([NexumTargetArtifactFile]::PinDirectory($temp))
    $root = Join-Path $temp ('nexum-artifacts-' + $sid.Value)
    $slotDirectory = Join-Path $root $Profile
    foreach ($directory in @($root, $slotDirectory)) {
        if ($Action -eq 'publish' -and !(Test-Path -LiteralPath $directory)) {
            $null = [IO.Directory]::CreateDirectory($directory, $security)
        }
        $pins.Add([NexumTargetArtifactFile]::PinDirectory($directory))
        Assert-PrivateCachePath $directory $true
    }
    $slot = Join-Path $slotDirectory $Name
    $source = $Stage
    $destination = Join-Path $slotDirectory ('.download-' + [Guid]::NewGuid().ToString('N'))
    if ($Action -eq 'restore') {
        Assert-PrivateCachePath $slot $false
        $source = $slot
        $destination = $Stage
    }

    $created = $false
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $inputFile = [NexumTargetArtifactFile]::OpenRegularFile($source, 1)
        try {
            if ($inputFile.Length -ne $Size) {
                throw 'invalid artifact cache source'
            }
            $output = [IO.File]::Open($destination, 'CreateNew', 'Write', 'None')
            $created = $true
            try {
                $buffer = New-Object byte[] 65536
                $remaining = $Size
                while ($remaining -gt 0) {
                    $count = $inputFile.Read($buffer, 0, [int][Math]::Min($remaining, [long]$buffer.Length))
                    if (!$count) { throw 'incomplete artifact cache source' }
                    $output.Write($buffer, 0, $count)
                    $null = $sha.TransformBlock($buffer, 0, $count, $buffer, 0)
                    $remaining -= $count
                }
                $null = $sha.TransformFinalBlock([byte[]]@(), 0, 0)
                $actual = ([BitConverter]::ToString($sha.Hash)).Replace('-', '')
                if ($inputFile.ReadByte() -ne -1 -or $actual -ne $Digest) {
                    throw 'artifact cache verification failed'
                }
            } finally { $output.Dispose() }
        } finally { $inputFile.Dispose() }

        if ($Action -eq 'publish') {
            if (Test-Path -LiteralPath $slot) {
                Assert-PrivateCachePath $slot $false
                $existing = [NexumTargetArtifactFile]::OpenRegularFile($slot, 7)
                $existing.Dispose()
            }
            $fileSecurity = New-Object Security.AccessControl.FileSecurity
            $fileSecurity.SetOwner($sid)
            $fileSecurity.SetAccessRuleProtection($true, $false)
            $fileSecurity.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')))
            [IO.File]::SetAccessControl($destination, $fileSecurity)
            # Replace the name within the cache directory, preserving the new file's ACL.
            if (![NexumTargetArtifactFile]::MoveFileEx($destination, $slot, 9)) {
                throw 'artifact cache publication failed'
            }
        }
        $created = $false
        [Console]::WriteLine('nexum_artifact_cached')
    } finally {
        $sha.Dispose()
        if ($created) { [IO.File]::Delete($destination) }
    }
} finally {
    for ($i = $pins.Count - 1; $i -ge 0; $i--) { $pins[$i].Dispose() }
}
