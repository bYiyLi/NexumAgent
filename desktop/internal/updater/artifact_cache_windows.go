package updater

import (
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

func artifactCacheLocation() (temp, identity string, err error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	for size := uint32(windows.MAX_PATH); ; {
		buffer := make([]uint16, size)
		n, err := windows.GetTempPath(size, &buffer[0])
		if err != nil {
			return "", "", err
		}
		if n < size {
			return windows.UTF16ToString(buffer[:n]), user.User.Sid.String(), nil
		}
		size = n + 1
	}
}

func makePrivateCacheDir(parent *os.Root, name, identity string) error {
	handle, err := createWindowsCacheEntry(parent, name, identity, "OICI", windows.FILE_DIRECTORY_FILE)
	if err != nil {
		return err
	}
	return windows.CloseHandle(handle)
}

func createCacheFile(parent *os.Root, name, identity string) (*os.File, error) {
	handle, err := createWindowsCacheEntry(parent, name, identity, "", windows.FILE_NON_DIRECTORY_FILE)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(handle), name), nil
}

func createWindowsCacheEntry(parent *os.Root, name, identity, inheritance string, kind uint32) (windows.Handle, error) {
	directory, err := parent.Open(".")
	if err != nil {
		return windows.InvalidHandle, err
	}
	defer directory.Close()
	relativeName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return windows.InvalidHandle, err
	}
	descriptor, err := windows.SecurityDescriptorFromString("O:" + identity + "D:P(A;" + inheritance + ";FA;;;" + identity + ")")
	if err != nil {
		return windows.InvalidHandle, err
	}
	attributes := windows.OBJECT_ATTRIBUTES{
		RootDirectory:      windows.Handle(directory.Fd()),
		ObjectName:         relativeName,
		Attributes:         windows.OBJ_CASE_INSENSITIVE,
		SecurityDescriptor: descriptor,
	}
	attributes.Length = uint32(unsafe.Sizeof(attributes))
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, windows.FILE_GENERIC_READ|windows.FILE_GENERIC_WRITE, &attributes, &windows.IO_STATUS_BLOCK{},
		nil, windows.FILE_ATTRIBUTE_NORMAL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_CREATE, kind|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err == windows.STATUS_OBJECT_NAME_COLLISION {
		return windows.InvalidHandle, os.ErrExist
	}
	return handle, err
}

func openCacheFile(dir *os.Root, name string) (*os.File, error) {
	return dir.Open(name)
}

func isPrivateCacheEntry(f *os.File, _ os.FileInfo, identity string, directory bool) bool {
	handle := windows.Handle(f.Fd())
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		(info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory ||
		(!directory && info.NumberOfLinks != 1) {
		return false
	}
	descriptor, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := descriptor.Owner()
	if err != nil || owner == nil || owner.String() != identity {
		return false
	}
	dacl, _, err := descriptor.DACL()
	if err != nil || dacl == nil || dacl.AceCount == 0 {
		return false
	}
	allowedOwner := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var entry *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(dacl, i, &entry) != nil || entry == nil {
			return false
		}
		if entry.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if entry.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		principal := (*windows.SID)(unsafe.Pointer(&entry.SidStart))
		if principal.Equals(owner) {
			allowedOwner = true
		} else if !principal.IsWellKnown(windows.WinLocalSystemSid) && !principal.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			return false
		}
	}
	runtime.KeepAlive(descriptor)
	return allowedOwner
}
