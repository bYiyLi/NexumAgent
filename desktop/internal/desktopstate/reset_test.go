package desktopstate

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestQuarantineDatabaseRebuildsOnlySelectedProfile(t *testing.T) {
	base := t.TempDir()
	p, err := ResolveAt(base, Development)
	if err != nil {
		t.Fatal(err)
	}
	store, err := Open(p, Development)
	if err != nil {
		t.Fatal(err)
	}
	if err = store.SetTheme("dark"); err != nil {
		t.Fatal(err)
	}
	if err = store.Close(); err != nil {
		t.Fatal(err)
	}
	old, err := os.ReadFile(p.Database)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(p.Root, "updates"), 0700); err != nil {
		t.Fatal(err)
	}
	trust := filepath.Join(p.Root, "updates", "state.json")
	if err = os.WriteFile(trust, []byte("signed policy fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	prod, _ := ResolveAt(base, Production)
	other, err := Open(prod, Production)
	if err != nil {
		t.Fatal(err)
	}
	other.Close()
	backup, err := QuarantineDatabase(p, Development)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(backup) != p.Root {
		t.Fatal("backup escaped profile")
	}
	raw, err := os.ReadFile(filepath.Join(backup, "desktop.sqlite"))
	if err != nil || string(raw) != string(old) {
		t.Fatal("old data not preserved", err)
	}
	fresh, err := Open(p, Development)
	if err != nil {
		t.Fatal(err)
	}
	theme, err := fresh.Theme()
	fresh.Close()
	if err != nil || theme != "system" {
		t.Fatal("defaults not restored", theme, err)
	}
	if b, e := os.ReadFile(trust); e != nil || string(b) != "signed policy fixture" {
		t.Fatal("update state changed", e)
	}
	if _, e := os.Stat(prod.Database); e != nil {
		t.Fatal("other profile affected", e)
	}
}
func TestQuarantineDatabaseResumesInterruptedGroup(t *testing.T) {
	p, _ := ResolveAt(t.TempDir(), Development)
	if err := PreparePaths(p, Development); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{p.Database, p.Database + "-wal"} {
		if e := os.WriteFile(f, []byte("corrupt fixture"), 0600); e != nil {
			t.Fatal(e)
		}
	}
	pending := filepath.Join(p.Root, resetPending)
	if e := os.Mkdir(pending, 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.Rename(p.Database, filepath.Join(pending, "desktop.sqlite")); e != nil {
		t.Fatal(e)
	}
	if _, e := Open(p, Development); !errors.Is(e, ErrResetPending) {
		t.Fatal("opened partially moved group", e)
	}
	backup, e := QuarantineDatabase(p, Development)
	if e != nil {
		t.Fatal(e)
	}
	for _, n := range []string{"desktop.sqlite", "desktop.sqlite-wal"} {
		if b, e := os.ReadFile(filepath.Join(backup, n)); e != nil || string(b) != "corrupt fixture" {
			t.Fatal("lost original", n, e)
		}
	}
	store, e := Open(p, Development)
	if e != nil {
		t.Fatal(e)
	}
	store.Close()
}
func TestQuarantineDatabaseRejectsForeignProfileAndConflicts(t *testing.T) {
	base := t.TempDir()
	prod, _ := ResolveAt(base, Production)
	dev, _ := ResolveAt(base, Development)
	store, e := Open(prod, Production)
	if e != nil {
		t.Fatal(e)
	}
	store.Close()
	if e = PreparePaths(dev, Development); e != nil {
		t.Fatal(e)
	}
	raw, e := os.ReadFile(prod.Database)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(dev.Database, raw, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = QuarantineDatabase(dev, Development); !errors.Is(e, ErrInvalidDatabase) {
		t.Fatal("foreign profile admitted", e)
	}
	if b, e := os.ReadFile(dev.Database); e != nil || string(b) != string(raw) {
		t.Fatal("foreign database changed", e)
	}
	if e = os.WriteFile(dev.Database, []byte("bad"), 0600); e != nil {
		t.Fatal(e)
	}
	pending := filepath.Join(dev.Root, resetPending)
	if e = os.Mkdir(pending, 0700); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(pending, "desktop.sqlite"), []byte("other"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = QuarantineDatabase(dev, Development); !errors.Is(e, ErrResetPending) {
		t.Fatal("conflicting data admitted", e)
	}
	if b, e := os.ReadFile(dev.Database); e != nil || string(b) != "bad" {
		t.Fatal("original overwritten")
	}
}
