package capabilitywatch

import (
	"strings"
	"testing"
)

func TestMCPToggleRevision(t *testing.T) {
	rev := strings.Repeat("a", 64)
	off, on := false, true
	for _, tc := range []struct {
		name            string
		fact            Fact
		enable, disable string
	}{
		{"registered", Fact{Type: "mcp", Revision: rev, State: "disabled", SourceEnabled: &off}, rev, ""},
		{"legacy", Fact{Type: "mcp", Revision: rev, State: "disabled"}, "", ""},
		{"unknown", Fact{Type: "mcp", Revision: rev, State: "unknown", SourceEnabled: &off}, "", ""},
		{"pending", Fact{Type: "mcp", Revision: rev, State: "disabled", SourceEnabled: &off, PendingConfig: true}, "", ""},
		{"active", Fact{Type: "mcp", Revision: rev, State: "active", SourceEnabled: &on}, "", rev},
		{"failed", Fact{Type: "mcp", Revision: rev, State: "failed", SourceEnabled: &on}, "", rev},
		{"npm collapsed", Fact{Type: "npm", State: "failed", ExtensionRevision: rev, ExtensionState: "enabled"}, "", rev},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.fact.ToggleRevision("enable") != tc.enable || tc.fact.ToggleRevision("disable") != tc.disable {
				t.Fatal("unexpected toggle revision")
			}
		})
	}
}
