//go:build windows

package updater

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func validateInstallTarget(c Config, binary string) error {
	name, _, exe, _ := appIdentity(c.Profile)
	// Existing installer is deliberately per-user and profile-specific.
	local := os.Getenv("LOCALAPPDATA")
	expected := filepath.Join(local, "Programs", name, exe+".exe")
	if !filepath.IsAbs(local) || !strings.EqualFold(binary, expected) {
		return fmt.Errorf("%w: use the installed per-user Desktop", ErrPermission)
	}
	canonical, e := filepath.EvalSymlinks(expected)
	if e != nil || !strings.EqualFold(canonical, binary) {
		return fmt.Errorf("%w: redirected install path", ErrPermission)
	}
	if _, _, e = fileDigest(binary); e != nil {
		return e
	}
	return nil
}
func verifyPackage(_ Config, _ string, path string, a Artifact) error {
	// The Ed25519 update manifest authenticates this exact installer byte
	// sequence; Authenticode publisher identity is intentionally not required.
	return verifyFile(path, a)
}
func installPackage(c Config, s State, a Artifact, path string) error {
	if e := validateInstallTarget(c, s.SourceBinary); e != nil {
		return e
	}
	hash, _, e := fileDigest(s.SourceBinary)
	if e != nil || hash != s.SourceSHA256 {
		return fmt.Errorf("%w: source changed after exit", ErrRecovery)
	}
	backup := filepath.Join(c.jobDir(s), "previous.exe")
	if e := copyFile(s.SourceBinary, backup, 0600); e != nil {
		return e
	}
	if e := verifyPackage(c, s.SourceBinary, path, a); e != nil {
		return e
	}
	// The fixed NSIS installer owns the per-user install path. Do not use /D or
	// allow a path from an external response. Never kill it mid-install.
	cmd := exec.Command(path, "/S")
	cmd.Dir = c.jobDir(s)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if e := cmd.Run(); e != nil {
		return fmt.Errorf("%w: NSIS install failed: %v", ErrRecovery, e)
	}
	hash, _, e = fileDigest(s.SourceBinary)
	if e != nil || hash != a.BinarySHA256 {
		return fmt.Errorf("%w: installed binary mismatch", ErrRecovery)
	}
	return nil
}
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS}
}
func launchInstalled(c Config, binary string) error {
	cmd := exec.Command(binary)
	cmd.Dir = filepath.Dir(binary)
	detach(cmd)
	if e := cmd.Start(); e != nil {
		return e
	}
	return cmd.Process.Release()
}
func revealPackage(path string) error {
	explorer, e := windows.GetWindowsDirectory()
	if e != nil {
		return e
	}
	cmd := exec.Command(filepath.Join(explorer, "explorer.exe"), "/select,"+path)
	if e = cmd.Start(); e != nil {
		return e
	}
	return cmd.Process.Release()
}
