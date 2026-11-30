//go:build windows

package updater

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestProductionPackageAcceptsUnsignedInstallerWithManifestHash(t *testing.T) {
	payload := []byte("unsigned production NSIS installer fixture")
	path := filepath.Join(t.TempDir(), "Nexum-installer.exe")
	if err := os.WriteFile(path, payload, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	artifact := Artifact{
		Size:   int64(len(payload)),
		SHA256: hex.EncodeToString(sum[:]),
	}
	if err := verifyPackage(Config{Profile: "production"}, "", path, artifact); err != nil {
		t.Fatalf("unsigned installer with the signed-manifest hash should be accepted: %v", err)
	}
}

func TestProductionPackageRejectsTamperedUnsignedInstaller(t *testing.T) {
	expected := []byte("original installer")
	path := filepath.Join(t.TempDir(), "Nexum-installer.exe")
	if err := os.WriteFile(path, []byte("tampered installer"), 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(expected)
	artifact := Artifact{
		Size:   int64(len(expected)),
		SHA256: hex.EncodeToString(sum[:]),
	}
	if err := verifyPackage(Config{Profile: "production"}, "", path, artifact); !errors.Is(err, ErrTrust) {
		t.Fatalf("tampered installer must fail hash verification, got %v", err)
	}
}
