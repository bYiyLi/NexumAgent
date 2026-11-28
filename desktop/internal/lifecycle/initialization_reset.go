package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"strings"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

type initializationResetReceipt struct {
	Protocol int    `json:"protocol"`
	Profile  string `json:"profile"`
	ResetID  string `json:"resetId"`
	State    string `json:"state"`
	Backup   string `json:"backup,omitempty"`
	Reason   string `json:"reason,omitempty"`
}

func canResetAgentInitialization(stage string, f Facts, summary *Summary) bool {
	if f.Root != "present" || f.Config == "mismatch" || f.Service == "invalid" {
		return false
	}
	if f.Live != nil && (!f.Live.OriginMatches || f.Live.Phase != "running" || f.Live.ExecutionReady || !validText(f.Live.AgentID, 256) || !validText(f.Live.BootID, 256)) {
		return false
	}
	if stage == "ready" {
		return summary != nil && summary.Runtime == "degraded" && f.Live != nil
	}
	return oneOf(stage, "blocked", "failed", "unknown", "repair", "configure")
}
func (c *Controller) ResetInitialization(id, operation string, revision uint64) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.current
	if s == nil || s.id != id || s.operation != operation || s.state.Revision != revision || c.mutation != nil || !c.validLocked(s) || !s.state.CanResetData {
		return Snapshot{}, errors.New("lifecycle_check_required")
	}
	before := Outcome{Stage: s.state.Stage, Reason: s.state.Reason, Facts: s.facts, Summary: s.state.Summary}
	c.beginMutationLocked(s)
	c.publishLocked(s, "reset_prepare", "", s.facts, nil)
	go c.runResetInitialization(s, before)
	return s.state, nil
}

func sameResetCandidate(before, after Outcome) bool {
	if !canResetAgentInitialization(after.Stage, after.Facts, after.Summary) {
		return false
	}
	a, b := before.Facts, after.Facts
	// Never replace a newly discovered live instance or changed installation
	// on the basis of a confirmation for an older snapshot.
	if a.Root != b.Root || a.Program != b.Program || a.Version != b.Version || a.Config != b.Config || a.Service != b.Service ||
		a.AgentID != "" && a.AgentID != b.AgentID || (a.Live == nil) != (b.Live == nil) {
		return false
	}
	if a.Live != nil && (a.Live.BootID != b.Live.BootID || a.Live.AgentID != b.Live.AgentID || a.Live.Version != b.Live.Version) {
		return false
	}
	return true
}

func (c *Controller) runResetInitialization(s *session, before Outcome) {
	ctx, cancel := context.WithTimeout(s.ctx, 10*time.Minute)
	defer cancel()
	finish := func(o Outcome, observe bool) {
		c.publish(s, o)
		c.endMutation(s)
		if observe {
			c.observe(s, o, false)
		}
	}
	fail := func(stage, reason string, f Facts) { finish(outcome(stage, reason, f), false) }
	after := probe(ctx, s.rt, c.profile, c.origin, "inspect", nil)
	if !sameResetCandidate(before, after) {
		finish(after, true)
		return
	}
	if !c.publish(s, outcome("reset_prepare", "", after.Facts)) {
		c.endMutation(s)
		return
	}
	version, helper, cleanup, err := stageVerifiedNativeRelease(ctx, s.rt, c.origin, c.profile, "repair", func(stage string) { c.phase(s, stage) })
	if err != nil {
		fail("blocked", err.Error(), after.Facts)
		return
	}
	knownExit := true
	defer func() {
		if knownExit && cleanup != nil {
			cleanup()
		}
	}()
	fresh := probe(ctx, s.rt, c.profile, c.origin, "inspect", nil)
	if !sameResetCandidate(after, fresh) {
		cleanup()
		cleanup = nil
		finish(fresh, true)
		return
	}
	nonce, err := newOperation()
	if err != nil {
		fail("blocked", "reset_precondition_failed", fresh.Facts)
		return
	}
	folder := ".nexum"
	if c.profile == "development" {
		folder = ".nexum-dev"
	}
	name := folder + "-reset-backup-" + nonce
	backupDir, err := s.rt.Join(s.rt.Identity().Home, name)
	if err != nil {
		fail("blocked", "reset_precondition_failed", fresh.Facts)
		return
	}
	saved, err := s.rt.Join(backupDir, "profile")
	if err != nil {
		fail("blocked", "reset_precondition_failed", fresh.Facts)
		return
	}
	if _, err = s.rt.Lstat(ctx, backupDir); !errors.Is(err, fs.ErrNotExist) {
		fail("blocked", "reset_precondition_failed", fresh.Facts)
		return
	}
	args := []string{"desktop", "reset-initialization", "--profile", c.profile, "--server", c.origin, "--expected-version", version, "--reset-id", nonce}
	if live := fresh.Facts.Live; live != nil {
		args = append(args, "--agent-id", live.AgentID, "--boot-id", live.BootID)
	}
	c.mu.Lock()
	valid := c.validLocked(s) && c.mutation == s && ctx.Err() == nil
	c.mu.Unlock()
	if !valid {
		c.endMutation(s)
		return
	}
	c.phase(s, "reset_prepare")
	res, err := s.rt.Run(ctx, environment.Command{Program: helper, Args: args, Progress: func(stage string) { c.phase(s, stage) }})
	// SSH can lose the start acknowledgement after the remote helper was launched.
	knownExit = mutationExitKnown(res, err)
	if knownExit {
		cleanup()
		cleanup = nil
	}
	receipt, validReceipt := parseInitializationResetReceipt(res, err, c.profile, nonce, name)
	if validReceipt && receipt.State == "blocked" {
		fail("blocked", receipt.Reason, fresh.Facts)
		return
	}
	if !validReceipt {
		// A lost response can follow successful service removal or a directory
		// rename. Never replay, auto-install or infer no side effect from exit 2.
		fail("unknown", "reset_outcome_unconfirmed", fresh.Facts)
		return
	}
	// Verify the actual target directory is absent and the retained profile is
	// present. The Native receipt also proves the service was removed first.
	_, facts, why := programPath(ctx, s.rt, c.profile)
	info, e := s.rt.Lstat(ctx, saved)
	parent, pe := s.rt.Lstat(ctx, backupDir)
	if why != "" || facts.Root != "missing" || e != nil || pe != nil || !info.IsDir() || !parent.IsDir() ||
		info.Mode()&fs.ModeSymlink != 0 || parent.Mode()&fs.ModeSymlink != 0 ||
		s.rt.Identity().Platform != "windows" && (info.Mode().Perm()&0077 != 0 || parent.Mode().Perm()&0077 != 0) {
		fail("unknown", "reset_outcome_unconfirmed", fresh.Facts)
		return
	}
	c.mu.Lock()
	if c.validLocked(s) {
		s.resetBackup = saved
		// Fresh authorization may select the previous Cloud registration, but
		// never restore old credentials or consume an approval automatically.
		c.publishLocked(s, "initialize", "reset_complete", facts, nil)
	}
	c.mu.Unlock()
	c.endMutation(s)
}

func parseInitializationResetReceipt(r environment.Result, err error, profile, id, name string) (initializationResetReceipt, bool) {
	if err != nil || !r.OutcomeKnown || r.Truncated || r.ExitCode != 0 || len(r.Stdout) > 8192 {
		return initializationResetReceipt{}, false
	}
	var body strings.Builder
	for _, line := range strings.Split(r.Stdout, "\n") {
		if !strings.HasPrefix(line, environment.DesktopProgressPrefix) {
			body.WriteString(line)
			body.WriteByte('\n')
		}
	}
	var receipt initializationResetReceipt
	d := json.NewDecoder(strings.NewReader(body.String()))
	d.DisallowUnknownFields()
	var extra any
	if d.Decode(&receipt) != nil || d.Decode(&extra) != io.EOF || receipt.Protocol != Protocol || receipt.Profile != profile || receipt.ResetID != id {
		return initializationResetReceipt{}, false
	}
	valid := receipt.State == "reset" && receipt.Backup == name && receipt.Reason == "" ||
		receipt.State == "blocked" && receipt.Backup == "" && oneOf(receipt.Reason, "reset_precondition_failed", "reset_service_unconfirmed", "reset_process_unconfirmed", "profile_install_locked", "profile_install_lock_stale", "profile_install_lock_unconfirmed", "install_state_unconfirmed", "maintenance_busy")
	return receipt, valid
}
