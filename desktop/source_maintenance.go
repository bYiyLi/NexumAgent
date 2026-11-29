package main

import (
	"github.com/bYiyLi/NexumAgent/desktop/internal/capabilitywatch"
	"github.com/bYiyLi/NexumAgent/desktop/internal/lifecycle"
)

// MaintainCapabilitySource is a synchronous owner action on the selected
// Local/SSH session. Private configuration patches travel only on stdin.
func (s *FoundationService) MaintainCapabilitySource(targetID, operationID, agentID, bootID string, req lifecycle.SourceMaintenance) lifecycle.SourceMaintenanceResult {
	result := func(status string) lifecycle.SourceMaintenanceResult {
		return lifecycle.SourceMaintenanceResult{Status: status}
	}
	if !req.Valid() {
		return result("changed")
	}
	s.updateAdmission.RLock()
	defer s.updateAdmission.RUnlock()
	c, err := s.lifecycleController()
	if err != nil {
		return result("unavailable")
	}
	scope := capabilitywatch.Scope{TargetID: targetID, OperationID: operationID, AgentID: agentID, BootID: bootID}
	key := capabilityMaintenanceKey(scope, req.ResourceID)
	actionKey := targetID + "\x00" + operationID + "\x00" + agentID + "\x00" + bootID + "\x00" + req.ResourceID
	s.capabilityMu.Lock()
	if s.capabilityClosed || !s.capabilityVisible || s.capabilityScope != scope {
		s.capabilityMu.Unlock()
		return result("changed")
	}
	var fact capabilitywatch.Fact
	for _, item := range s.capabilitySnapshot.Facts {
		if item.ID == req.ResourceID && item.Type == req.Kind && item.Revision == req.Revision && !item.PendingConfig {
			fact = item
			break
		}
	}
	if fact.ID == "" {
		s.capabilityMu.Unlock()
		return result("changed")
	}
	if previous := s.capabilityMaintenance[key]; previous != nil && !maintenanceTerminal(previous.progress.Status) {
		s.capabilityMu.Unlock()
		return result("busy")
	}
	if s.capabilityActions[actionKey] {
		s.capabilityMu.Unlock()
		return result("busy")
	}
	for _, entry := range s.capabilityMaintenance {
		if sameCapabilityTarget(entry.scope, scope) && entry.progress.Status == "executing" {
			s.capabilityMu.Unlock()
			return result("busy")
		}
	}
	if s.capabilityActions == nil {
		s.capabilityActions = map[string]bool{}
	}
	s.capabilityActions[actionKey] = true
	var entry *capabilityMaintenanceEntry
	if req.Action == "apply" {
		if s.capabilityMaintenance == nil {
			s.capabilityMaintenance = map[string]*capabilityMaintenanceEntry{}
		}
		if len(s.capabilityMaintenance) >= 200 {
			for k, e := range s.capabilityMaintenance {
				if maintenanceTerminal(e.progress.Status) {
					delete(s.capabilityMaintenance, k)
					break
				}
			}
		}
		if len(s.capabilityMaintenance) >= 200 {
			delete(s.capabilityActions, actionKey)
			s.capabilityMu.Unlock()
			return result("busy")
		}
		entry = &capabilityMaintenanceEntry{scope: scope, revision: req.Revision, progress: capabilitywatch.MaintenanceProgress{ID: fact.ID, Name: fact.Name, Revision: req.Revision, Action: "configure", Status: "executing"}}
		s.capabilityMaintenance[key] = entry
	}
	emit := s.capabilityEmit
	s.capabilityMu.Unlock()
	if emit != nil {
		emit()
	}
	receipt := c.MaintainSource(scope, req)
	s.capabilityMu.Lock()
	delete(s.capabilityActions, actionKey)
	if entry != nil {
		status := receipt.Status
		if status == "auth_required" {
			status = "failed"
		}
		entry.progress.Status = status
		if status == "unknown" {
			entry.progress.ErrorCode = "maintenance_outcome_unknown"
		}
	}
	monitor, current, notify := s.capabilityMonitor, s.capabilityScope, s.capabilityEmit
	s.capabilityMu.Unlock()
	if notify != nil {
		notify()
	}
	if monitor != nil && current == scope {
		monitor.Refresh(scope)
	}
	return receipt
}
