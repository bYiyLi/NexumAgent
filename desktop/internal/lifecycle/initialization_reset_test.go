package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

type resetFixtureRuntime struct {
	environment.Runtime
	t                          *testing.T
	mode, root, helper, backup string
	calls                      int
}

func (r *resetFixtureRuntime) Run(ctx context.Context, cmd environment.Command) (environment.Result, error) {
	if len(cmd.Args) > 1 && cmd.Args[0] == "desktop" {
		if cmd.Args[1] != "reset-initialization" {
			r.t.Fatalf("unexpected native operation %s", cmd.Args[1])
		}
		r.calls++
		r.helper = cmd.Program
		if strings.HasPrefix(cmd.Program, r.root+string(os.PathSeparator)) {
			r.t.Fatal("executed reset from inside original profile")
		}
		if len(cmd.Args) != 10 || cmd.Args[8] != "--reset-id" {
			r.t.Fatalf("unbound reset arguments: %v", cmd.Args)
		}
		id := cmd.Args[9]
		name := ".nexum-dev-reset-backup-" + id
		receipt := initializationResetReceipt{Protocol: Protocol, Profile: "development", ResetID: id, State: "reset", Backup: name}
		if r.mode == "blocked" {
			receipt.State = "blocked"
			receipt.Reason = "profile_install_lock_stale"
			receipt.Backup = ""
		} else if r.mode == "wrong_receipt" {
			receipt.ResetID = strings.Repeat("0", 32)
		} else {
			cmd.Progress("reset_backup")
			r.backup = filepath.Join(r.Identity().Home, name, "profile")
			if e := os.Mkdir(filepath.Dir(r.backup), 0700); e != nil {
				r.t.Fatal(e)
			}
			if e := os.Rename(r.root, r.backup); e != nil {
				r.t.Fatal(e)
			}
			if r.mode == "disconnect" || r.mode == "start_unknown" {
				// The remote rename may already have happened even though SSH
				// never received the acknowledgement from session.Start.
				return environment.Result{Started: r.mode == "disconnect"}, environment.ErrUnknownOutcome
			}
		}
		body, _ := json.Marshal(receipt)
		return environment.Result{Started: true, OutcomeKnown: true, Stdout: string(body)}, nil
	}
	return r.Runtime.Run(ctx, cmd)
}

func TestResetInitializationUsesVerifiedHelperAndReadback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix target downloader fixture")
	}
	for _, mode := range []string{"success", "blocked", "wrong_receipt", "disconnect", "start_unknown"} {
		t.Run(mode, func(t *testing.T) {
			rt := &resetFixtureRuntime{Runtime: localTarget(t), t: t, mode: mode}
			rt.root = filepath.Join(rt.Identity().Home, ".nexum-dev")
			if e := os.Mkdir(rt.root, 0700); e != nil {
				t.Fatal(e)
			}
			if e := os.WriteFile(filepath.Join(rt.root, "old-data"), []byte("preserve"), 0600); e != nil {
				t.Fatal(e)
			}
			identity := rt.Identity()
			file := "nexum-agent-" + identity.Platform + "-" + identity.Arch
			payload := []byte("verified helper fixture")
			digest := sha256.Sum256(payload)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/agent/native/manifest.json":
					_ = json.NewEncoder(w).Encode(manifest{Version: "1.2.3", Artifacts: []artifact{{OS: identity.Platform, Arch: identity.Arch, Name: file, SHA256: hex.EncodeToString(digest[:]), Size: int64(len(payload))}}})
				case "/agent/native/" + file:
					_, _ = w.Write(payload)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			c := New(func(string) (environment.Runtime, error) { return rt, nil }, "development", server.URL)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			before := probe(ctx, rt, c.profile, c.origin, "inspect", nil)
			s := &session{rt: rt, id: "local", operation: "fixture", ctx: ctx, cancel: cancel}
			c.current = s
			c.publishLocked(s, before.Stage, before.Reason, before.Facts, nil)
			if !s.state.CanResetData {
				t.Fatal("partial install not resettable", s.state)
			}
			revision := s.state.Revision
			if _, e := c.ResetInitialization("local", "fixture", revision-1); e == nil {
				t.Fatal("stale approval accepted")
			}
			if _, e := c.ResetInitialization("local", "fixture", revision); e != nil {
				t.Fatal(e)
			}
			var snap Snapshot
			deadline := time.Now().Add(15 * time.Second)
			for time.Now().Before(deadline) {
				var e error
				snap, e = c.Get("local")
				if e != nil {
					t.Fatal(e)
				}
				if !snap.Busy {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if snap.Busy || rt.calls != 1 || snap.Progress != nil {
				t.Fatalf("operation incomplete: %+v calls=%d", snap, rt.calls)
			}
			switch mode {
			case "success":
				if snap.Stage != "initialize" || snap.Reason != "reset_complete" || snap.ResetBackup != rt.backup || snap.CanResetData {
					t.Fatalf("reset not confirmed: %+v", snap)
				}
				if b, e := os.ReadFile(filepath.Join(rt.backup, "old-data")); e != nil || string(b) != "preserve" {
					t.Fatal("backup lost", e)
				}
				if _, e := os.Stat(rt.root); !errors.Is(e, os.ErrNotExist) {
					t.Fatal("source not removed", e)
				}
			case "blocked":
				if snap.Stage != "blocked" || snap.Reason != "profile_install_lock_stale" || snap.ResetBackup != "" {
					t.Fatal(snap)
				}
			default:
				if snap.Stage != "unknown" || snap.Reason != "reset_outcome_unconfirmed" || snap.CanResetData || snap.ResetBackup != "" {
					t.Fatal(snap)
				}
			}
			if mode == "blocked" || mode == "wrong_receipt" {
				if b, e := os.ReadFile(filepath.Join(rt.root, "old-data")); e != nil || string(b) != "preserve" {
					t.Fatal("old profile changed", e)
				}
			}
			if mode == "disconnect" || mode == "start_unknown" {
				if _, e := os.Stat(rt.helper); e != nil {
					t.Fatal("unconfirmed helper cleaned up", e)
				}
				if b, e := os.ReadFile(filepath.Join(rt.backup, "old-data")); e != nil || string(b) != "preserve" {
					t.Fatal("unconfirmed operation lost its backup", e)
				}
			}
		})
	}
}
func TestResetAdmissionRejectsHealthyChangedAndForeignProfile(t *testing.T) {
	f := validTestFacts()
	f.Root = "present"
	f.Service = "running"
	f.Live = &Live{Protocol: Protocol, Profile: f.Profile, Platform: f.Platform, Arch: f.Arch, Version: f.Version, BootID: "boot", AgentID: f.AgentID, Phase: "running", OriginMatches: true, ExecutionReady: true}
	if canResetAgentInitialization("ready", f, &Summary{Runtime: "healthy"}) {
		t.Fatal("healthy agent admitted")
	}
	f.Live.ExecutionReady = false
	if !canResetAgentInitialization("ready", f, &Summary{Runtime: "degraded"}) {
		t.Fatal("degraded agent unavailable")
	}
	a := Outcome{Stage: "ready", Facts: f, Summary: &Summary{Runtime: "degraded"}}
	b := a
	copy := *f.Live
	copy.BootID = "new"
	b.Facts.Live = &copy
	if sameResetCandidate(a, b) {
		t.Fatal("changed boot admitted")
	}
	b = a
	b.Facts.Config = "mismatch"
	if sameResetCandidate(a, b) {
		t.Fatal("foreign origin admitted")
	}
}
