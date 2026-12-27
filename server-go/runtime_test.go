package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMigratedRuntime(t *testing.T) {
	publicRTC = localRTC()
	defer func() { publicRTC = nil }()
	dir := t.TempDir()
	path := filepath.Join(dir, "dev.db")
	source := os.DirFS("../server/prisma")
	t.Setenv("ADMIN_EMAIL", "owner@example.org")
	t.Setenv("ADMIN_PASSWORD", "example-password")
	if err := initialize(path, source, "migrations"); err != nil {
		t.Fatal(err)
	}
	if err := initialize(path, source, "migrations"); err == nil {
		t.Fatal("overwrote existing database")
	}
	db, err := openDatabase(context.Background(), path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	handler := routes(time.Now(), db, true)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, httptest.NewRequest("GET", "http://localhost/api/health", nil))
	if res.Code != 200 || !strings.Contains(res.Body.String(), "pion") {
		t.Fatal(res.Body.String())
	}
	var cookie *http.Cookie
	call := func(method, url, body string, code int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://localhost/api/"+url, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != code {
			t.Fatalf("%s: %d %s", url, w.Code, w.Body.String())
		}
		return w
	}
	call("GET", "site-appearance", "", 200)
	call("PATCH", "admin/site-appearance", "{}", 401)
	cookie = call("POST", "auth/login", `{"email":"owner@example.org","password":"example-password"}`, 200).Result().Cookies()[0]
	call("PATCH", "admin/site-appearance", `{"panelOpacity":50}`, 409)
	h := hub{db: db}
	current, err := h.appearance(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	body := `{"panelOpacity":50,"expectedUpdatedAt":"` + current["updatedAt"].(string) + `"}`
	call("PATCH", "admin/site-appearance", body, 200)
	var id string
	if err := db.QueryRow("SELECT id FROM User WHERE isAdmin=1").Scan(&id); err != nil {
		t.Fatal(err)
	}
	call("PATCH", "admin/users/"+id, `{"isAdmin":false}`, 400)
	call("DELETE", "admin/users/"+id, "", 400)
}
