package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

var version = "dev"
var assets fs.FS = os.DirFS(".")

type config struct {
	database string
	snapshot string
	addr     string
	level    slog.Level
}

func loadConfig(getenv func(string) string) (config, error) {
	port := getenv("JINVOICE_GO_PORT")
	if port == "" {
		port = "6100"
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		return config{}, errors.New("JINVOICE_GO_PORT must be between 1 and 65535")
	}
	cfg := config{addr: net.JoinHostPort("127.0.0.1", strconv.Itoa(int(n)))}
	cfg.snapshot = getenv("JINVOICE_GO_SNAPSHOT")
	cfg.database = getenv("JINVOICE_GO_DATABASE")
	if cfg.database != "" && cfg.snapshot != "" {
		return config{}, errors.New("choose either JINVOICE_GO_DATABASE or JINVOICE_GO_SNAPSHOT")
	}
	if v := getenv("JINVOICE_GO_LOG_LEVEL"); v != "" {
		if err := cfg.level.UnmarshalText([]byte(v)); err != nil {
			return config{}, fmt.Errorf("JINVOICE_GO_LOG_LEVEL: %w", err)
		}
	}
	return cfg, nil
}

func routes(start time.Time, db *sql.DB, writable bool) http.Handler {
	mux := http.NewServeMux()
	if db != nil {
		accountRoutes(mux, db, writable)
	}
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		status := "not_configured"
		if db != nil {
			status = "read_only"
			if writable {
				status = "ok"
			}
			if err := checkSchema(r.Context(), db); err != nil {
				slog.Error("snapshot check failed", "error", err)
				status = "error"
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		state, sfu := "not_ready", "not_configured"
		if status == "ok" && publicRTC != nil {
			state, sfu = "ok", "ready"
		} else {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		err := json.NewEncoder(w).Encode(map[string]any{
			"status":   state,
			"version":  version,
			"uptime":   time.Since(start).Seconds(),
			"database": map[string]string{"status": status},
			"sfu":      map[string]string{"status": sfu, "engine": "pion"},
		})
		if err != nil {
			slog.Error("write health response", "error", err)
		}
	})
	if publicRTC != nil {
		mux.HandleFunc("GET /api/voice-engine", func(w http.ResponseWriter, r *http.Request) { respond(w, 200, map[string]any{"goReady": true}) })
		public, err := fs.Sub(assets, "public")
		if err != nil {
			panic(err)
		}
		mux.Handle("GET /", http.FileServerFS(public))
	}
	return mux
}

func serve(ctx context.Context, listener net.Listener, db *sql.DB, writable bool) error {
	server := &http.Server{
		Handler:           routes(time.Now(), db, writable),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       2 * time.Minute,
		WriteTimeout:      4 * time.Minute,
		IdleTimeout:       time.Minute,
		ErrorLog:          slog.NewLogLogger(slog.Default().Handler(), slog.LevelError),
	}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	slog.Info("listening", "address", listener.Addr().String(), "version", version)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		slog.Info("shutting down")
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			return errors.Join(err, server.Close())
		}
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func run() error {
	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		return err
	}
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "init":
			return initialize(cfg.database, assets, "migrations")
		case "check":
			return checkHTTP(cfg.addr)
		default:
			return errors.New("unknown command")
		}
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: cfg.level})))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var db *sql.DB
	writable := cfg.database != ""
	if cfg.snapshot != "" || writable {
		path := cfg.snapshot
		if writable {
			path = cfg.database
		}
		db, err = openDatabase(ctx, path, writable)
		if err != nil {
			return fmt.Errorf("open account database: %w", err)
		}
		defer db.Close()
	}
	if os.Getenv("JINVOICE_RUNTIME") == "production" {
		if !writable {
			return errors.New("production requires an existing writable database")
		}
		if _, err := fs.Stat(assets, "public/index.html"); err != nil {
			return err
		}
		for _, query := range []string{"SELECT ownerId,ownerGuestId,isLocked FROM Room LIMIT 0", "SELECT deletedAt,imageData FROM Message LIMIT 0", "SELECT backgroundMediaLibrary FROM SiteAppearance LIMIT 0"} {
			rows, err := db.QueryContext(ctx, query)
			if err != nil {
				return err
			}
			if err = rows.Close(); err != nil {
				return err
			}
		}
		closeRTC, err := startRTC()
		if err != nil {
			return err
		}
		defer closeRTC()
		goCookie = "jinvoice_session"
		if version == "dev" && os.Getenv("JINVOICE_VERSION") != "" {
			version = os.Getenv("JINVOICE_VERSION")
		}
	}
	listener, err := net.Listen("tcp4", cfg.addr)
	if err != nil {
		return err
	}
	return serve(ctx, listener, db, writable)
}

func main() {
	if err := run(); err != nil {
		slog.Error("server failed", "error", err)
		os.Exit(1)
	}
}
