package main

import (
	"context"
	"errors"

	"github.com/bYiyLi/NexumAgent/desktop/internal/lifecycle"
)

func (s *FoundationService) GetAgentMaterials(targetID, operationID, agentID, bootID, kind, resourceID, member string) (lifecycle.WorkspaceSnapshot, error) {
	c, err := s.lifecycleController()
	if err != nil {
		return lifecycle.WorkspaceSnapshot{}, err
	}
	return c.OnlineMaterialsContext(context.Background(), targetID, operationID, agentID, bootID, kind, resourceID, member)
}

func (s *FoundationService) PrepareMaterialRemoval(targetID, operationID, agentID, bootID, kind, resourceID string) (lifecycle.MaterialRemoval, error) {
	s.updateAdmission.RLock()
	defer s.updateAdmission.RUnlock()
	c, err := s.lifecycleController()
	if err != nil {
		return lifecycle.MaterialRemoval{}, err
	}
	return c.RemoveMaterial(targetID, operationID, agentID, bootID, "prepare", kind, resourceID, "")
}

func (s *FoundationService) ConfirmMaterialRemoval(targetID, operationID, agentID, bootID, kind, resourceID, token string) (lifecycle.MaterialRemoval, error) {
	s.updateAdmission.RLock()
	defer s.updateAdmission.RUnlock()
	c, err := s.lifecycleController()
	if err != nil {
		return lifecycle.MaterialRemoval{}, err
	}
	result, err := c.RemoveMaterial(targetID, operationID, agentID, bootID, "commit", kind, resourceID, token)
	if refreshErr := s.RefreshAgentMaterials(targetID, operationID, agentID, bootID); refreshErr != nil && err == nil {
		return result, nil
	}
	return result, err
}

// MaintainAgentSkill accepts only the exact currently observed installation and
// (for updates) the immutable target from the Desktop's own check.
func (s *FoundationService) MaintainAgentSkill(targetID, operationID, agentID, bootID, id, revision, action, target, commit string) (string, error) {
	s.updateAdmission.RLock()
	defer s.updateAdmission.RUnlock()
	c, err := s.lifecycleController()
	if err != nil {
		return "unavailable", err
	}
	s.materialsMu.Lock()
	monitor := s.materials
	if monitor == nil || monitor.key.TargetID != targetID || monitor.key.OperationID != operationID || monitor.key.AgentID != agentID || monitor.key.BootID != bootID {
		s.materialsMu.Unlock()
		return "changed", nil
	}
	view := monitor.snapshot()
	s.materialsMu.Unlock()
	matched := false
	for _, item := range view.Items {
		if item.ID != id || item.Kind != "skill" || item.Problem != "" || revision == "" || item.InstallRevision != revision {
			continue
		}
		matched = action == "remove" && target == "" && commit == "" || action == "update" && item.Notice == "update" && target != "" && commit != "" && item.AvailableRevision == target && item.AvailableCommit == commit
		break
	}
	if !matched {
		return "changed", nil
	}
	status := c.MaintainSkill(targetID, operationID, agentID, bootID, id, revision, action, target, commit)
	_ = s.RefreshAgentMaterials(targetID, operationID, agentID, bootID)
	return status, nil
}

func (s *FoundationService) GetAgentTelemetry(targetID, operationID, agentID, bootID string) (lifecycle.WorkspaceSnapshot, error) {
	c, err := s.lifecycleController()
	if err != nil {
		return lifecycle.WorkspaceSnapshot{}, err
	}
	return c.Telemetry(targetID, operationID, agentID, bootID)
}

func (s *FoundationService) GetAgentSystemEvents(targetID, operationID, agentID, bootID string) (lifecycle.WorkspaceSnapshot, error) {
	c, err := s.lifecycleController()
	if err != nil {
		return lifecycle.WorkspaceSnapshot{}, err
	}
	return c.SystemEvents(targetID, operationID, agentID, bootID)
}

func (s *FoundationService) OpenCloudAgent(targetID, operationID, agentID, bootID string) error {
	c, err := s.lifecycleController()
	if err != nil {
		return err
	}
	url, err := c.CloudAgentURL(targetID, operationID, agentID, bootID)
	if err != nil {
		return err
	}
	if s.openAgentBrowser == nil {
		return errors.New("browser unavailable")
	}
	return s.openAgentBrowser(url)
}
