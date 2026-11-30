//go:build darwin

package updater

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestProductionPackageAcceptsUnsignedDMGWithManifestHash(t *testing.T) {
	payload := []byte("unsigned production DMG fixture")
	path := filepath.Join(t.TempDir(), "Nexum.dmg")
	if err := os.WriteFile(path, payload, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	artifact := Artifact{
		Size:   int64(len(payload)),
		SHA256: hex.EncodeToString(sum[:]),
	}
	if err := verifyPackage(Config{Profile: "production"}, "", path, artifact); err != nil {
		t.Fatalf("unsigned DMG with the signed-manifest hash should be accepted: %v", err)
	}
}

func TestProductionBundleAcceptsAdHocSignatureWithoutDeveloperID(t *testing.T) {
	name, appID, executable, _ := appIdentity("production")
	tempDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bundle := filepath.Join(tempDir, name+".app")
	binaryPath := filepath.Join(bundle, "Contents", "MacOS", executable)
	if err := os.MkdirAll(filepath.Dir(binaryPath), 0700); err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binaryPath, binary, 0700); err != nil {
		t.Fatal(err)
	}
	plist := "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" +
		"<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n" +
		"<plist version=\"1.0\"><dict>" +
		"<key>CFBundleIdentifier</key><string>" + appID + "</string>" +
		"<key>CFBundleExecutable</key><string>" + executable + "</string>" +
		"<key>CFBundlePackageType</key><string>APPL</string>" +
		"<key>CFBundleVersion</key><string>0.1.0</string>" +
		"</dict></plist>\n"
	if err := os.WriteFile(filepath.Join(bundle, "Contents", "Info.plist"), []byte(plist), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/usr/bin/codesign", "--force", "--sign", "-", bundle)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("create ad-hoc bundle signature: %v: %s", err, output)
	}
	signedBinary, err := os.ReadFile(binaryPath)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(signedBinary)
	artifact := Artifact{BinarySHA256: hex.EncodeToString(sum[:])}
	if err := verifyBundle(Config{Profile: "production"}, bundle, "", artifact); err != nil {
		t.Fatalf("ad-hoc bundle should pass without Developer ID: %v", err)
	}
}
