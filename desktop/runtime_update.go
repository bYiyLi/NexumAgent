package main

import (
	"errors"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/updater"
)

const desktopUpdateInterval = 5 * time.Minute

func (b *bootstrapController) startUpdateWatch() {
	if !b.config.Enabled {
		return
	}
	b.watchOnce.Do(func() {
		b.mu.Lock()
		if b.ctx.Err() != nil {
			b.mu.Unlock()
			return
		}
		b.watchers.Add(1)
		b.mu.Unlock()
		go func() {
			defer b.watchers.Done()
			ticker := time.NewTicker(desktopUpdateInterval)
			defer ticker.Stop()
			for {
				select {
				case <-b.ctx.Done():
					return
				case <-ticker.C:
					b.checkRuntimeUpdate()
				}
			}
		}()
	})
}

// Runtime discovery only records a verified requirement. The existing signed
// version floor is never erased by a missing, older or unreachable target.
func (b *bootstrapController) checkRuntimeUpdate() {
	if !b.liveMu.TryLock() {
		return
	}
	defer b.liveMu.Unlock()
	if b.ctx.Err() != nil || !b.config.Enabled || b.snapshot().Phase != "ready" {
		return
	}
	signed, discoverErr := b.source.Discover(b.ctx, b.config.Profile, b.config.Version, b.config.Key)
	if b.ctx.Err() != nil {
		return
	}
	unlock, e := b.config.Lock()
	if e != nil {
		b.logRuntimeUpdateError(e)
		return
	}
	defer unlock()
	state, e := b.config.Load()
	if e != nil {
		b.logRuntimeUpdateError(e)
		return
	}
	if discoverErr == nil && signed != nil {
		next, err := b.config.Require(*signed)
		if err == nil {
			state = next
		} else {
			discoverErr = err
		}
	}
	target := ""
	if state != nil {
		m, err := b.config.Manifest(*state)
		if err != nil {
			b.logRuntimeUpdateError(err)
			return
		}
		cmp, err := updater.CompareVersions(m.Version, b.config.Version)
		if err != nil {
			b.logRuntimeUpdateError(err)
			return
		}
		if cmp > 0 {
			target = m.Version
		}
	}
	kind := "current"
	if discoverErr != nil {
		b.logRuntimeUpdateError(discoverErr)
		if errors.Is(discoverErr, updater.ErrNetwork) {
			kind = "offline"
		} else {
			kind = "untrusted"
		}
	}
	if target != "" {
		kind = "pending"
	}
	if old := b.snapshot(); old.Phase == "ready" && (old.TargetVersion != target || old.UpdateCheck != kind) {
		b.publish(func(s *BootstrapSnapshot) { s.TargetVersion = target; s.UpdateCheck = kind })
	}
}

func (b *bootstrapController) logRuntimeUpdateError(err error) {
	if b.log != nil {
		b.log.Warn("desktop runtime update check unavailable", "error", err)
	}
}

// This is called under the write side of updateAdmission. All business
// mutations take its read side before checking ready; asynchronous operations
// also retain their own busy flag until they actually settle.
func (s *FoundationService) desktopUpdateBusy() bool {
	s.lifecycleMu.Lock()
	c := s.lifecycle
	s.lifecycleMu.Unlock()
	if c != nil && c.BusyForDesktopUpdate() {
		return true
	}
	s.envMu.Lock()
	m := s.environments
	s.envMu.Unlock()
	if m != nil && m.BusyForDesktopUpdate() {
		return true
	}
	s.capabilityMu.Lock()
	defer s.capabilityMu.Unlock()
	if len(s.capabilityActions) != 0 {
		return true
	}
	for _, entry := range s.capabilityMaintenance {
		if !maintenanceTerminal(entry.progress.Status) {
			return true
		}
	}
	return false
}

// The renderer supplies only the version it displayed. The persisted signed
// state, profile and platform remain authoritative. No arbitrary command/URL.
func (s *FoundationService) RestartForUpdate(target string) error {
	b := s.bootstrap
	if b == nil || b.quit == nil {
		return errors.New("desktop_update_unavailable")
	}
	if !s.updateAdmission.TryLock() {
		return errors.New("desktop_update_busy")
	}
	defer s.updateAdmission.Unlock()
	if !b.liveMu.TryLock() {
		return errors.New("desktop_update_busy")
	}
	defer b.liveMu.Unlock()
	if s.desktopUpdateBusy() {
		return errors.New("desktop_update_busy")
	}
	b.mu.Lock()
	if b.ctx.Err() != nil || b.running || s.store == nil || !b.config.Enabled || b.state.Phase != "ready" || b.state.UpdateCheck != "pending" || target == "" || b.state.TargetVersion != target {
		b.mu.Unlock()
		return errors.New("desktop_update_unavailable")
	}
	b.running = true
	b.workers.Add(1)
	b.state.Phase = "checking"
	b.state.UpdateCheck = "required"
	b.state.CanQuit = false
	b.state.Revision++
	rev := b.state.Revision
	b.mu.Unlock()
	if b.emit != nil && b.ctx.Err() == nil {
		b.emit(rev)
	}
	go func() {
		defer b.workers.Done()
		defer func() { b.mu.Lock(); b.running = false; b.mu.Unlock() }()
		b.runLiveUpdate()
	}()
	return nil
}

func (b *bootstrapController) runLiveUpdate() {
	release, e := b.config.Lock()
	if e != nil {
		b.updateFailure(e)
		return
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	state, e := b.config.Load()
	if e == nil {
		state, e = b.config.Reconcile(state)
	}
	if e != nil || state == nil {
		if e == nil {
			e = updater.ErrRecovery
		}
		b.updateFailure(e)
		return
	}
	m, e := b.config.Manifest(*state)
	if e != nil {
		b.updateFailure(e)
		return
	}
	cmp, e := updater.CompareVersions(m.Version, b.config.Version)
	if target := b.snapshot().TargetVersion; target != "" && m.Version != target {
		b.updateFailure(updater.ErrTrust)
		return
	}
	if e != nil || cmp <= 0 {
		b.updateFailure(updater.ErrTrust)
		return
	}
	if state.Phase == "installFailed" || state.Phase == "permission" {
		phase, code := "failed", "installation"
		if state.Phase == "permission" {
			phase, code = "permissionFailed", "permission"
		}
		b.fail(phase, code, errors.New(state.Error), false, true)
		return
	}
	b.installRequired(state, &release)
}
