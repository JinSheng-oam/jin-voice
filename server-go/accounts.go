package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type user struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	IsAdmin     bool   `json:"isAdmin"`
}

type member struct {
	user
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

func openSnapshot(ctx context.Context, path string) (*sql.DB, error) {
	return openDatabase(ctx, path, false)
}

func openDatabase(ctx context.Context, path string, writable bool) (*sql.DB, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	path = filepath.ToSlash(path)
	if strings.HasPrefix(path, "//") {
		return nil, errors.New("local snapshot required")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("expected a SQLite file")
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1"}
	if writable {
		uri.RawQuery = "mode=rw&_pragma=busy_timeout(3000)&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
	}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := checkSchema(ctx, db); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	if writable {
		rows, err := db.QueryContext(ctx, "SELECT u.passwordHash,s.id,s.createdAt,s.lastSeenAt FROM User u,Session s LIMIT 0")
		if err != nil {
			return nil, errors.Join(err, db.Close())
		}
		if err := rows.Close(); err != nil {
			return nil, errors.Join(err, db.Close())
		}
	}
	return db, nil
}

const sessionQuery = `SELECT u.id,u.email,u.displayName,u.isAdmin,CAST(s.expiresAt AS TEXT)
	FROM Session s JOIN User u ON u.id=s.userId WHERE s.tokenHash=?`
const membersQuery = `SELECT id,email,displayName,isAdmin,CAST(createdAt AS TEXT),CAST(updatedAt AS TEXT)
	FROM User ORDER BY isAdmin DESC,createdAt ASC`

func checkSchema(ctx context.Context, db *sql.DB) error {
	for query, args := range map[string][]any{sessionQuery: {""}, membersQuery: nil} {
		rows, err := db.QueryContext(ctx, query+" LIMIT 0", args...)
		if err != nil {
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}
	}
	return nil
}

// Prisma writes milliseconds, while SQLite CURRENT_TIMESTAMP defaults are UTC text.
func timestamp(raw string) (time.Time, error) {
	if len(raw) == 13 {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil {
			return time.UnixMilli(ms).UTC(), nil
		}
	}
	for _, layout := range []string{time.DateTime, time.RFC3339Nano} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC(), nil
		}
	}
	return time.Time{}, errors.New("invalid account timestamp")
}

func sessionUser(r *http.Request, db *sql.DB, refresh http.ResponseWriter, writable bool) (*user, error) {
	name := "jinvoice_session"
	if writable {
		name = goCookie
	}
	cookie, err := r.Cookie(name)
	if errors.Is(err, http.ErrNoCookie) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if len(cookie.Value) != 64 {
		return nil, nil
	}
	if _, err := hex.DecodeString(cookie.Value); err != nil {
		return nil, nil
	}
	hash := sha256.Sum256([]byte(cookie.Value))
	var u user
	var raw string
	err = db.QueryRowContext(r.Context(), sessionQuery, hex.EncodeToString(hash[:])).Scan(&u.ID, &u.Email, &u.DisplayName, &u.IsAdmin, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	expiry, err := timestamp(raw)
	if err != nil {
		return nil, err
	}
	if !expiry.After(time.Now()) {
		return nil, nil
	}
	if writable && refresh != nil && time.Until(expiry) <= 6*time.Hour {
		now := time.Now()
		next := now.Add(sessionTTL)
		result, err := db.ExecContext(r.Context(), "UPDATE Session SET expiresAt=?,lastSeenAt=? WHERE tokenHash=?", next.UnixMilli(), now.UnixMilli(), hex.EncodeToString(hash[:]))
		if err != nil {
			return nil, err
		}
		if n, err := result.RowsAffected(); err != nil || n == 0 {
			return nil, err
		}
		setCookie(refresh, r, cookie.Value, next)
	}
	return &u, nil
}

func listMembers(ctx context.Context, db *sql.DB) ([]member, error) {
	rows, err := db.QueryContext(ctx, membersQuery)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	users := []member{}
	for rows.Next() {
		var m member
		var created, updated string
		if err := rows.Scan(&m.ID, &m.Email, &m.DisplayName, &m.IsAdmin, &created, &updated); err != nil {
			return nil, err
		}
		c, err := timestamp(created)
		if err != nil {
			return nil, err
		}
		u, err := timestamp(updated)
		if err != nil {
			return nil, err
		}
		const iso = "2006-01-02T15:04:05.000Z"
		m.CreatedAt, m.UpdatedAt = c.Format(iso), u.Format(iso)
		users = append(users, m)
	}
	return users, rows.Err()
}

func localRequest(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	origin := r.Header.Get("Origin")
	if publicRTC != nil {
		return r.Header.Get("Sec-Fetch-Site") != "cross-site" && (origin == "" || origin == "https://"+r.Host || origin == "http://"+r.Host && net.ParseIP(host).IsLoopback())
	}
	return (host == "127.0.0.1" || host == "localhost") && r.Header.Get("Sec-Fetch-Site") != "cross-site" && (origin == "" || origin == scheme+"://"+r.Host)
}

const turnCredentialTTL = time.Hour

func turnIceServers(host, secret string) []map[string]any {
	servers := []map[string]any{}
	host = strings.TrimSpace(host)
	secret = strings.TrimSpace(secret)
	if host == "" || secret == "" {
		return servers
	}
	tag, err := randomID()
	if err != nil {
		return servers
	}
	username := fmt.Sprintf("%d:%s", time.Now().Add(turnCredentialTTL).Unix(), tag[:16])
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	credential := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	servers = append(servers, map[string]any{
		"urls":       []string{"turn:" + host + ":3478", "turn:" + host + ":3478?transport=tcp"},
		"username":   username,
		"credential": credential,
	})
	return servers
}

func clientIP(r *http.Request) string {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	if publicRTC != nil && net.ParseIP(ip).IsLoopback() {
		if real := net.ParseIP(r.Header.Get("X-Real-IP")); real != nil {
			ip = real.String()
		}
	}
	return ip
}

func accountRoutes(mux *http.ServeMux, db *sql.DB, writable bool) {
	if writable {
		h := &hub{rtc: publicRTC, db: db, peers: make(map[*peer]bool), attempts: limiter{entries: make(map[string]attempt)}}
		configLimits := limiter{entries: make(map[string]attempt)}
		mux.HandleFunc("GET /ws", h.connect)
		mux.HandleFunc("GET /socket.io/go", h.connect)
		mux.HandleFunc("GET /socket.io/", func(w http.ResponseWriter, r *http.Request) {
			problem(w, 426, "请刷新网页或更新桌面客户端")
		})
		h.metrics(mux)
		mux.HandleFunc("GET /api/client-config", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if !localRequest(r) {
				problem(w, 403, "Local access only.")
				return
			}
			if !configLimits.allowN([]string{"client-config:" + clientIP(r)}, 30) {
				problem(w, 429, "Too many requests. Please try again later.")
				return
			}
			servers := []map[string]any{}
			if publicRTC != nil {
				servers = turnIceServers(os.Getenv("MEDIASOUP_ANNOUNCED_IP"), os.Getenv("TURN_SECRET"))
			}
			respond(w, 200, map[string]any{"connection": map[string]any{"iceServers": servers}})
		})
		mux.HandleFunc("GET /api/chat-images/{id}", h.serveChatImage)
		h.siteRoutes(mux)
		mux.HandleFunc("PATCH /api/admin/users/{id}", h.adminOnly(h.adminUser))
		mux.HandleFunc("DELETE /api/admin/users/{id}", h.adminOnly(h.adminUser))
		writeRoutes(mux, db, h)
	}
	handle := func(admin bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !localRequest(r) {
				http.Error(w, "Local access only", http.StatusForbidden)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			reply := func(status int, data any) {
				w.WriteHeader(status)
				if err := json.NewEncoder(w).Encode(data); err != nil {
					slog.Error("write account response", "error", err)
				}
			}
			fail := func(err error) {
				slog.Error("account snapshot query", "error", err)
				reply(500, map[string]string{"message": "Account lookup failed."})
			}
			u, err := sessionUser(r, db, w, writable)
			if err != nil {
				fail(err)
				return
			}
			switch {
			case !admin && u == nil:
				reply(200, map[string]bool{"authenticated": false})
			case !admin:
				reply(200, map[string]any{"authenticated": true, "user": u})
			case u == nil:
				reply(401, map[string]string{"message": "Authentication required."})
			case !u.IsAdmin:
				reply(403, map[string]string{"message": "Administrator access required."})
			default:
				users, err := listMembers(r.Context(), db)
				if err != nil {
					fail(err)
					return
				}
				reply(200, map[string]any{"users": users})
			}
		}
	}
	mux.HandleFunc("GET /api/auth/session", handle(false))
	mux.HandleFunc("GET /api/admin/users", handle(true))
}
