package lifecycle

import (
	"errors"
	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
	"testing"
)

func TestRepairResultClassifiesOnlyVerifiedCodes(t *testing.T) {
	for _, c := range []struct {
		r    environment.Result
		want string
	}{{environment.Result{OutcomeKnown: true, Started: true, ExitCode: 0}, ""}, {environment.Result{OutcomeKnown: true, Started: true, ExitCode: 2, Stderr: "NEXUM_DESKTOP_ERROR:repair_release_hash_mismatch\r\n"}, "repair_release_hash_mismatch"}, {environment.Result{OutcomeKnown: true, Started: true, ExitCode: 2, Stderr: "NEXUM_DESKTOP_ERROR:secret-path"}, "repair_outcome_unconfirmed"}, {environment.Result{Started: true}, "repair_outcome_unconfirmed"}, {environment.Result{}, "repair_command_not_started"}} {
		err := repairResult(c.r, nil)
		got := ""
		if err != nil {
			got = err.Error()
		}
		if got != c.want {
			t.Fatalf("%+v: %s want %s", c.r, got, c.want)
		}
	}
}
func TestReconcileRepairPartialAndUnknown(t *testing.T) {
	before := outcome("repair", "uninstalled", Facts{AgentID: "agent-1", Program: "missing"})
	after := outcome("repair", "service_missing", Facts{AgentID: "agent-1", Program: "present"})
	partial := reconcileRepairOutcome(before, after, "uninstalled", "agent-1", errors.New("service_registration_unconfirmed"))
	if partial.Stage != "repair" || partial.Reason != "service_missing" || partial.Diagnostic != "service_registration_unconfirmed" {
		t.Fatalf("partial %+v", partial)
	}
	unknown := reconcileRepairOutcome(before, after, "uninstalled", "agent-1", errors.New("repair_outcome_unconfirmed"))
	if unknown.Stage != "unknown" {
		t.Fatalf("unknown %+v", unknown)
	}
	after.Facts.AgentID = "agent-2"
	mismatch := reconcileRepairOutcome(before, after, "uninstalled", "agent-1", nil)
	if mismatch.Stage != "blocked" || mismatch.Reason != "management_identity_mismatch" {
		t.Fatalf("mismatch %+v", mismatch)
	}
}

func TestRepairUnconfirmedSSHAdmissionDoesNotAuthorizeCleanup(t *testing.T) {
	result := environment.Result{}
	if mutationExitKnown(result, environment.ErrUnknownOutcome) {
		t.Fatal("unknown remote admission authorized cleanup")
	}
	if got := repairResult(result, environment.ErrUnknownOutcome); got == nil || got.Error() != "repair_outcome_unconfirmed" {
		t.Fatalf("unknown admission: %v", got)
	}
	if !mutationExitKnown(result, errors.New("local executable missing")) {
		t.Fatal("known local admission failure should permit cleanup")
	}
	if !mutationExitKnown(environment.Result{Started: true, OutcomeKnown: true, ExitCode: 2}, nil) {
		t.Fatal("known terminal failure should permit cleanup")
	}
}
func TestRepairRejectsChangedIdentityBeforeServiceMutation(t *testing.T) {
	facts := validTestFacts()
	facts.Service = "missing"
	rt := &repairedServiceRuntime{fixtureRuntime: &fixtureRuntime{f: facts}}
	c := New(func(string) (environment.Runtime, error) { return rt, nil }, "development", "https://example.test")
	defer c.Close()
	if _, err := c.Check("local"); err != nil {
		t.Fatal(err)
	}
	initial := awaitStage(t, c, "local", "repair", false)
	rt.mu.Lock()
	rt.f.AgentID = "agent-other"
	rt.mu.Unlock()
	if _, err := c.Repair("local", initial.OperationID, initial.Revision); err != nil {
		t.Fatal(err)
	}
	got := awaitStage(t, c, "local", "blocked", false)
	if got.Reason != "management_identity_mismatch" {
		t.Fatalf("got %+v", got)
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.repairCalls != 0 {
		t.Fatal("repair executed against changed Agent")
	}
}
