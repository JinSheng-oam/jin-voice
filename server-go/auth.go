package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"golang.org/x/crypto/bcrypt"
)

var goCookie = "jinvoice_go_session"

const sessionTTL = 30 * 24 * time.Hour
const dummyHash = "$2a$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW"

var emailPattern = regexp.MustCompile("^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$")

func randomID() (string, error) {
	var b [32]byte
	_, err := rand.Read(b[:])
	return hex.EncodeToString(b[:]), err
}

func digest(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func setCookie(w http.ResponseWriter, r *http.Request, token string, expires time.Time) {
	c := &http.Cookie{Name: goCookie, Value: token, Expires: expires, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: publicRTC != nil || r.TLS != nil}
	if token == "" {
		c.MaxAge = -1
	}
	http.SetCookie(w, c)
}

type attempt struct {
	start time.Time
	count int
}
type limiter struct {
	mu      sync.Mutex
	entries map[string]attempt
}

func (l *limiter) allow(keys []string) bool {
	return l.allowN(keys, 5)
}

func (l *limiter) allowN(keys []string, max int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if len(l.entries) >= 5000 {
		for k, a := range l.entries {
			if now.Sub(a.start) >= time.Minute {
				delete(l.entries, k)
			}
		}
	}
	// Validate all keys before mutating any count so a rejected second key never penalizes the first.
	for _, k := range keys {
		a, ok := l.entries[k]
		if ok && now.Sub(a.start) < time.Minute && a.count >= max {
			return false
		}
	}
	for _, k := range keys {
		a, ok := l.entries[k]
		if !ok && len(l.entries) >= 5000 {
			// Evict the oldest entry instead of failing closed globally.
			var oldestKey string
			var oldestStart time.Time
			for ek, ea := range l.entries {
				if oldestKey == "" || ea.start.Before(oldestStart) {
					oldestKey, oldestStart = ek, ea.start
				}
			}
			if oldestKey != "" {
				delete(l.entries, oldestKey)
			}
		}
		if !ok || now.Sub(a.start) >= time.Minute {
			a = attempt{start: now}
		}
		a.count++
		l.entries[k] = a
	}
	return true
}

type credentials struct{ Email, Password, DisplayName string }

func respond(w http.ResponseWriter, status int, body any) {
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Error("write response", "error", err)
	}
}

func problem(w http.ResponseWriter, status int, msg string) {
	respond(w, status, map[string]string{"message": msg})
}

func writeRoutes(mux *http.ServeMux, db *sql.DB, h *hub) {
	limits := limiter{entries: make(map[string]attempt)}
	handle := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		if !localRequest(r) {
			problem(w, 403, "Local access only.")
			return
		}
		ctx := r.Context()
		fail := func(err error) {
			slog.Error("account operation", "error", err)
			problem(w, 500, "Account operation failed.")
		}
		if r.URL.Path == "/api/auth/logout" {
			if cookie, err := r.Cookie(goCookie); err == nil {
				if _, err := db.ExecContext(ctx, "DELETE FROM Session WHERE tokenHash=?", digest(cookie.Value)); err != nil {
					fail(err)
					return
				}
				h.revoke(digest(cookie.Value))
			}
			setCookie(w, r, "", time.Unix(1, 0))
			respond(w, 200, map[string]bool{"success": true})
			return
		}
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || media != "application/json" {
			problem(w, 415, "JSON required.")
			return
		}
		var in credentials
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
		if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
			problem(w, 400, "Invalid request.")
			return
		}
		in.DisplayName = strings.TrimSpace(in.DisplayName)
		in.Email = strings.ToLower(strings.TrimSpace(in.Email))
		login := r.URL.Path == "/api/auth/login"
		if !login {
			length := len(utf16.Encode([]rune(in.DisplayName)))
			if length < 2 || length > 24 {
				problem(w, 400, "Display name must be 2 to 24 characters.")
				return
			}
		}
		if r.Method == http.MethodPatch {
			u, err := sessionUser(r, db, w, true)
			if err != nil {
				fail(err)
				return
			}
			if u == nil {
				problem(w, 401, "Authentication required.")
				return
			}
			cookie, err := r.Cookie(goCookie)
			if err != nil {
				fail(err)
				return
			}
			row := db.QueryRowContext(ctx, "UPDATE User SET displayName=?,updatedAt=? WHERE id=? AND EXISTS(SELECT 1 FROM Session WHERE userId=? AND tokenHash=?) RETURNING displayName", in.DisplayName, time.Now().UnixMilli(), u.ID, u.ID, digest(cookie.Value))
			if err := row.Scan(&u.DisplayName); errors.Is(err, sql.ErrNoRows) {
				problem(w, 401, "Authentication required.")
				return
			} else if err != nil {
				fail(err)
				return
			}
			h.syncUser(*u, false)
			respond(w, 200, map[string]user{"user": *u})
			return
		}
		ip := clientIP(r)
		keys := []string{r.URL.Path + ":" + ip}
		if login {
			keys = append(keys, "email:"+in.Email)
		}
		if !limits.allow(keys) {
			problem(w, 429, "Too many attempts. Please try again later.")
			return
		}
		if in.Email == "" || in.Password == "" {
			problem(w, 400, "Email and password are required.")
			return
		}
		var u user
		var passwordHash string
		status := 200
		if login {
			err := db.QueryRowContext(ctx, "SELECT id,email,displayName,isAdmin,passwordHash FROM User WHERE email=?", in.Email).Scan(&u.ID, &u.Email, &u.DisplayName, &u.IsAdmin, &passwordHash)
			missing := errors.Is(err, sql.ErrNoRows)
			if missing {
				passwordHash = dummyHash
			} else if err != nil {
				fail(err)
				return
			}
			if len(in.Password) > 72 || bcrypt.CompareHashAndPassword([]byte(passwordHash), []byte(in.Password)) != nil || missing {
				problem(w, 401, "Incorrect email or password.")
				return
			}
		} else {
			if len(in.Email) > 254 || !emailPattern.MatchString(in.Email) {
				problem(w, 400, "Please enter a valid email address.")
				return
			}
			if len(in.Password) > 72 || len(utf16.Encode([]rune(in.Password))) < 8 {
				problem(w, 400, "Password must be at least 8 characters and at most 72 bytes.")
				return
			}
			hash, err := bcrypt.GenerateFromPassword([]byte(in.Password), 12)
			if err != nil {
				fail(err)
				return
			}
			passwordHash = string(hash)
			u = user{Email: in.Email, DisplayName: in.DisplayName}
			u.ID, err = randomID()
			if err != nil {
				fail(err)
				return
			}
			status = 201
		}
		token, err := randomID()
		if err != nil {
			fail(err)
			return
		}
		sid, err := randomID()
		if err != nil {
			fail(err)
			return
		}
		now := time.Now()
		expiry := now.Add(sessionTTL)
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			fail(err)
			return
		}
		defer tx.Rollback()
		if !login {
			result, err := tx.ExecContext(ctx, "INSERT INTO User(id,email,passwordHash,displayName,isAdmin,createdAt,updatedAt) VALUES(?,?,?,?,0,?,?) ON CONFLICT(email) DO NOTHING", u.ID, u.Email, passwordHash, u.DisplayName, now.UnixMilli(), now.UnixMilli())
			if err != nil {
				fail(err)
				return
			}
			if n, err := result.RowsAffected(); err != nil {
				fail(err)
				return
			} else if n == 0 {
				problem(w, 409, "This email is already registered.")
				return
			}
		}
		result, err := tx.ExecContext(ctx, "INSERT INTO Session(id,userId,tokenHash,expiresAt,createdAt,lastSeenAt) SELECT ?,id,?,?,?,? FROM User WHERE id=? AND passwordHash=?", sid, digest(token), expiry.UnixMilli(), now.UnixMilli(), now.UnixMilli(), u.ID, passwordHash)
		if err != nil {
			fail(err)
			return
		}
		if n, err := result.RowsAffected(); err != nil {
			fail(err)
			return
		} else if n == 0 {
			problem(w, 401, "Account changed. Please retry.")
			return
		}
		if err := tx.Commit(); err != nil {
			fail(err)
			return
		}
		if login {
			limits.mu.Lock()
			for _, key := range keys {
				delete(limits.entries, key)
			}
			limits.mu.Unlock()
		}
		setCookie(w, r, token, expiry)
		respond(w, status, map[string]user{"user": u})
	}
	for _, route := range []string{"POST /api/auth/register", "POST /api/auth/login", "POST /api/auth/logout", "PATCH /api/auth/profile"} {
		mux.HandleFunc(route, handle)
	}
}
