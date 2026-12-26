package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestConfig(t *testing.T) {
	env := map[string]string{}
	get := func(k string) string { return env[k] }
	cfg, err := loadConfig(get)
	if err != nil || cfg.addr != "127.0.0.1:6100" || cfg.level != slog.LevelInfo {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	for _, port := range []string{"0", "65536", "-1", "0.0.0.0:80"} {
		env["JINVOICE_GO_PORT"] = port
		if _, err := loadConfig(get); err == nil {
			t.Fatalf("accepted port %q", port)
		}
	}
	env["JINVOICE_GO_PORT"] = "6111"
	env["JINVOICE_GO_LOG_LEVEL"] = "bad"
	if _, err := loadConfig(get); err == nil {
		t.Fatal("accepted invalid level")
	}
	env["JINVOICE_GO_LOG_LEVEL"] = "debug"
	cfg, err = loadConfig(get)
	if err != nil || cfg.addr != "127.0.0.1:6111" || cfg.level != slog.LevelDebug {
		t.Fatalf("override: %+v %v", cfg, err)
	}
}

func TestLifecycle(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, listener, nil, false) }()
	client := http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	for path, want := range map[string]int{"/livez": 204, "/api/health": 503, "/api/auth/session": 404} {
		res, err := client.Get("http://" + listener.Addr().String() + path)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != want {
			t.Errorf("%s: got %d, want %d", path, res.StatusCode, want)
		}
		if path == "/api/health" {
			var h struct {
				Status, Version string
				Database, SFU   struct{ Status string }
			}
			if err := json.NewDecoder(res.Body).Decode(&h); err != nil || h.Status != "not_ready" || h.Version != version ||
				h.Database.Status != "not_configured" || h.SFU.Status != "not_configured" {
				t.Errorf("health: %+v %v", h, err)
			}
		}
		if _, err := io.Copy(io.Discard, res.Body); err != nil {
			t.Error(err)
		}
		if err := res.Body.Close(); err != nil {
			t.Error(err)
		}
	}
	client.CloseIdleConnections()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(7 * time.Second):
		t.Fatal("shutdown timed out")
	}
}
