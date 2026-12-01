package lifecycle

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bYiyLi/NexumAgent/desktop/internal/environment"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

func TestTargetNativeReleaseReusesVerifiedTemporaryArtifact(t *testing.T) {
	t.Run("Local", func(t *testing.T) {
		temp := t.TempDir()
		for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
			t.Setenv(key, temp)
		}
		checkTargetArtifactCache(t, localTarget(t), temp)
	})
	t.Run("SSH", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("the fixture executes commands in a Unix login shell")
		}
		temp := t.TempDir()
		t.Setenv("TMPDIR", t.TempDir())
		checkTargetArtifactCache(t, sshCacheTarget(t, temp), temp)
	})
}

func checkTargetArtifactCache(t *testing.T, target *isolatedLocalRuntime, temp string) {
	t.Helper()
	name := "nexum-agent-" + target.identity.Platform + "-" + target.identity.Arch
	if runtime.GOOS == "windows" {
		name += ".exe"
		target.onRun = func(command environment.Command, result environment.Result, err error) {
			if command.Program == "powershell.exe" && len(command.Args) > 0 {
				last := command.Args[len(command.Args)-1]
				if strings.Contains(last, "ComputeHash") || strings.Contains(last, "ScriptBlock]::Create") {
					t.Logf("Windows artifact helper: exit=%d known=%t truncated=%t stdout=%q stderr=%q error=%v", result.ExitCode, result.OutcomeKnown, result.Truncated, result.Stdout, result.Stderr, err)
				}
			}
		}
	}
	target.denyRead = name
	var mu sync.Mutex
	body := []byte("native agent package A")
	version := "1.2.3"
	interrupted := false
	gets := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.URL.Path {
		case "/agent/native/manifest.json":
			sum := sha256.Sum256(body)
			_ = json.NewEncoder(w).Encode(manifest{Version: version, Artifacts: []artifact{{
				OS: target.identity.Platform, Arch: target.identity.Arch, Name: name,
				SHA256: hex.EncodeToString(sum[:]), Size: int64(len(body)),
			}}})
		case "/agent/native/" + name:
			gets++
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			if interrupted {
				_, _ = w.Write(body[:len(body)/2])
			} else {
				_, _ = w.Write(body)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	ctx := context.Background()

	assertGETs := func(want int) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if gets != want {
			t.Fatalf("artifact GETs = %d, want %d", gets, want)
		}
	}
	acquire := func(phase, mode string) string {
		t.Helper()
		gotVersion, path, cleanup, err := stageVerifiedNativeRelease(ctx, target, server.URL, "development", mode, nil)
		if err != nil {
			t.Fatalf("%s: %v", phase, err)
		}
		defer cleanup()
		relative, relativeErr := filepath.Rel(target.identity.Home, filepath.FromSlash(path))
		if gotVersion != version || relativeErr != nil || !strings.HasPrefix(relative, ".nexum-desktop-install-") {
			t.Fatalf("unexpected staging: version = %q, path = %q", gotVersion, path)
		}
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, body) {
			t.Fatalf("staged artifact = %q, err = %v", got, err)
		}
		return path
	}

	first := acquire("cold", "repair")
	assertGETs(1)
	if _, err := os.Stat(first); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stage was not cleaned up: %v", err)
	}
	slots, err := filepath.Glob(filepath.Join(temp, "nexum-artifacts-*", "development", name))
	if err != nil || len(slots) != 1 {
		t.Fatalf("expected one persistent slot, got %v, %v", slots, err)
	}
	slot := slots[0]
	second := acquire("warm", "install")
	assertGETs(1)
	if first == second {
		t.Fatal("cache hit reused the prior installation stage")
	}

	original := body
	mu.Lock()
	interrupted = true
	version = "1.2.4"
	body = []byte("native agent package B")
	mu.Unlock()
	if _, _, cleanup, err := stageVerifiedNativeRelease(ctx, target, server.URL, "development", "repair", nil); err == nil {
		cleanup()
		t.Fatal("incomplete release unexpectedly staged")
	}
	assertGETs(2)
	if got, err := os.ReadFile(slot); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("incomplete transfer replaced existing cache: %q, %v", got, err)
	}

	mu.Lock()
	interrupted = false
	mu.Unlock()
	acquire("new-version", "repair")
	assertGETs(3)
	if err := os.WriteFile(slot, bytes.Repeat([]byte{'z'}, len(body)), 0600); err != nil {
		t.Fatal(err)
	}
	acquire("corrupt-cache", "repair")
	assertGETs(4)
	acquire("recovered-cache", "repair")
	assertGETs(4)
}

func sshCacheTarget(t *testing.T, temp string) *isolatedLocalRuntime {
	t.Helper()
	home := t.TempDir()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	host, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	password := rand.Text()
	config := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, given []byte) (*ssh.Permissions, error) {
		if conn.User() == "fixture" && string(given) == password {
			return nil, nil
		}
		return nil, errors.New("fixture authentication rejected")
	}}
	config.AddHostKey(host)
	done := make(chan struct{})
	go func() {
		defer close(done)
		raw, err := listener.Accept()
		if err != nil {
			return
		}
		defer raw.Close()
		stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
		defer stop()
		conn, channels, requests, err := ssh.NewServerConn(raw, config)
		if err != nil {
			return
		}
		defer conn.Close()
		go ssh.DiscardRequests(requests)
		var sessions sync.WaitGroup
		for incoming := range channels {
			if incoming.ChannelType() != "session" {
				_ = incoming.Reject(ssh.UnknownChannelType, "fixture accepts sessions only")
				continue
			}
			ch, commands, err := incoming.Accept()
			if err != nil {
				continue
			}
			sessions.Go(func() { runCacheFixtureSession(ctx, ch, commands, home, temp) })
		}
		sessions.Wait()
	}()
	t.Cleanup(func() {
		cancel()
		_ = listener.Close()
		<-done
	})
	port := listener.Addr().(*net.TCPAddr).Port
	target, err := environment.Dial(ctx, environment.SSHConfig{Host: "127.0.0.1", Port: port, Username: "fixture", AuthType: "password"}, environment.Secret{Password: password}, func(key ssh.PublicKey) error {
		if !bytes.Equal(key.Marshal(), host.PublicKey().Marshal()) {
			return errors.New("unexpected fixture host key")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = target.Close() })
	return &isolatedLocalRuntime{Runtime: target, identity: target.Identity()}
}

func runCacheFixtureSession(ctx context.Context, ch ssh.Channel, requests <-chan *ssh.Request, home, temp string) {
	defer ch.Close()
	for request := range requests {
		switch request.Type {
		case "subsystem":
			var payload struct{ Name string }
			if ssh.Unmarshal(request.Payload, &payload) != nil || payload.Name != "sftp" {
				_ = request.Reply(false, nil)
				return
			}
			_ = request.Reply(true, nil)
			if server, err := sftp.NewServer(ch); err == nil {
				defer server.Close()
				_ = server.Serve()
			}
			return
		case "exec":
			var payload struct{ Command string }
			if ssh.Unmarshal(request.Payload, &payload) != nil {
				_ = request.Reply(false, nil)
				return
			}
			_ = request.Reply(true, nil)
			cmd := exec.CommandContext(ctx, "/bin/sh", "-c", payload.Command)
			cmd.Dir = home
			cmd.Env = append(cmd.Environ(), "HOME="+home, "TMPDIR="+temp)
			cmd.Stdin, cmd.Stdout, cmd.Stderr = ch, ch, ch.Stderr()
			cmd.WaitDelay = time.Second
			code := uint32(0)
			if err := cmd.Run(); err != nil {
				code = 1
				var exit *exec.ExitError
				if errors.As(err, &exit) {
					code = uint32(exit.ExitCode())
				}
			}
			_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
			return
		default:
			_ = request.Reply(false, nil)
		}
	}
}
