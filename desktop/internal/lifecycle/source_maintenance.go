package lifecycle

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/bYiyLi/NexumAgent/desktop/internal/capabilitywatch"
	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
	"io"
	"strings"
	"time"
)

// The input is private control data, not an SDK method or Run. Config
// patches and replacement credentials are never reflected in the receipt.
type SourceMaintenance struct {
	ResourceID string `json:"resourceId"`
	Revision   string `json:"revision"`
	Kind       string `json:"kind"`
	Action     string `json:"action"`
	Mode       string `json:"mode,omitempty"`
	Patch      string `json:"patch,omitempty"`
	Version    string `json:"version,omitempty"`
	Ticket     string `json:"ticket,omitempty"`
}

const SourceMaintenancePatchBytes = 4096

func (r SourceMaintenance) Valid() bool {
	if !validCapabilityResourceID(r.ResourceID) || !validCapabilityResourceID("res_"+r.Revision) || (r.Kind != "mcp" && r.Kind != "openapi") {
		return false
	}
	if body, err := json.Marshal(r); err != nil || len(body) > 7000 {
		return false
	}
	switch r.Action {
	case "inspect":
		return r.Mode == "" && r.Patch == "" && r.Version == "" && r.Ticket == ""
	case "prepare":
		if r.Ticket != "" {
			return false
		}
		switch r.Mode {
		case "configure":
			return r.Version == "" && len(r.Patch) > 0 && len(r.Patch) <= SourceMaintenancePatchBytes && json.Valid([]byte(r.Patch)) && strings.HasPrefix(strings.TrimSpace(r.Patch), "{")
		case "refresh":
			return r.Kind == "openapi" && r.Version == "" && (r.Patch == "" || len(r.Patch) <= SourceMaintenancePatchBytes && json.Valid([]byte(r.Patch)) && strings.HasPrefix(strings.TrimSpace(r.Patch), "{"))
		case "upgrade":
			return r.Kind == "mcp" && r.Patch == "" && len(r.Version) <= 128 && capabilityMaintenanceVersion.MatchString(r.Version)
		}
	case "apply", "cancel":
		return r.Mode == "" && r.Patch == "" && r.Version == "" && validCapabilityResourceID("res_"+r.Ticket)
	}
	return false
}

type SourceMaintenanceResult struct {
	Status   string `json:"status"`
	Ticket   string `json:"ticket,omitempty"`
	Revision string `json:"revision,omitempty"`
	Review   string `json:"review,omitempty"`
}

func (v SourceMaintenanceResult) ValidFor(r SourceMaintenance) bool {
	if !r.Valid() {
		return false
	}
	safeReview := len(v.Review) > 0 && len(v.Review) <= 24576 && json.Valid([]byte(v.Review)) && strings.HasPrefix(v.Review, "{")
	switch v.Status {
	case "available":
		return r.Action == "inspect" && safeReview && v.Ticket == "" && v.Revision == ""
	case "prepared":
		return r.Action == "prepare" && safeReview && validCapabilityResourceID("res_"+v.Ticket) && v.Revision == ""
	case "succeeded":
		return r.Action == "apply" && validCapabilityResourceID("res_"+v.Revision) && v.Revision != r.Revision && v.Ticket == "" && v.Review == ""
	case "cancelled":
		return r.Action == "cancel" && v.Ticket == "" && v.Review == "" && v.Revision == ""
	case "current":
		return r.Action == "prepare" && v.Ticket == "" && v.Review == "" && v.Revision == ""
	case "auth_required":
		return v.Ticket == "" && v.Revision == "" && (v.Review == "" || r.Action == "prepare" && safeReview)
	case "busy", "changed", "failed", "unknown", "unavailable":
		return v.Ticket == "" && v.Review == "" && v.Revision == ""
	}
	return false
}

func (c *Controller) MaintainSource(scope capabilitywatch.Scope, req SourceMaintenance) SourceMaintenanceResult {
	result := func(status string) SourceMaintenanceResult { return SourceMaintenanceResult{Status: status} }
	if !req.Valid() {
		return result("changed")
	}
	c.mu.Lock()
	s := c.capabilitySessionLocked(scope)
	if s == nil || c.mutation != nil || s.state.Summary.Cloud != "online" || s.facts.Live == nil || !s.facts.Live.ExecutionReady {
		c.mu.Unlock()
		return result("unavailable")
	}
	if req.Action == "apply" {
		s.observation++
		c.beginMutationLocked(s)
		c.publishLocked(s, "ready", "", s.facts, s.state.Summary)
	}
	c.mu.Unlock()
	if req.Action == "apply" {
		defer c.endMutation(s)
	}
	ctx, cancel := context.WithTimeout(s.ctx, 5*time.Minute+20*time.Second)
	defer cancel()
	program, _, reason := programPath(ctx, s.rt, c.profile)
	if reason != "" || program == "" {
		return result("unavailable")
	}
	var input bytes.Buffer
	if json.NewEncoder(&input).Encode(req) != nil {
		return result("changed")
	}
	output, err := s.rt.Run(ctx, environment.Command{Program: program, Args: []string{"desktop", "source-maintenance", "--profile", c.profile, "--server", c.origin, "--agent-id", scope.AgentID, "--boot-id", scope.BootID}, Stdin: &input})
	if err != nil || !output.OutcomeKnown || output.ExitCode != 0 || output.Truncated || len(output.Stdout) > 65536 {
		if req.Action == "apply" && (output.Started || !output.OutcomeKnown) {
			return result("unknown")
		}
		return result("unavailable")
	}
	var wire struct {
		Protocol int                     `json:"protocol"`
		Profile  string                  `json:"profile"`
		AgentID  string                  `json:"agentId"`
		BootID   string                  `json:"bootId"`
		Result   SourceMaintenanceResult `json:"result"`
	}
	d := json.NewDecoder(strings.NewReader(output.Stdout))
	d.DisallowUnknownFields()
	if d.Decode(&wire) != nil || d.Decode(new(any)) != io.EOF || wire.Protocol != Protocol || wire.Profile != c.profile || wire.AgentID != scope.AgentID || wire.BootID != scope.BootID || !wire.Result.ValidFor(req) {
		if req.Action == "apply" {
			return result("unknown")
		}
		return result("unavailable")
	}
	c.mu.Lock()
	current := c.capabilitySessionLocked(scope) == s
	c.mu.Unlock()
	if !current {
		if req.Action == "apply" {
			return result("unknown")
		}
		return result("changed")
	}
	if wire.Result.Status == "succeeded" {
		fresh, err := c.CapabilityState(ctx, scope)
		if err != nil {
			return result("unknown")
		}
		for _, fact := range fresh.Facts {
			if fact.ID == req.ResourceID && fact.Type == req.Kind && (fact.State == "active" || (fact.SourceEnabled != nil && !*fact.SourceEnabled && fact.State == "disabled")) && fact.Revision == wire.Result.Revision && !fact.PendingConfig {
				return wire.Result
			}
		}
		return result("unknown")
	}
	return wire.Result
}
