package updater

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func isolateUpdateTemp(t *testing.T) {
	t.Helper()
	temp := t.TempDir()
	for _, key := range []string{"TEMP", "TMP", "TMPDIR"} {
		t.Setenv(key, temp)
	}
}

func TestDesktopArtifactCacheSurvivesCompletedUpdate(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("Desktop update platforms")
	}
	isolateUpdateTemp(t)
	c, priv := testConfig(t, "development", "1.0.0-next.1")
	payload := []byte("complete Desktop package")
	newPayload := []byte("another Desktop package!")
	signed := signedFixture(t, c, priv, "1.0.0-next.2", payload)
	m, err := signed.Verify(c.Key, c.Profile)
	if err != nil {
		t.Fatal(err)
	}
	a, err := m.Artifact(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatal(err)
	}
	source := NewSource()
	body := payload
	requests, responseBytes := 0, 0
	source.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		requests++
		responseBytes += len(body)
		return response(r, http.StatusOK, body), nil
	})

	path, err := source.Download(context.Background(), c, m, a, nil)
	if err != nil || requests != 1 || responseBytes != len(payload) {
		t.Fatalf("cold download: path=%q err=%v requests=%d bytes=%d", path, err, requests, responseBytes)
	}
	state := State{
		Format: 1, Required: signed, Phase: "complete",
		Transaction: strings.Repeat("a", 32), SourceVersion: c.Version,
		SourceBinary: filepath.Join(c.Root, "fixture"), SourceSHA256: digest(nil), ParentPID: 1,
	}
	completed := c
	completed.Version = "1.0.0-next.3"
	if err := completed.CleanupCompleted(state); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("completed transaction copy was retained: %v", err)
	}
	if _, err = source.Download(context.Background(), c, m, a, nil); err != nil || requests != 1 || responseBytes != len(payload) {
		t.Fatalf("same package was downloaded again: %v requests=%d bytes=%d", err, requests, responseBytes)
	}
	if verifyFile(path, a) != nil {
		t.Fatal("cache hit did not restore verified transaction bytes")
	}
	cache := openArtifactCache(c.Profile, a)
	if cache == nil {
		t.Fatal("cache unavailable in isolated temp directory")
	}
	defer cache.dir.Close()
	// An older Desktop leaves only the transaction copy for the new Desktop.
	if err = cache.dir.Remove(cache.name); err != nil {
		t.Fatal(err)
	}
	if err = completed.CleanupCompleted(state); err != nil {
		t.Fatal(err)
	}
	if _, err = source.Download(context.Background(), c, m, a, nil); err != nil || requests != 1 || responseBytes != len(payload) {
		t.Fatalf("completed legacy transaction was not adopted: %v requests=%d bytes=%d", err, requests, responseBytes)
	}

	next, err := signedFixture(t, c, priv, "1.0.0-next.4", newPayload).Verify(c.Key, c.Profile)
	if err != nil {
		t.Fatal(err)
	}
	nextArtifact, err := next.Artifact(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatal(err)
	}
	source.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		requests++
		prefix := newPayload[:3]
		responseBytes += len(prefix)
		res := response(r, http.StatusOK, prefix)
		res.ContentLength = int64(len(newPayload))
		return res, nil
	})
	if _, err = source.Download(context.Background(), c, next, nextArtifact, nil); !errors.Is(err, ErrTrust) {
		t.Fatalf("interrupted body accepted: %v", err)
	}
	old, err := cache.dir.ReadFile(cache.name)
	if err != nil || !bytes.Equal(old, payload) {
		t.Fatalf("interrupted body changed the old cache: %q, %v", old, err)
	}

	body = newPayload
	source.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		requests++
		responseBytes += len(body)
		return response(r, http.StatusOK, body), nil
	})
	if _, err = source.Download(context.Background(), c, next, nextArtifact, nil); err != nil || requests != 3 {
		t.Fatalf("new package did not download exactly once after interruption: %v requests=%d", err, requests)
	}
	got, err := cache.dir.ReadFile(cache.name)
	if err != nil || !bytes.Equal(got, newPayload) {
		t.Fatalf("new package did not replace fixed cache slot: %q, %v", got, err)
	}
	if err := cache.dir.WriteFile(cache.name, bytes.Repeat([]byte("x"), len(newPayload)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(c.ArtifactPath(nextArtifact)); err != nil {
		t.Fatal(err)
	}
	if _, err = source.Download(context.Background(), c, next, nextArtifact, nil); err != nil || requests != 4 {
		t.Fatalf("corrupt cache did not trigger one download: %v requests=%d", err, requests)
	}
}

func TestDesktopArtifactCachePublishesOnlyCompleteConcurrentCopies(t *testing.T) {
	isolateUpdateTemp(t)
	c, priv := testConfig(t, "development", "1.0.0-next.1")
	payloads := [][]byte{bytes.Repeat([]byte("a"), 128*1024), bytes.Repeat([]byte("b"), 128*1024)}
	firstPath, secondPath := filepath.Join(c.Root, "first-package"), filepath.Join(c.Root, "second-package")
	paths := []string{firstPath, secondPath}
	artifacts := make([]Artifact, len(paths))
	for i, path := range paths {
		if err := os.WriteFile(path, payloads[i], 0600); err != nil {
			t.Fatal(err)
		}
		m, err := signedFixture(t, c, priv, "1.0.0-next.2", payloads[i]).Verify(c.Key, c.Profile)
		if err != nil {
			t.Fatal(err)
		}
		artifacts[i], err = m.Artifact("darwin", "arm64")
		if err != nil {
			t.Fatal(err)
		}
	}
	cache := openArtifactCache(c.Profile, artifacts[0])
	if cache == nil {
		t.Fatal("cache unavailable in isolated temp directory")
	}
	defer cache.dir.Close()
	var writers sync.WaitGroup
	for i, path := range paths {
		writers.Go(func() { cache.store(context.Background(), path, artifacts[i]) })
	}
	writers.Wait()
	f, err := cache.openPackage()
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(f)
	f.Close()
	if err != nil || (!bytes.Equal(got, payloads[0]) && !bytes.Equal(got, payloads[1])) {
		t.Fatalf("a concurrent write published incomplete bytes: length=%d err=%v", len(got), err)
	}
	dir, err := cache.dir.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	names, err := dir.Readdirnames(0)
	if err != nil || len(names) != 1 || names[0] != cache.name {
		t.Fatalf("unexpected cache entries after concurrent writes: %v, %v", names, err)
	}
}

func TestDesktopArtifactCacheBypassesHardLink(t *testing.T) {
	isolateUpdateTemp(t)
	c, priv := testConfig(t, "development", "1.0.0-next.1")
	payload := []byte("matching bytes behind an unsafe cache entry")
	m, err := signedFixture(t, c, priv, "1.0.0-next.2", payload).Verify(c.Key, c.Profile)
	if err != nil {
		t.Fatal(err)
	}
	a, err := m.Artifact("darwin", "arm64")
	if err != nil {
		t.Fatal(err)
	}
	cache := openArtifactCache(c.Profile, a)
	if cache == nil {
		t.Fatal("cache unavailable in isolated temp directory")
	}
	defer cache.dir.Close()
	other := filepath.Join(c.Root, "external-file")
	if err = os.WriteFile(other, payload, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Link(other, filepath.Join(cache.dir.Name(), cache.name)); err != nil {
		t.Fatal(err)
	}
	source := NewSource()
	var requests int
	source.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		requests++
		return response(r, http.StatusOK, payload), nil
	})
	path, err := source.Download(context.Background(), c, m, a, nil)
	if err != nil || requests != 1 || verifyFile(path, a) != nil {
		t.Fatalf("unsafe cache did not fall back to verified download: %v requests=%d", err, requests)
	}
	external, err := os.Stat(other)
	if err != nil {
		t.Fatal(err)
	}
	entry, err := cache.dir.Lstat(cache.name)
	if err != nil || !os.SameFile(external, entry) {
		t.Fatal("unsafe cache entry was overwritten", err)
	}
}
