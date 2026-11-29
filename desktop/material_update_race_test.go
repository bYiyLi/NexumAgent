package main

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/lifecycle"
)

type changingMaterialReader struct{ reads atomic.Int32 }

func (r *changingMaterialReader) OnlineMaterialsContext(context.Context, string, string, string, string, string, string, string) (lifecycle.WorkspaceSnapshot, error) {
	revision := "new"
	if r.reads.Add(1) == 1 {
		revision = "old"
	}
	return lifecycle.WorkspaceSnapshot{Materials: &lifecycle.MaterialsView{List: &lifecycle.MaterialList{
		Complete: true, Items: []lifecycle.MaterialItem{{ID: "skill", Kind: "skill", Name: "fixture", Source: "personal", Revision: revision}},
	}}}, nil
}

func (r *changingMaterialReader) SkillEvidence(_ context.Context, _, _, _, _ string, missingOnly bool) ([]lifecycle.SkillEvidence, error) {
	if missingOnly {
		return []lifecycle.SkillEvidence{}, nil
	}
	return []lifecycle.SkillEvidence{{ID: "skill"}}, nil
}

func (r *changingMaterialReader) MaterialsOnline(string, string, string, string) bool { return true }

func TestMaterialMonitorRetriesUpdateCheckAfterInventoryChanges(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader := &changingMaterialReader{}
	var checks atomic.Int32
	m := &materialMonitor{key: MaterialOverview{TargetID: "local"}, refresh: make(chan struct{}, 1),
		checkUpdates: func(context.Context, []lifecycle.SkillEvidence) map[string]skillUpdate {
			checks.Add(1)
			return map[string]skillUpdate{"skill": {notice: "update", checked: true, available: "new-upstream"}}
		}}
	done := make(chan struct{})
	go func() { m.run(ctx, reader); close(done) }()
	deadline := time.After(3 * time.Second)
	for {
		value := m.snapshot()
		if checks.Load() >= 2 && len(value.Items) == 1 && value.Items[0].Revision == "new" && value.Items[0].Notice == "update" {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("update check was not retried after an inventory change: checks=%d snapshot=%+v", checks.Load(), value)
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	<-done
}

type changingSkillTreeReader struct{ changed atomic.Bool }

func (r *changingSkillTreeReader) OnlineMaterialsContext(context.Context, string, string, string, string, string, string, string) (lifecycle.WorkspaceSnapshot, error) {
	return lifecycle.WorkspaceSnapshot{Materials: &lifecycle.MaterialsView{List: &lifecycle.MaterialList{
		Complete: true, Items: []lifecycle.MaterialItem{{ID: "skill", Kind: "skill", Name: "fixture", Source: "personal", Revision: "same-SKILL.md"}},
	}}}, nil
}
func (r *changingSkillTreeReader) SkillEvidence(context.Context, string, string, string, string, bool) ([]lifecycle.SkillEvidence, error) {
	if r.changed.Load() {
		return []lifecycle.SkillEvidence{}, nil
	}
	return []lifecycle.SkillEvidence{{ID: "skill", Installed: "original-tree"}}, nil
}
func (r *changingSkillTreeReader) MaterialsOnline(string, string, string, string) bool { return true }
func (r *changingSkillTreeReader) SkillMaintenanceAvailable(string, string, string, string) bool {
	return true
}

func TestMaterialMonitorInvalidatesCachedUpdateWhenOnlySkillTreeChanges(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader := &changingSkillTreeReader{}
	m := &materialMonitor{key: MaterialOverview{TargetID: "local"}, refresh: make(chan struct{}, 1),
		checkUpdates: func(context.Context, []lifecycle.SkillEvidence) map[string]skillUpdate {
			return map[string]skillUpdate{"skill": {notice: "update", checked: true, available: "upstream", revision: "approved-tree", commit: "commit"}}
		}}
	done := make(chan struct{})
	go func() { m.run(ctx, reader); close(done) }()
	wait := func(want string) {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			view := m.snapshot()
			if len(view.Items) == 1 && view.Items[0].UpdateCheck == want {
				return
			}
			select {
			case <-deadline:
				t.Fatalf("wanted %s, got %+v", want, view)
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	wait("checked")
	reader.changed.Store(true)
	m.requestRefresh()
	wait("unknown")
	item := m.snapshot().Items[0]
	if item.InstallRevision != "" || item.AvailableCommit != "" || item.Notice == "update" {
		t.Fatalf("stale confirmation survived changed auxiliary tree: %+v", item)
	}
	cancel()
	<-done
}
