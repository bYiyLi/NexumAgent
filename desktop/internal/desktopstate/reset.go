package desktopstate

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

var ErrResetPending = errors.New("desktop data reset requires explicit recovery")

const resetPending = ".data-reset-pending"

var resetNames = []string{"desktop.sqlite", "desktop.sqlite-journal", "desktop.sqlite-wal", "desktop.sqlite-shm"}

// QuarantineDatabase runs only while Bootstrap owns the update lock and has
// closed its store. It moves the database group, not updater trust state,
// live WebView data, logs, native vault entries or any Agent data. The fixed
// pending slot prevents opening a partially moved SQLite group after a crash.
// CanQuarantineDatabase is a read-only hint for Bootstrap. The actual
// operation repeats every check under the updater lock.
func CanQuarantineDatabase(paths Paths, profile Profile) bool {
	expected, err := ResolveAt(filepath.Dir(paths.Root), profile)
	if err != nil || expected != paths || validateResetDirectory(paths.Root) != nil {
		return false
	}
	root, err := os.OpenRoot(paths.Root)
	if err != nil {
		return false
	}
	defer root.Close()
	var slot *os.Root
	if _, err = root.Lstat(resetPending); err == nil {
		if validateResetDirectory(filepath.Join(paths.Root, resetPending)) != nil {
			return false
		}
		slot, err = root.OpenRoot(resetPending)
		if err != nil {
			return false
		}
		defer slot.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return false
	}
	return preflightResetGroup(root, slot, profile) == nil
}
func QuarantineDatabase(paths Paths, profile Profile) (string, error) {
	expected, err := ResolveAt(filepath.Dir(paths.Root), profile)
	if err != nil || expected != paths {
		return "", errors.New("desktop reset profile mismatch")
	}
	if err = validateResetDirectory(paths.Root); err != nil {
		return "", err
	}
	root, err := os.OpenRoot(paths.Root)
	if err != nil {
		return "", err
	}
	defer root.Close()
	original, err := root.Stat(".")
	current, pathErr := os.Lstat(paths.Root)
	if err != nil || pathErr != nil || !os.SameFile(original, current) {
		return "", ErrResetPending
	}
	pendingPath := filepath.Join(paths.Root, resetPending)
	pending, err := root.Lstat(resetPending)
	if errors.Is(err, os.ErrNotExist) {
		// Preflight before creating the recovery slot. A foreign or newer known
		// database is never reset to defeat its schema/version gate.
		if err = preflightResetGroup(root, nil, profile); err != nil {
			return "", err
		}
		if err = root.Mkdir(resetPending, 0700); err != nil {
			return "", err
		}
		pending, err = root.Lstat(resetPending)
	}
	if err != nil || validateResetDirectory(pendingPath) != nil {
		return "", ErrResetPending
	}
	slot, err := root.OpenRoot(resetPending)
	if err != nil {
		return "", err
	}
	defer slot.Close()
	opened, err := slot.Stat(".")
	if err != nil || !os.SameFile(opened, pending) {
		return "", ErrResetPending
	}
	if err = preflightResetGroup(root, slot, profile); err != nil {
		return "", err
	}
	for _, name := range resetNames {
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return "", ErrResetPending
		}
		// No destination replacement. Retain the original bytes even when
		// interruption leaves part of the group in the pending directory.
		if _, err = slot.Lstat(name); !errors.Is(err, os.ErrNotExist) {
			return "", ErrResetPending
		}
		if err = root.Rename(name, filepath.Join(resetPending, name)); err != nil {
			return "", ErrResetPending
		}
		moved, err := slot.Lstat(name)
		if err != nil || !os.SameFile(info, moved) {
			return "", ErrResetPending
		}
	}
	for _, name := range resetNames {
		if _, err = root.Lstat(name); !errors.Is(err, os.ErrNotExist) {
			return "", ErrResetPending
		}
	}
	var nonce [16]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return "", ErrResetPending
	}
	backup := "data-reset-backup-" + hex.EncodeToString(nonce[:])
	if _, err = root.Lstat(backup); !errors.Is(err, os.ErrNotExist) {
		return "", ErrResetPending
	}
	if err = slot.Close(); err != nil {
		return "", ErrResetPending
	}
	if err = root.Rename(resetPending, backup); err != nil {
		return "", ErrResetPending
	}
	moved, err := root.Lstat(backup)
	current, pathErr = os.Lstat(paths.Root)
	if err != nil || pathErr != nil || !os.SameFile(moved, pending) || !os.SameFile(original, current) {
		return "", ErrResetPending
	}
	return filepath.Join(paths.Root, backup), nil
}

func validateResetDirectory(path string) error {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return errors.New("unsafe desktop reset directory")
	}
	real, err := filepath.EvalSymlinks(path)
	parent, e := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil || e != nil || !sameResetPath(real, filepath.Join(parent, filepath.Base(path))) {
		return errors.New("redirected desktop reset directory")
	}
	return nil
}
func sameResetPath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}
func preflightResetGroup(root, slot *os.Root, profile Profile) error {
	if slot != nil {
		dir, err := slot.Open(".")
		if err != nil {
			return err
		}
		entries, err := dir.ReadDir(-1)
		dir.Close()
		if err != nil {
			return err
		}
		for _, e := range entries {
			allowed := false
			for _, name := range resetNames {
				if e.Name() == name {
					allowed = true
				}
			}
			if !allowed {
				return ErrResetPending
			}
		}
	}
	found := false
	for _, name := range resetNames {
		locations := 0
		for _, dir := range []*os.Root{root, slot} {
			if dir == nil {
				continue
			}
			info, err := dir.Lstat(name)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
				return ErrResetPending
			}
			locations++
			found = true
			if name == "desktop.sqlite" {
				f, err := dir.Open(name)
				if err != nil {
					return err
				}
				var h [100]byte
				n, e := io.ReadFull(f, h[:])
				actual, statErr := f.Stat()
				f.Close()
				if statErr != nil || !os.SameFile(info, actual) {
					return ErrResetPending
				}
				if e != nil && e != io.EOF && e != io.ErrUnexpectedEOF {
					return e
				}
				if n == len(h) && bytes.Equal(h[:16], []byte("SQLite format 3\x00")) {
					id := int(binary.BigEndian.Uint32(h[68:72]))
					v := int(binary.BigEndian.Uint32(h[60:64]))
					if id != 0 && id != profile.applicationID() {
						return ErrInvalidDatabase
					}
					if id == profile.applicationID() && v > schemaVersion {
						return ErrIncompatible
					}
				}
			}
		}
		if locations > 1 {
			return ErrResetPending
		}
	}
	if !found {
		return errors.New("no desktop database files to reset")
	}
	return nil
}
