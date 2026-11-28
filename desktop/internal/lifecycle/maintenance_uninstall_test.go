package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

type localUninstallFixture struct {
	environment.Runtime
	t                    *testing.T
	mode, program, stage string
	calls                []string
}

func (r *localUninstallFixture) Run(ctx context.Context, cmd environment.Command) (environment.Result, error) {
	if len(cmd.Args) > 1 && cmd.Args[0] == "desktop" {
		action := cmd.Args[1]
		switch action {
		case "maintenance-uninstall-prepare", "maintenance-uninstall-local":
			r.calls = append(r.calls, action)
			if len(cmd.Args) != 14 || cmd.Args[12] != "--uninstall-id" {
				r.t.Fatalf("unbound uninstall arguments: %v", cmd.Args)
			}
			nonce := cmd.Args[13]
			if len(nonce) != 32 || strings.ContainsAny(nonce, "/\\") {
				r.t.Fatal("invalid staging nonce")
			}
			r.stage = filepath.Join(r.Identity().Home, ".nexum-desktop-uninstall-"+nonce)
			file := filepath.Join(r.stage, filepath.Base(r.program))
			result := maintenanceStopResult{Protocol: Protocol, Profile: "development", AgentID: "agent-test", BootID: "boot", State: "prepared"}
			if action == "maintenance-uninstall-prepare" {
				if cmd.Program != r.program {
					r.t.Fatal("prepare not run from installed program")
				}
				if r.mode == "legacy" {
					return environment.Result{Started: true, OutcomeKnown: true, ExitCode: 2}, nil
				}
				data, err := os.ReadFile(r.program)
				if err != nil {
					r.t.Fatal(err)
				}
				if err = os.Mkdir(r.stage, 0700); err != nil {
					r.t.Fatal(err)
				}
				digest := sha256.Sum256(data)
				if r.mode == "tamper" {
					data[0] ^= 1
				}
				if err = os.WriteFile(file, data, 0700); err != nil {
					r.t.Fatal(err)
				}
				if r.mode == "prepare_start_unknown" {
					// A remote prepare may have copied the file without a
					// successful start acknowledgement. Never clean it up
					// or invoke the destructive command from that receipt.
					return environment.Result{}, environment.ErrUnknownOutcome
				}
				if r.mode == "wrong_boot" {
					result.BootID = "other"
				}
				body, _ := json.Marshal(uninstallPreparation{maintenanceStopResult: result, UninstallID: nonce, Version: "1.2.3", Size: int64(len(data)), SHA256: hex.EncodeToString(digest[:])})
				return environment.Result{Started: true, OutcomeKnown: true, Stdout: string(body)}, nil
			}
			if cmd.Program != file {
				r.t.Fatal("mutation did not use the temporary helper")
			}
			if r.mode == "disconnect" || r.mode == "start_unknown" {
				return environment.Result{Started: r.mode == "disconnect"}, environment.ErrUnknownOutcome
			}
			result.State = "busy"
			if r.mode == "removed" || r.mode == "cleanup_failure" {
				cmd.Progress("stop_service")
				cmd.Progress("uninstall_service")
				cmd.Progress("uninstall_program")
				if err := os.Remove(r.program); err != nil {
					r.t.Fatal(err)
				}
				result.State = "removed"
			}
			body, _ := json.Marshal(result)
			return environment.Result{Started: true, OutcomeKnown: true, Stdout: string(body)}, nil
		case "observe", "cloud-status":
			// Busy restores the old control center; its ordinary read-only monitor
			// is not part of the uninstall command.
			return environment.Result{OutcomeKnown: true, ExitCode: 2}, nil
		default:
			r.t.Fatalf("unexpected Native command %s", action)
		}
	}
	if cmd.Program == "curl" || cmd.Program == "wget" {
		r.t.Fatal("uninstall used network downloader")
	}
	if r.mode == "cleanup_failure" && cmd.Program == "/bin/sh" {
		return environment.Result{Started: true, OutcomeKnown: true, ExitCode: 1}, nil
	}
	return r.Runtime.Run(ctx, cmd)
}

func TestLocalUninstallNeverDownloadsOrReplays(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix fixture checks actual local checksum and cleanup")
	}
	for _, mode := range []string{"removed", "busy", "legacy", "wrong_boot", "tamper", "disconnect", "start_unknown", "prepare_start_unknown", "cleanup_failure"} {
		t.Run(mode, func(t *testing.T) {
			rt := &localUninstallFixture{Runtime: localTarget(t), t: t, mode: mode}
			root := filepath.Join(rt.Identity().Home, ".nexum-dev")
			rt.program = filepath.Join(root, "bin", "nexum-agent")
			if err := os.MkdirAll(filepath.Dir(rt.program), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(rt.program, []byte("installed native fixture"), 0700); err != nil {
				t.Fatal(err)
			}
			marker := filepath.Join(root, "config-preserved")
			if err := os.WriteFile(marker, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			c := New(func(string) (environment.Runtime, error) { return rt, nil }, "development", "http://127.0.0.1:1")
			f := validTestFacts()
			f.AgentID = "agent-test"
			f.Version = "1.2.3"
			summary := &Summary{AgentID: "agent-test", BootID: "boot", Version: "1.2.3", Name: "Fixture", Cloud: "offline"}
			before := Outcome{Stage: "ready", Facts: f, Summary: summary}
			s := &session{rt: rt, id: "local", operation: "operation", ctx: ctx, cancel: cancel, facts: f, state: Snapshot{Stage: "uninstall_prepare", Busy: true}}
			c.current = s
			c.mutation = s
			// A busy operation resumes the ordinary long-lived observer. Capture its
			// settled operation snapshot before cancelling that observer.
			done := make(chan struct{})
			go func() { defer close(done); c.runLocalUninstall(s, "agent-test", "boot", before) }()
			var got Snapshot
			var err error
			deadline := time.Now().Add(time.Second)
			for time.Now().Before(deadline) {
				got, err = c.Get("local")
				if err == nil && !got.Busy {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			cancel()
			<-done
			if err != nil {
				t.Fatal(err)
			}
			if got.Busy || got.Progress != nil || got.RuntimeProgress != nil {
				t.Fatalf("stale progress: %+v", got)
			}
			if len(rt.calls) == 0 || rt.calls[0] != "maintenance-uninstall-prepare" {
				t.Fatalf("calls %v", rt.calls)
			}
			switch mode {
			case "legacy", "wrong_boot", "tamper":
				if len(rt.calls) != 1 || got.Stage != "blocked" || got.Reason != "local_uninstall_unavailable" {
					t.Fatalf("invalid preparation mutated target: %v %+v", rt.calls, got)
				}
			case "prepare_start_unknown":
				if len(rt.calls) != 1 || got.Stage != "blocked" || got.Reason != "local_uninstall_unavailable" {
					t.Fatalf("unknown preparation reached uninstall: %v %+v", rt.calls, got)
				}
				if _, err := os.Stat(filepath.Join(rt.stage, filepath.Base(rt.program))); err != nil {
					t.Fatal("unknown preparation discarded helper", err)
				}
			case "disconnect", "start_unknown":
				if len(rt.calls) != 2 || got.Stage != "unknown" || got.Reason != "maintenance_outcome_unknown" {
					t.Fatalf("unknown repeated or reported success: %v %+v", rt.calls, got)
				}
				if _, err := os.Stat(rt.stage); err != nil {
					t.Fatal("unknown outcome discarded helper")
				}
			case "removed", "cleanup_failure":
				reason := "uninstalled"
				if mode == "cleanup_failure" {
					reason = "uninstalled_cleanup_required"
				}
				if len(rt.calls) != 2 || got.Stage != "repair" || got.Reason != reason {
					t.Fatalf("unexpected result: %v %+v", rt.calls, got)
				}
				if _, err := os.Stat(rt.program); !errors.Is(err, fs.ErrNotExist) {
					t.Fatal("program remained")
				}
				if mode == "removed" {
					if _, err := os.Stat(rt.stage); !errors.Is(err, fs.ErrNotExist) {
						t.Fatalf("staging remains: %v", err)
					}
				}
			case "busy":
				if len(rt.calls) != 2 || got.Stage != "ready" || got.Reason != "maintenance_busy" {
					t.Fatalf("busy result: %v %+v", rt.calls, got)
				}
				if _, err := os.Stat(rt.stage); !errors.Is(err, fs.ErrNotExist) {
					t.Fatal("busy left staging")
				}
			}
			if mode != "removed" && mode != "cleanup_failure" {
				if _, err := os.Stat(rt.program); err != nil {
					t.Fatal("program removed without confirmed stop")
				}
			}
			if body, err := os.ReadFile(marker); err != nil || string(body) != "keep" {
				t.Fatal("configuration was deleted")
			}
		})
	}
}
