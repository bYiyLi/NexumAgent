//go:build unix

package updater

import (
	"os"
	"strconv"
	"syscall"
)

func artifactCacheLocation() (temp, identity string, err error) {
	return os.TempDir(), strconv.Itoa(os.Geteuid()), nil
}

func makePrivateCacheDir(parent *os.Root, name, _ string) error {
	return parent.Mkdir(name, 0700)
}

func openCacheFile(dir *os.Root, name string) (*os.File, error) {
	return dir.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

func createCacheFile(dir *os.Root, name, _ string) (*os.File, error) {
	return dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
}

func isPrivateCacheEntry(_ *os.File, info os.FileInfo, identity string, directory bool) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || strconv.FormatUint(uint64(stat.Uid), 10) != identity {
		return false
	}
	if directory {
		return info.IsDir() && info.Mode().Perm() == 0700
	}
	return info.Mode().IsRegular() && info.Mode().Perm() == 0600 && stat.Nlink == 1
}
