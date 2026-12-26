package main

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testDatabase(t *testing.T) *sql.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "account.db")
	seed, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer seed.Close()
	_, err = seed.Exec(`CREATE TABLE User(id TEXT PRIMARY KEY,email TEXT UNIQUE,passwordHash TEXT,displayName TEXT,isAdmin BOOLEAN,createdAt DATETIME,updatedAt DATETIME);
 CREATE TABLE Session(id TEXT PRIMARY KEY,userId TEXT,tokenHash TEXT UNIQUE,expiresAt DATETIME,createdAt DATETIME,lastSeenAt DATETIME);
 CREATE TABLE Room(id TEXT PRIMARY KEY,name TEXT,password TEXT,isPrivate BOOLEAN,isLocked BOOLEAN DEFAULT false,ownerId TEXT,ownerName TEXT,ownerGuestId TEXT,createdAt DATETIME);
 CREATE TABLE Message(id INTEGER PRIMARY KEY,content TEXT,sender TEXT,senderUserId TEXT,senderFunId TEXT,roomId TEXT,createdAt DATETIME,deletedAt DATETIME,imageData TEXT,imageName TEXT,imageWidth INTEGER,imageHeight INTEGER);
 INSERT INTO User VALUES('admin','admin@example.org','$2b$04$Drt4/2DCNsQEsvF/.rsgZ.0.gQtuaf4I9KeZz3eExwFOMZ9/5fu2u','管理',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);`)
	if err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(context.Background(), path, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error(err)
		}
	})
	return db
}

func TestAuth(t *testing.T) {
	db := testDatabase(t)
	handler := routes(time.Now(), db, true)
	var cookie *http.Cookie
	call := func(method, path, body string, status int, fragment string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://localhost/api/auth/"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != status || !strings.Contains(w.Body.String(), fragment) {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w
	}
	const body = `{"email":" Test@example.org ","displayName":"昵称","password":"password","isAdmin":true}`
	call("POST", "register", `{"email":"invalid","displayName":"名字","password":"password"}`, 400, "email")
	call("POST", "register", `{"email":"a@example.org","displayName":"名字","password":"short"}`, 400, "Password")
	w := call("POST", "register", body, 201, `"isAdmin":false`)
	cookie = w.Result().Cookies()[0]
	if !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode || cookie.Name != goCookie || len(cookie.Value) != 64 {
		t.Fatal("invalid session cookie")
	}
	call("POST", "register", body, 409, "registered")
	call("GET", "session", "", 200, "test@example.org")
	if _, err := db.Exec("UPDATE Session SET expiresAt=? WHERE tokenHash=?", time.Now().Add(time.Minute).UnixMilli(), digest(cookie.Value)); err != nil {
		t.Fatal(err)
	}
	refreshed := call("GET", "session", "", 200, "昵称").Result().Cookies()
	if len(refreshed) != 1 || time.Until(refreshed[0].Expires) < 29*24*time.Hour {
		t.Fatal("missing refresh")
	}
	call("PATCH", "profile", `{"displayName":"新名字"}`, 200, "新名字")
	call("POST", "logout", "", 200, "success")
	call("GET", "session", "", 200, `"authenticated":false`)
	call("PATCH", "profile", body, 401, "required")
	call("POST", "login", `{"email":"test@example.org","password":"wrong"}`, 401, "Incorrect")
	call("POST", "login", body, 200, "新名字")
	call("POST", "login", `{"email":"admin@example.org","password":"测试password"}`, 200, `"isAdmin":true`)
	for i := 0; i < 5; i++ {
		call("POST", "login", `{"email":"admin@example.org","password":"bad"}`, 401, "Incorrect")
	}
	call("POST", "login", body, 429, "Too many")
}
