package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/crypto/bcrypt"
	"io/fs"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// Only explicit init may create a database. Never replay bootstrap SQL on an existing volume.
func initialize(path string, source fs.FS, dir string) error {
	files, err := fs.Glob(source, dir+"/*/migration.sql")
	if err != nil || len(files) == 0 {
		return errors.New("missing schema migrations")
	}
	if path == "" {
		return errors.New("database path required")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(path)
		}
	}()
	if err = f.Close(); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, file := range files {
		b, err := fs.ReadFile(source, file)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(string(b)); err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
	}
	now := time.Now().UnixMilli()
	if _, err := tx.Exec("INSERT INTO SiteAppearance(id,updatedAt) VALUES(1,?)", now); err != nil {
		return err
	}
	if email := strings.ToLower(strings.TrimSpace(os.Getenv("ADMIN_EMAIL"))); email != "" {
		password := os.Getenv("ADMIN_PASSWORD")
		if !emailPattern.MatchString(email) || len(password) < 8 {
			return errors.New("invalid bootstrap admin")
		}
		hash, err := bcrypt.GenerateFromPassword([]byte(password), 12)
		if err != nil {
			return err
		}
		id, err := randomID()
		if err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO User(id,email,passwordHash,displayName,isAdmin,updatedAt) VALUES(?,?,?,'admin',1,?)", id, email, string(hash), now); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	return nil
}

func checkHTTP(addr string) error {
	client := http.Client{Timeout: 5 * time.Second}
	for _, route := range []string{"/", "/api/health", "/api/site-appearance", "/api/auth/session"} {
		res, err := client.Get("http://" + addr + route)
		if err != nil {
			return err
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("%s: %s", route, res.Status)
		}
	}
	return nil
}

func (h *hub) metrics(mux *http.ServeMux) {
	allowed := strings.Fields("room_join_succeeded room_join_failed socket_reconnected audio_recovery_succeeded audio_recovery_failed device_switch_succeeded device_switch_failed audio_quality_degraded audio_quality_recovered audio_preview_failed audio_calibration_completed")
	start := time.Now()
	var mu sync.Mutex
	type counter struct {
		count, samples int
		total, peak    float64
	}
	data := map[string]counter{}
	mux.HandleFunc("POST /api/telemetry", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Name       string
			DurationMs *float64
		}
		if !localRequest(r) || json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&in) != nil || !slices.Contains(allowed, in.Name) {
			problem(w, 400, "Invalid metric")
			return
		}
		mu.Lock()
		v := data[in.Name]
		v.count++
		if d := in.DurationMs; d != nil && *d >= 0 && *d <= 600000 {
			v.samples++
			v.total += *d
			v.peak = max(v.peak, *d)
		}
		data[in.Name] = v
		mu.Unlock()
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET /api/admin/metrics", h.adminOnly(func(w http.ResponseWriter, r *http.Request, _ *user) error {
		result := map[string]any{}
		mu.Lock()
		for k, v := range data {
			result[k] = map[string]any{"count": v.count, "averageDurationMs": v.total / float64(max(1, v.samples)), "maxDurationMs": v.peak}
		}
		mu.Unlock()
		respond(w, 200, map[string]any{"metrics": result, "startedAt": start})
		return nil
	}))
}
