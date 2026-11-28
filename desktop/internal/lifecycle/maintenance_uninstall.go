package lifecycle

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"strings"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

type uninstallPreparation struct {
	maintenanceStopResult
	UninstallID string `json:"uninstallId"`
	Version     string `json:"version"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
}

func localUninstallArgs(command, profile, origin, version, agentID, bootID, id string) []string {
	return []string{"desktop", command, "--profile", profile, "--server", origin, "--expected-version", version, "--agent-id", agentID, "--boot-id", bootID, "--uninstall-id", id}
}
func parseUninstallPreparation(res environment.Result, err error, profile, version, agentID, bootID, id string) (uninstallPreparation, bool) {
	var receipt uninstallPreparation
	decoder := json.NewDecoder(strings.NewReader(res.Stdout))
	decoder.DisallowUnknownFields()
	var extra any
	if err != nil || !res.OutcomeKnown || res.ExitCode != 0 || res.Truncated ||
		decoder.Decode(&receipt) != nil || decoder.Decode(&extra) != io.EOF ||
		receipt.Protocol != Protocol || receipt.Profile != profile || receipt.AgentID != agentID || receipt.BootID != bootID ||
		receipt.State != "prepared" || receipt.UninstallID != id || receipt.Version != version || receipt.Size <= 0 || receipt.Size > 1<<30 ||
		len(receipt.SHA256) != 64 {
		return uninstallPreparation{}, false
	}
	if _, err := hex.DecodeString(receipt.SHA256); err != nil {
		return uninstallPreparation{}, false
	}
	return receipt, true
}

// Cleanup is limited to the exact nonce-scoped file and its empty directory.
// It runs only after a confirmed helper exit, never on an unknown SSH result.
func cleanupLocalUninstall(ctx context.Context, rt environment.Runtime, dir, path string) bool {
	if !rt.Alive() {
		return false
	}
	info, err := rt.Lstat(ctx, dir)
	if errors.Is(err, fs.ErrNotExist) {
		return true
	}
	if err != nil || !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 || rt.Identity().Platform != "windows" && info.Mode().Perm()&0077 != 0 {
		return false
	}
	info, err = rt.Lstat(ctx, path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) || err == nil && !info.Mode().IsRegular() {
		return false
	}
	var cmd environment.Command
	if rt.Identity().Platform == "windows" {
		script := "$ErrorActionPreference='Stop'; $d=" + psLiteral(dir) + "; $f=" + psLiteral(path) + "; " +
			"$entry=Get-Item -LiteralPath $d -Force; if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'unsafe_stage' }; " +
			"if (Test-Path -LiteralPath $f) { $entry=Get-Item -LiteralPath $f -Force; if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'unsafe_helper' }; [IO.File]::Delete($f) }; [IO.Directory]::Delete($d,$false)"
		cmd = environment.Command{Program: "powershell.exe", Args: []string{"-NoProfile", "-NonInteractive", "-Command", script}}
	} else {
		cmd = environment.Command{Program: "/bin/sh", Args: []string{"-c", `set -eu
[ -d "$1" ] && [ ! -L "$1" ]
if [ -e "$2" ] || [ -L "$2" ]; then [ -f "$2" ] && [ ! -L "$2" ]; rm -- "$2"; fi
rmdir -- "$1"`, "nexum-uninstall-cleanup", dir, path}}
	}
	res, err := rt.Run(ctx, cmd)
	if err != nil || !res.OutcomeKnown || res.ExitCode != 0 || res.Truncated {
		return false
	}
	_, err = rt.Lstat(ctx, dir)
	return errors.Is(err, fs.ErrNotExist)
}

func (c *Controller) runLocalUninstall(s *session, agentID, bootID string, before Outcome) {
	ctx, cancel := context.WithTimeout(s.ctx, 4*time.Minute)
	defer cancel()
	fail := func(stage, reason string) { c.publish(s, outcome(stage, reason, before.Facts)); c.endMutation(s) }
	program, _, reason := programPath(ctx, s.rt, c.profile)
	if program == "" || reason != "" || before.Summary == nil || before.Summary.Version == "" {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	version := before.Summary.Version
	id, err := newOperation()
	if err != nil {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	target := s.rt.Identity()
	dir, err := s.rt.Join(target.Home, ".nexum-desktop-uninstall-"+id)
	if err != nil {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	name := "nexum-agent"
	if target.Platform == "windows" {
		name += ".exe"
	}
	path, err := s.rt.Join(dir, name)
	if err != nil {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	if _, err = s.rt.Lstat(ctx, dir); !errors.Is(err, fs.ErrNotExist) {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	res, err := s.rt.Run(ctx, environment.Command{Program: program, Args: localUninstallArgs("maintenance-uninstall-prepare", c.profile, c.origin, version, agentID, bootID, id)})
	receipt, ok := parseUninstallPreparation(res, err, c.profile, version, agentID, bootID, id)
	if !ok {
		// Even an old helper cannot cause a stop here: this command only prepares
		// a copy. Do not download a fallback or trust an unverified staging path.
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	info, err := s.rt.Lstat(ctx, dir)
	if err != nil || !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 || target.Platform != "windows" && info.Mode().Perm()&0077 != 0 ||
		verifyTargetArtifact(ctx, s.rt, path, artifact{Size: receipt.Size, SHA256: receipt.SHA256}) != nil {
		fail("blocked", "local_uninstall_unavailable")
		return
	}
	c.phase(s, "stopping")
	res, err = s.rt.Run(ctx, environment.Command{Program: path, Args: localUninstallArgs("maintenance-uninstall-local", c.profile, c.origin, version, agentID, bootID, id), Progress: func(stage string) { c.phase(s, stage) }})
	value := maintenanceCommandResult{result: res, err: err}
	busy := validateMaintenanceResult(value, c.profile, agentID, bootID, "busy")
	removed := validateMaintenanceResult(value, c.profile, agentID, bootID, "removed")
	if !busy && !removed {
		// A disconnected target may still be executing the original operation.
		// Keep the helper and require a fresh check; never replay a mutation.
		fail("unknown", "maintenance_outcome_unknown")
		return
	}
	c.phase(s, "uninstall_cleanup")
	cleanupCtx, cleanupCancel := context.WithTimeout(ctx, 10*time.Second)
	cleaned := cleanupLocalUninstall(cleanupCtx, s.rt, dir, path)
	cleanupCancel()
	if busy {
		if !cleaned {
			fail("blocked", "uninstall_cleanup_unconfirmed")
			return
		}
		before.Reason = "maintenance_busy"
		c.publish(s, before)
		c.endMutation(s)
		c.observe(s, before, false)
		return
	}
	installed, facts, reason := programPath(ctx, s.rt, c.profile)
	if installed != "" || reason != "" || facts.Root != "present" || facts.Program != "missing" {
		fail("unknown", "maintenance_outcome_unknown")
		return
	}
	facts.AgentID, facts.AgentName, facts.Service = agentID, before.Facts.AgentName, "missing"
	stateReason := "uninstalled"
	if !cleaned {
		stateReason = "uninstalled_cleanup_required"
	}
	c.publish(s, outcome("repair", stateReason, facts))
	c.endMutation(s)
}
