package lifecycle

import (
	"context"
	_ "embed"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
)

// These commands run in the installation target's account. A Desktop managing
// an SSH target never reads the cached binary into the local process.
//
//go:embed target_artifact_cache.pl
var targetArtifactCachePOSIX string

//go:embed target_artifact_cache.ps1
var targetArtifactCacheWindows string

func restoreTargetArtifactCache(ctx context.Context, rt environment.Runtime, profile string, expected artifact) (string, func(), bool) {
	path, cleanup, err := newTargetStage(ctx, rt, expected.Name)
	if err != nil {
		return "", nil, false
	}
	if runTargetArtifactCache(ctx, rt, "restore", profile, path, expected) &&
		verifyTargetArtifact(ctx, rt, path, expected) == nil {
		return path, cleanup, true
	}
	cleanup()
	return "", nil, false
}

func runTargetArtifactCache(ctx context.Context, rt environment.Runtime, action, profile, path string, expected artifact) bool {
	if ctx.Err() != nil {
		return false
	}
	size := strconv.FormatInt(expected.Size, 10)
	var command environment.Command
	switch rt.Identity().Platform {
	case "windows":
		script := fmt.Sprintf("& {\n%s\n} %s %s %s %s %s %s", targetArtifactCacheWindows, psLiteral(action), psLiteral(profile), psLiteral(path), psLiteral(expected.Name), size, psLiteral(expected.SHA256))
		// Keep the encoded Windows SSH command short. Send the helper and its
		// arguments via stdin, using explicit UTF-8 for non-ASCII target paths.
		command = environment.Command{
			Program: "powershell.exe",
			Args: []string{"-NoProfile", "-NonInteractive", "-Command",
				"& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))"},
			Stdin: strings.NewReader(base64.StdEncoding.EncodeToString([]byte(script))),
		}
	case "darwin", "linux":
		command = environment.Command{
			Program: "perl",
			Args:    []string{"-", action, profile, path, expected.Name, size, expected.SHA256},
			Stdin:   strings.NewReader(targetArtifactCachePOSIX),
		}
	default:
		return false
	}
	result, err := rt.Run(ctx, command)
	return err == nil && ctx.Err() == nil && result.OutcomeKnown && !result.Truncated &&
		result.ExitCode == 0 && strings.TrimSpace(result.Stdout) == "nexum_artifact_cached"
}
