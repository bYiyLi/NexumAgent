package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/bYiyLi/NexumAgent/desktop/internal/desktopstate"
	"github.com/bYiyLi/NexumAgent/desktop/internal/updater"
)

func TestBootstrapResetReinitializesCorruptData(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("Desktop platforms")
	}
	s, b := testBoot(t)
	if e := desktopstate.PreparePaths(b.paths, currentProfile); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(b.paths.Database, []byte("damaged database"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := s.ResetBootstrapData(1); e == nil {
		t.Fatal("reset admitted without failure")
	}
	if _, e := s.GetBootstrapState(); e != nil {
		t.Fatal(e)
	}
	if e := b.start(false); e != nil {
		t.Fatal(e)
	}
	waitBootstrap(t, b, "initializationFailed")
	b.workers.Wait()
	old := b.snapshot()
	if !old.CanResetData {
		t.Fatal("reset missing", old)
	}
	if _, e := s.ResetBootstrapData(old.Revision - 1); e == nil {
		t.Fatal("stale confirmation admitted")
	}
	if _, e := s.ResetBootstrapData(old.Revision); e != nil {
		t.Fatal(e)
	}
	waitBootstrap(t, b, "ready")
	b.workers.Wait()
	snap := b.snapshot()
	if snap.CanResetData || snap.ResetBackup == "" || snap.UpdateCheck != "localBuild" {
		t.Fatal(snap)
	}
	if body, e := os.ReadFile(filepath.Join(snap.ResetBackup, "desktop.sqlite")); e != nil || string(body) != "damaged database" {
		t.Fatal("backup lost", e)
	}
	if _, e := s.Info(); e != nil {
		t.Fatal(e)
	}
	if _, e := s.ResetBootstrapData(snap.Revision); e == nil {
		t.Fatal("reset admitted for ready app")
	}
}
func TestBootstrapResetRetainsSignedUpdateGate(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("Desktop platforms")
	}
	s, b := testBoot(t)
	pub, priv, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	target := "9.0.0"
	if currentProfile == desktopstate.Development {
		target += "-next.1"
		b.config.Version = version + "-dev"
	}
	b.config.Enabled = true
	b.config.Key = pub
	h := sha256.Sum256([]byte("fixture"))
	digest := hex.EncodeToString(h[:])
	m := updater.Manifest{Format: 1, Version: target, Profile: string(currentProfile), AppID: currentProfile.AppID()}
	for _, platform := range []string{"darwin", "windows"} {
		for _, arch := range []string{"amd64", "arm64"} {
			m.Assets = append(m.Assets, updater.Artifact{OS: platform, Arch: arch, Name: updater.ArtifactName(string(currentProfile), target, platform, arch), Size: 8, SHA256: digest, BinarySHA256: digest})
		}
	}
	raw, _ := json.Marshal(m)
	if _, e = b.config.Require(updater.SignedManifest{JSON: raw, Signature: ed25519.Sign(priv, raw)}); e != nil {
		t.Fatal(e)
	}
	b.source = &fakeReleases{discoverError: updater.ErrNetwork, downloadError: errors.New("offline")}
	if e = desktopstate.PreparePaths(b.paths, currentProfile); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(b.paths.Database, []byte("broken"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = s.GetBootstrapState(); e != nil {
		t.Fatal(e)
	}
	if e = b.start(false); e != nil {
		t.Fatal(e)
	}
	waitBootstrap(t, b, "initializationFailed")
	b.workers.Wait()
	if _, e = s.ResetBootstrapData(b.snapshot().Revision); e != nil {
		t.Fatal(e)
	}
	waitBootstrap(t, b, "failed")
	b.workers.Wait()
	snap := b.snapshot()
	if snap.UpdateCheck != "required" || snap.TargetVersion != target || snap.ResetBackup == "" {
		t.Fatal("update gate lost", snap)
	}
	if _, e = s.Info(); e == nil {
		t.Fatal("ready bypassed mandatory update")
	}
	state, e := b.config.Load()
	if e != nil || state == nil {
		t.Fatal("signed state lost", e)
	}
}
