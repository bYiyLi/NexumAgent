//go:build !unix && !windows

package updater

import "os"

func artifactCacheLocation() (temp, identity string, err error) {
	return "", "", os.ErrInvalid
}

func makePrivateCacheDir(*os.Root, string, string) error           { return os.ErrInvalid }
func isPrivateCacheEntry(*os.File, os.FileInfo, string, bool) bool { return false }
func openCacheFile(*os.Root, string) (*os.File, error)             { return nil, os.ErrInvalid }
func createCacheFile(*os.Root, string, string) (*os.File, error)   { return nil, os.ErrInvalid }
