package updater

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

type artifactCache struct {
	dir      *os.Root
	identity string
	name     string
}

func openArtifactCache(profile string, a Artifact) *artifactCache {
	if profile != "production" && profile != "development" || a.Arch != "amd64" && a.Arch != "arm64" {
		return nil
	}
	var suffix string
	switch a.OS {
	case "darwin":
		suffix = ".dmg"
	case "windows":
		suffix = ".exe"
	default:
		return nil
	}
	temp, identity, err := artifactCacheLocation()
	if err != nil || !filepath.IsAbs(temp) || identity == "" {
		return nil
	}
	tempDir, err := os.OpenRoot(temp)
	if err != nil {
		return nil
	}
	defer tempDir.Close()
	userDir, err := openPrivateCacheDir(tempDir, "nexum-artifacts-"+identity, identity)
	if err != nil {
		return nil
	}
	defer userDir.Close()
	dir, err := openPrivateCacheDir(userDir, profile, identity)
	if err != nil {
		return nil
	}
	return &artifactCache{dir: dir, identity: identity, name: "nexum-desktop-" + a.OS + "-" + a.Arch + suffix}
}

func openPrivateCacheDir(parent *os.Root, name, identity string) (*os.Root, error) {
	if err := makePrivateCacheDir(parent, name, identity); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("unsafe artifact cache directory")
	}
	dir, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	directory, err := dir.Open(".")
	if err != nil {
		dir.Close()
		return nil, err
	}
	defer directory.Close()
	actual, err := directory.Stat()
	if err != nil || !os.SameFile(info, actual) || !isPrivateCacheEntry(directory, actual, identity, true) {
		dir.Close()
		return nil, errors.New("unsafe artifact cache directory")
	}
	return dir, nil
}

func (c *artifactCache) openPackage() (*os.File, error) {
	info, err := c.dir.Lstat(c.name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("unsafe artifact cache file")
	}
	file, err := openCacheFile(c.dir, c.name)
	if err != nil {
		return nil, err
	}
	actual, err := file.Stat()
	if err != nil || !os.SameFile(info, actual) || !isPrivateCacheEntry(file, actual, c.identity, false) {
		file.Close()
		return nil, errors.New("unsafe artifact cache file")
	}
	return file, nil
}

func (c *artifactCache) restore(ctx context.Context, path string, a Artifact) bool {
	source, err := c.openPackage()
	if err != nil {
		return false
	}
	defer source.Close()
	info, err := source.Stat()
	if err != nil || info.Size() != a.Size {
		return false
	}
	stage, err := os.CreateTemp(filepath.Dir(path), ".download-")
	if err != nil {
		return false
	}
	defer os.Remove(stage.Name())
	defer stage.Close()
	if copyVerifiedArtifact(ctx, stage, source, a) != nil || stage.Sync() != nil || stage.Close() != nil || ctx.Err() != nil {
		return false
	}
	return replaceFile(stage.Name(), path) == nil
}

func (c *artifactCache) store(ctx context.Context, path string, a Artifact) {
	// A conflicting non-package entry is left alone.
	previous, err := c.openPackage()
	if err == nil {
		previous.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return
	}
	source, err := os.Open(path)
	if err != nil {
		return
	}
	defer source.Close()
	id, err := nonce()
	if err != nil {
		return
	}
	name := ".package-" + id
	stage, err := createCacheFile(c.dir, name, c.identity)
	if err != nil {
		return
	}
	defer c.dir.Remove(name)
	defer stage.Close()
	if copyVerifiedArtifact(ctx, stage, source, a) != nil || stage.Sync() != nil || stage.Close() != nil || ctx.Err() != nil {
		return
	}
	_ = c.dir.Rename(name, c.name)
}
