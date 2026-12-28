package main

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestWebSocketRooms(t *testing.T) {
	db := testDatabase(t)
	srv := httptest.NewServer(routes(time.Now(), db, true))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	token := strings.Repeat("a", 64)
	if _, err := db.Exec("INSERT INTO Session(id,userId,tokenHash,expiresAt) VALUES('s','admin',?,?)", digest(token), time.Now().Add(time.Hour).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	connect := func(login bool) *websocket.Conn {
		options := &websocket.DialOptions{HTTPHeader: http.Header{}}
		if login {
			options.HTTPHeader.Set("Cookie", goCookie+"="+token)
		}
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", options)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.CloseNow() })
		return c
	}
	a, b := connect(true), connect(false)
	read := func(c *websocket.Conn, name string) any {
		t.Helper()
		for {
			var ev event
			if err := wsjson.Read(ctx, c, &ev); err != nil {
				t.Fatal(err)
			}
			if ev.Event == name {
				return ev.Data
			}
			switch ev.Event {
			case "me", "roomsUpdated", "roomUsers":
				continue
			}
			t.Fatalf("unexpected event waiting for %s: %+v", name, ev)
		}
	}
	send := func(c *websocket.Conn, name string, data any) {
		t.Helper()
		if err := wsjson.Write(ctx, c, event{name, data}); err != nil {
			t.Fatal(err)
		}
	}
	send(a, "createRoom", map[string]any{"roomName": "测试", "isPrivate": true, "password": "abc"})
	id := read(a, "roomCreated").(map[string]any)["roomId"]
	if read(a, "roomJoined").(map[string]any)["roomId"] != id {
		t.Fatal("join mismatch")
	}
	send(a, "sendMessage", map[string]string{"text": "before join"})
	read(a, "receiveMessage")
	send(b, "joinRoom", map[string]any{"roomId": id})
	read(b, "roomError")
	send(b, "joinRoom", map[string]any{"roomId": id, "password": "abc"})
	read(b, "roomJoined")
	history := read(b, "chatHistory").([]any)
	if len(history) != 1 || history[0].(map[string]any)["text"] != "before join" {
		t.Fatal(history)
	}
	send(b, "deleteRoom", map[string]any{"roomId": id})
	read(b, "roomError")
	send(b, "sendMessage", map[string]string{"text": "hello", "sender": "admin"})
	msg := read(a, "receiveMessage").(map[string]any)
	if msg["sender"] == "admin" || msg["text"] != "hello" {
		t.Fatal(msg)
	}
	read(b, "receiveMessage")
	send(b, "leaveRoom", nil)
	read(b, "roomLeft")
	send(a, "sendMessage", map[string]string{"text": "private"})
	read(a, "receiveMessage")
	send(b, "sendMessage", map[string]string{"text": "not in room"})
	read(b, "roomError")
	req, err := http.NewRequestWithContext(ctx, "POST", srv.URL+"/api/auth/logout", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(&http.Cookie{Name: goCookie, Value: token})
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.Status)
	}
	for {
		if _, _, err := a.Read(ctx); err != nil {
			if ctx.Err() != nil {
				t.Fatal(ctx.Err())
			}
			break
		}
	}
}

func TestChatImageServedViaHTTPAndRateLimited(t *testing.T) {
	db := testDatabase(t)
	srv := httptest.NewServer(routes(time.Now(), db, true))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	read := func(name string) any {
		t.Helper()
		for {
			var ev event
			if err := wsjson.Read(ctx, c, &ev); err != nil {
				t.Fatal(err)
			}
			if ev.Event == name {
				return ev.Data
			}
			switch ev.Event {
			case "me", "roomsUpdated", "roomUsers":
				continue
			}
			t.Fatalf("unexpected event waiting for %s: %+v", name, ev)
		}
	}
	send := func(name string, data any) {
		t.Helper()
		if err := wsjson.Write(ctx, c, event{name, data}); err != nil {
			t.Fatal(err)
		}
	}
	send("createRoom", map[string]any{"roomName": "图片室", "isPrivate": false})
	read("roomCreated")
	read("roomJoined")

	// Minimal valid 1x1 PNG.
	pngBytes, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatal(err)
	}
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	imgPayload := map[string]any{"dataUrl": dataURL, "name": "dot.png", "width": 1, "height": 1}

	var firstURL string
	for i := 0; i < chatImageRateLimit; i++ {
		send("sendMessage", map[string]any{"text": "", "image": imgPayload})
		msg := read("receiveMessage").(map[string]any)
		im := msg["image"].(map[string]any)
		u := im["dataUrl"].(string)
		if !strings.HasPrefix(u, "/api/chat-images/") || !strings.Contains(u, "?sig=") {
			t.Fatalf("expected signed HTTP chat image URL, got %q", u)
		}
		if i == 0 {
			firstURL = u
		}
	}
	// Exceeding rate limit returns roomError.
	send("sendMessage", map[string]any{"text": "", "image": imgPayload})
	read("roomError")

	// Signed URL fetches PNG bytes with nosniff.
	res, err := srv.Client().Get(srv.URL + firstURL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "image/png" || res.Header.Get("X-Content-Type-Options") != "nosniff" || string(body) != string(pngBytes) {
		t.Fatalf("unexpected image response: status=%d ct=%q len=%d", res.StatusCode, res.Header.Get("Content-Type"), len(body))
	}

	// Tampered signature is rejected.
	badURL := strings.Split(firstURL, "?sig=")[0] + "?sig=" + strings.Repeat("0", 32)
	badRes, err := srv.Client().Get(srv.URL + badURL)
	if err != nil {
		t.Fatal(err)
	}
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad sig, got %d", badRes.StatusCode)
	}
}
