package lifecycle

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

func (c *Controller) Repair(id, operation string, revision uint64) (Snapshot, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.current
	if s == nil || s.id != id || s.operation != operation || s.state.Revision != revision || s.state.Stage != "repair" || !c.validLocked(s) || c.mutation != nil || !oneOf(s.state.Reason, "program_missing", "service_missing", "uninstalled", "uninstalled_cleanup_required") {
		return Snapshot{}, errors.New("lifecycle_check_required")
	}
	reason := s.state.Reason
	if reason == "uninstalled_cleanup_required" {
		reason = "uninstalled"
	}
	c.beginMutationLocked(s)
	c.publishLocked(s, "repairing", reason, s.facts, nil)
	go c.runRepair(s, reason, s.facts.AgentID)
	return s.state, nil
}

// Repair outcomes are reconciled against a separate, fresh inspection budget.
// A known command failure is not proof of no side effects. Never repeat a
// mutation merely because its final reply was lost.
func (c *Controller) runRepair(s *session, reason, expectedAgentID string) {
	ctx, cancel := context.WithTimeout(s.ctx, 7*time.Minute)
	before := probe(ctx, s.rt, c.profile, c.origin, "inspect", nil)
	if expectedAgentID != "" && before.Facts.AgentID != "" && before.Facts.AgentID != expectedAgentID {
		cancel()
		c.publish(s, outcome("blocked", "management_identity_mismatch", before.Facts))
		c.endMutation(s)
		return
	}
	if expectedAgentID == "" {
		expectedAgentID = before.Facts.AgentID
	}
	if before.Stage != "repair" || before.Reason != reason && !(reason == "uninstalled" && before.Reason == "program_missing") {
		cancel()
		c.publish(s, before)
		c.endMutation(s)
		c.observe(s, before, false)
		return
	}
	if !c.publish(s, outcome("repairing", reason, before.Facts)) {
		cancel()
		c.endMutation(s)
		return
	}
	err := c.executeRepair(ctx, s, reason, expectedAgentID, func(stage string) { c.phase(s, stage) })
	cancel()
	after := c.inspectMutationResult(s)
	after = reconcileRepairOutcome(before, after, reason, expectedAgentID, err)
	c.publish(s, after)
	c.endMutation(s)
	c.observe(s, after, true)
}

func reconcileRepairOutcome(before, after Outcome, reason, expectedAgentID string, err error) Outcome {
	expected := expectedAgentID
	if expected == "" {
		expected = before.Facts.AgentID
	}
	if expected != "" && after.Summary != nil && after.Summary.AgentID != expected ||
		expected != "" && after.Facts.AgentID != "" && expected != after.Facts.AgentID ||
		before.Facts.AgentID != "" && after.Facts.AgentID != "" && before.Facts.AgentID != after.Facts.AgentID {
		return outcome("blocked", "management_identity_mismatch", after.Facts)
	}
	// Identity is only confirmed by current facts, not by the copied UI label.
	sameIdentity := after.Facts.AgentID != "" && (expected == "" || after.Facts.AgentID == expected)
	code := ""
	if err != nil {
		code = err.Error()
	}
	// A post-operation verified running instance is authoritative. If a
	// program exists but its service or credential needs recovery, preserve
	// that next step instead of asking the user to download the program again.
	switch {
	case sameIdentity && after.Facts.Program == "present" && (oneOf(after.Stage, "ready", "connecting", "upgrade") || code != "repair_outcome_unconfirmed" && oneOf(after.Stage, "start", "configure")):
		if !oneOf(after.Stage, "ready", "connecting", "upgrade") {
			after.Diagnostic = code
		}
	case sameIdentity && after.Facts.Program == "present" && after.Stage == "repair" && after.Reason == "service_missing" && code != "repair_outcome_unconfirmed":
		after.Diagnostic = code
	case reason == "service_missing" && err == nil && after.Stage == "unknown" && after.Reason == "service_identity_unconfirmed" && after.Facts.Service == "unknown":
		after = outcome("connecting", "waiting_for_management", after.Facts)
	case err != nil && knownRepairFailure(code):
		after = outcome("blocked", code, after.Facts)
	case err != nil || after.Stage == "initialize" || after.Stage == "configure" || after.Stage == "repair" && (after.Reason == reason || reason == "uninstalled" && after.Reason == "program_missing"):
		after = outcome("unknown", "repair_outcome_unconfirmed", after.Facts)
	}
	if after.Facts.AgentID == "" {
		after.Facts.AgentID = before.Facts.AgentID
	}
	if after.Facts.AgentID == before.Facts.AgentID && (after.Facts.AgentName == "" || after.Facts.AgentName == after.Facts.AgentID) {
		after.Facts.AgentName = before.Facts.AgentName
	}
	if after.Facts.RequiredVersion == "" {
		after.Facts.RequiredVersion = before.Facts.RequiredVersion
	}
	if after.Summary != nil && after.Facts.AgentName != "" {
		after.Summary.Name = after.Facts.AgentName
	}
	if after.Stage == "ready" && after.Summary != nil && after.Facts.RequiredVersion != "" && after.Summary.Version != after.Facts.RequiredVersion {
		after = outcome("upgrade", "version_incompatible", after.Facts)
	}
	return after
}

// Only known, non-secret fixed reason codes cross the target boundary.
func knownRepairFailure(code string) bool {
	return oneOf(code,
		"target_download_failed", "target_download_timeout", "target_download_unconfirmed", "installer_staging_unavailable", "cloud_release_unavailable", "cloud_release_invalid", "repair_artifact_unverified", "install_space_unconfirmed", "install_space_insufficient",
		"repair_precondition_failed", "repair_helper_unavailable", "repair_release_unavailable", "repair_release_changed", "repair_release_invalid", "repair_release_platform_unavailable", "repair_release_hash_mismatch", "repair_release_platform_mismatch",
		"install_state_unconfirmed", "profile_install_locked", "profile_install_lock_stale", "profile_install_lock_unconfirmed", "unsafe_profile_directory",
		"repair_state_changed", "legacy_installation_unconfirmed", "maintenance_state_unconfirmed", "repair_configuration_unconfirmed", "repair_credential_unconfirmed", "repair_credential_unavailable", "repair_identity_mismatch", "repair_service_unconfirmed", "repair_state_unconfirmed", "repair_directory_unconfirmed",
		"repair_stage_write_failed", "repair_verify_failed", "repair_publish_failed", "repair_publish_unconfirmed",
		"service_repair_platform_unavailable", "service_registration_unconfirmed", "service_directory_unconfirmed", "service_definition_exists", "service_definition_write_failed", "service_identity_unconfirmed", "service_start_outcome_unknown", "service_definition_unconfirmed", "unsupported_agent_platform",
		"repair_internal_failed", "repair_timeout", "repair_cancelled", "repair_command_not_started")
}
func repairResult(r environment.Result, err error) error {
	if err != nil || !r.OutcomeKnown || r.Truncated {
		if !r.Started && !errors.Is(err, environment.ErrUnknownOutcome) {
			return errors.New("repair_command_not_started")
		}
		return errors.New("repair_outcome_unconfirmed")
	}
	if r.ExitCode == 0 {
		return nil
	}
	const prefix = "NEXUM_DESKTOP_ERROR:"
	raw := strings.TrimSpace(r.Stderr)
	if r.ExitCode == 2 && strings.HasPrefix(raw, prefix) {
		code := strings.TrimPrefix(raw, prefix)
		if knownRepairFailure(code) {
			return errors.New(code)
		}
	}
	return errors.New("repair_outcome_unconfirmed")
}

func (c *Controller) executeRepair(ctx context.Context, s *session, reason, expectedAgentID string, progress func(string)) error {
	var path string
	var args []string
	var cleanup func()
	knownExit := true
	defer func() {
		if knownExit && cleanup != nil {
			cleanup()
		}
	}()
	if oneOf(reason, "program_missing", "uninstalled") {
		version, program, clean, e := stageVerifiedNativeRelease(ctx, s.rt, c.origin, c.profile, "repair", progress)
		if e != nil {
			return e
		}
		cleanup = clean
		path = program
		args = []string{"desktop", "repair-program", "--profile", c.profile, "--server", c.origin, "--expected-version", version}
	} else {
		var why string
		path, _, why = programPath(ctx, s.rt, c.profile)
		if path == "" || why != "" {
			return errors.New("repair_precondition_failed")
		}
		args = []string{"desktop", "repair-service", "--profile", c.profile, "--server", c.origin}
	}
	// A distinct optional flag makes an older helper reject bound repair
	// rather than silently ignoring the expected identity.
	if expectedAgentID != "" {
		args = append(args, "--repair-agent-id", expectedAgentID)
	}
	if progress != nil {
		// The helper emits repair_apply only when the staged program has actually
		// passed its own validation and is ready for publication.
		if oneOf(reason, "program_missing", "uninstalled") {
			progress("repair_verify")
		} else {
			progress("repair_service")
		}
	}
	r, e := s.rt.Run(ctx, environment.Command{Program: path, Args: args, Progress: progress})
	knownExit = mutationExitKnown(r, e)
	return repairResult(r, e)
}
