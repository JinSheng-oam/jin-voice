package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSnapshot(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "测试 #1.db")
	if db, err := openSnapshot(ctx, path); err == nil {
		db.Close()
		t.Fatal("missing snapshot accepted")
	}
	seed, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer seed.Close()
	_, err = seed.Exec(`CREATE TABLE User(id TEXT PRIMARY KEY,email TEXT,displayName TEXT,isAdmin BOOLEAN,passwordHash TEXT,createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,updatedAt DATETIME);
 INSERT INTO User VALUES('a','a@example.org','管理',1,'secret',CURRENT_TIMESTAMP,1700000000000),
 ('b','b@example.org','成员',0,'secret',CURRENT_TIMESTAMP,1700000000000);`)
	if err != nil {
		t.Fatal(err)
	}
	if db, err := openSnapshot(ctx, path); err == nil {
		db.Close()
		t.Fatal("missing Session accepted")
	}
	if _, err = seed.Exec("CREATE TABLE Session(userId TEXT,tokenHash TEXT UNIQUE,expiresAt DATETIME)"); err != nil {
		t.Fatal(err)
	}
	admin, regular, expired := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	for _, s := range []struct {
		token, id string
		expires   any
	}{
		{admin, "a", time.Now().Add(time.Hour).UnixMilli()},
		{regular, "b", time.Now().UTC().Add(time.Hour).Format(time.DateTime)},
		{expired, "a", time.Now().Add(-time.Minute).UnixMilli()},
	} {
		if _, err := seed.Exec("INSERT INTO Session VALUES(?,?,?)", s.id, fmt.Sprintf("%x", sha256.Sum256([]byte(s.token))), s.expires); err != nil {
			t.Fatal(err)
		}
	}
	if err := seed.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := openSnapshot(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE forbidden(id INTEGER)"); err == nil {
		t.Fatal("snapshot writable")
	}
	handler := routes(time.Now(), db, false)
	const session = "/api/auth/session"
	const users = "/api/admin/users"
	blocked := httptest.NewRequest("GET", "http://example.org"+users, nil)
	blocked.AddCookie(&http.Cookie{Name: "jinvoice_session", Value: admin})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, blocked)
	if response.Code != http.StatusForbidden {
		t.Fatal("external host accepted")
	}
	for _, tc := range []struct {
		path, token string
		status      int
		fragment    string
	}{
		{session, "", 200, `"authenticated":false`},
		{session, expired, 200, `"authenticated":false`},
		{session, strings.Repeat("d", 64), 200, `"authenticated":false`},
		{session, regular, 200, `"isAdmin":false`},
		{session, admin, 200, `"authenticated":true`},
		{users, "", 401, "message"},
		{users, expired, 401, "message"},
		{users, regular, 403, "message"},
		{users, admin, 200, `"users":[{"id":"a"`},
		{"/api/health", "", 503, `"read_only"`},
	} {
		req := httptest.NewRequest("GET", tc.path, nil)
		req.Host = "127.0.0.1:6100"
		if tc.token != "" {
			req.AddCookie(&http.Cookie{Name: "jinvoice_session", Value: tc.token})
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		body := w.Body.String()
		if w.Code != tc.status || !strings.Contains(body, tc.fragment) || strings.Contains(body, "secret") || w.Header().Get("Set-Cookie") != "" || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s want %d %s got %d %s", tc.path, tc.status, tc.fragment, w.Code, body)
		}
	}
}
