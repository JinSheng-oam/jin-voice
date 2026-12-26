package main

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/pion/webrtc/v4"
	"golang.org/x/crypto/bcrypt"
)

type event struct {
	Event string `json:"event"`
	Data  any    `json:"data"`
}

type command struct {
	JoinID int
	Event  string
	Data   struct {
		Name                             string
		RoomID, RoomName, Password, Text string
		SourceID, SDP, RequestID         string
		IsPrivate                        bool
	}
}

type peer struct {
	deliver              func(event)
	voice                map[string]*voiceLink
	id, room, hash, name string
	out                  chan event
	cancel               context.CancelFunc
}
type hub struct {
	rtc      *webrtc.API
	db       *sql.DB
	mu       sync.Mutex
	peers    map[*peer]bool
	attempts limiter
}

func (p *peer) send(name string, data any) {
	if p.deliver != nil {
		p.deliver(event{name, data})
		return
	}
	select {
	case p.out <- event{name, data}:
	default:
		p.cancel()
	}
}

func (h *hub) revoke(hash string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p := range h.peers {
		if p.hash == hash {
			p.cancel()
		}
	}
}

func (h *hub) connect(w http.ResponseWriter, r *http.Request) {
	if !localRequest(r) {
		http.Error(w, "Local access only", 403)
		return
	}
	u, err := sessionUser(r, h.db, nil, true)
	if err != nil {
		http.Error(w, "Session unavailable", 503)
		return
	}
	id, err := randomID()
	if err != nil {
		http.Error(w, "Cannot create peer", 500)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		slog.Debug("websocket rejected", "error", err)
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(16384)
	ctx, cancel := context.WithCancel(r.Context())
	p := &peer{id: id, name: "访客 #" + id[:4], out: make(chan event, 64), cancel: cancel}
	if u != nil {
		cookie, err := r.Cookie(goCookie)
		if err != nil {
			cancel()
			return
		}
		p.hash = digest(cookie.Value)
		p.name = u.DisplayName
	}
	defer func() {
		cancel()
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.peers, p)
		h.stopVoice(p)
		if p.room != "" {
			h.members(p.room)
			h.rooms(context.Background(), nil)
		}
	}()
	go func() {
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case ev := <-p.out:
				writeCtx, stop := context.WithTimeout(ctx, 5*time.Second)
				err := wsjson.Write(writeCtx, conn, ev)
				stop()
				if err != nil {
					slog.Debug("websocket write", "error", err)
					return
				}
			}
		}
	}()
	h.mu.Lock()
	if p.hash != "" {
		if current, err := sessionUser(r, h.db, nil, true); err != nil || current == nil {
			h.mu.Unlock()
			return
		}
	}
	h.peers[p] = true
	p.send("me", p.id)
	h.rooms(ctx, p)
	h.mu.Unlock()
	if p.hash != "" {
		go func() {
			ticker := time.NewTicker(time.Minute)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if current, err := sessionUser(r, h.db, nil, true); err != nil || current == nil {
						cancel()
						return
					}
				}
			}
		}()
	}
	var window attempt
	for {
		var cmd command
		if err := wsjson.Read(ctx, conn, &cmd); err != nil {
			slog.Debug("websocket read", "error", err)
			return
		}
		if time.Since(window.start) >= time.Second {
			window = attempt{start: time.Now()}
		}
		window.count++
		if window.count > 30 {
			return
		}
		if p.hash != "" {
			u, err = sessionUser(r, h.db, nil, true)
			if err != nil || u == nil {
				return
			}
		}
		if err := h.dispatch(ctx, p, u, cmd); err != nil {
			slog.Error("room operation", "error", err)
			p.send("roomError", map[string]any{"message": "Room operation failed.", "joinId": cmd.JoinID})
		}
	}
}

func (h *hub) broadcast(room, name string, data any) {
	for p := range h.peers {
		if p.room == room {
			p.send(name, data)
		}
	}
}

func (h *hub) members(room string) {
	if room == "" {
		return
	}
	list := []map[string]string{}
	for p := range h.peers {
		if p.room == room {
			list = append(list, map[string]string{"funId": p.id, "name": p.name})
		}
	}
	h.broadcast(room, "roomUsers", list)
}

func (h *hub) rooms(ctx context.Context, target *peer) {
	list, err := h.roomList(ctx)
	for p := range h.peers {
		if target != nil && p != target {
			continue
		}
		if err != nil {
			p.send("roomError", map[string]string{"message": "Room list unavailable."})
		} else {
			p.send("roomsUpdated", list)
		}
	}
	if err != nil {
		slog.Error("room list", "error", err)
	}
}

func (h *hub) roomList(ctx context.Context) ([]map[string]any, error) {
	counts := map[string]int{}
	for p := range h.peers {
		counts[p.room]++
	}
	rows, err := h.db.QueryContext(ctx, "SELECT id,name,isPrivate,isLocked FROM Room ORDER BY createdAt")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []map[string]any{}
	for rows.Next() {
		var id, name string
		var private, locked bool
		if err := rows.Scan(&id, &name, &private, &locked); err != nil {
			return nil, err
		}
		list = append(list, map[string]any{"id": id, "name": name, "isPrivate": private, "isLocked": locked, "userCount": counts[id]})
	}
	return list, rows.Err()
}

func (h *hub) dispatch(ctx context.Context, p *peer, u *user, cmd command) error {
	d := cmd.Data
	reject := func(msg string) error {
		p.send("roomError", map[string]any{"message": msg, "joinId": cmd.JoinID})
		return nil
	}
	var uid any
	if u != nil {
		uid = u.ID
	}
	room, name := d.RoomID, strings.TrimSpace(d.RoomName)
	identity := p.id
	if u != nil {
		identity = u.ID
	}
	var password any
	switch cmd.Event {
	case "voiceOffer":
		return h.offer(ctx, p, cmd)
	case "createRoom":
		if name == "" || utf8.RuneCountInString(name) > 40 || len(d.Password) > 72 || d.IsPrivate && d.Password == "" {
			return reject("Invalid room settings.")
		}
		if !h.attempts.allow([]string{"create:" + identity}) {
			return reject("Too many rooms.")
		}
		id, err := randomID()
		if err != nil {
			return err
		}
		room = "room_" + id[:20]
		if d.IsPrivate {
			hash, err := bcrypt.GenerateFromPassword([]byte(d.Password), 10)
			if err != nil {
				return err
			}
			password = string(hash)
		}
	case "joinRoom":
		var locked, private bool
		var hash, owner sql.NullString
		err := h.db.QueryRowContext(ctx, "SELECT name,isLocked,isPrivate,password,ownerId FROM Room WHERE id=?", room).Scan(&name, &locked, &private, &hash, &owner)
		if errors.Is(err, sql.ErrNoRows) {
			return reject("Room not found.")
		}
		if err != nil {
			return err
		}
		if locked && (u == nil || !u.IsAdmin && u.ID != owner.String) {
			return reject("Room locked.")
		}
		if private && hash.String != "" {
			if !h.attempts.allow([]string{"join:" + room + ":" + identity}) || len(d.Password) > 72 || bcrypt.CompareHashAndPassword([]byte(hash.String), []byte(d.Password)) != nil {
				return reject("Incorrect room password.")
			}
		}
	}
	// Password checks run outside the membership lock; never block broadcasts on bcrypt.
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if u != nil {
		p.name = u.DisplayName
	}
	switch cmd.Event {
	case "getRooms":
		h.rooms(ctx, p)
	case "updateName":
		if u == nil {
			next := strings.TrimSpace(d.Name)
			if next == "" || utf8.RuneCountInString(next) > 24 {
				return reject("Invalid display name.")
			}
			p.name = next
		}
		h.members(p.room)
	case "createRoom", "joinRoom", "leaveRoom":
		if cmd.Event == "createRoom" {
			_, err := h.db.ExecContext(ctx, "INSERT INTO Room(id,name,isPrivate,password,ownerId,ownerName,createdAt) VALUES(?,?,?,?,?,?,?)", room, name, d.IsPrivate, password, uid, p.name, time.Now().UnixMilli())
			if err != nil {
				return err
			}
			p.send("roomCreated", map[string]string{"roomId": room, "roomName": name})
		}
		old := p.room
		if cmd.Event == "leaveRoom" {
			room = ""
		}
		if old != room {
			h.stopVoice(p)
		}
		p.room = room
		if old != room {
			h.members(old)
		}
		if room == "" {
			p.send("roomLeft", old)
		} else {
			p.send("roomJoined", map[string]any{"roomId": room, "roomName": name, "joinId": cmd.JoinID})
			h.members(room)
			for other := range h.peers {
				if other != p && other.room == room && other.voice[other.id] != nil {
					p.send("voiceAvailable", other.id)
				}
			}
		}
		h.rooms(ctx, nil)
	case "sendMessage":
		text := strings.TrimSpace(d.Text)
		if p.room == "" || text == "" || utf8.RuneCountInString(text) > 2000 {
			return reject("Invalid room or message.")
		}
		now := time.Now().UnixMilli()
		result, err := h.db.ExecContext(ctx, "INSERT INTO Message(content,sender,senderUserId,senderFunId,roomId,createdAt) VALUES(?,?,?,?,?,?)", text, p.name, uid, p.id, p.room, now)
		if err != nil {
			return err
		}
		id, err := result.LastInsertId()
		if err != nil {
			return err
		}
		h.broadcast(p.room, "receiveMessage", map[string]any{"id": id, "text": text, "sender": p.name, "senderUserId": uid, "senderFunId": p.id, "roomId": p.room, "timestamp": now})
	default:
		return reject("Unknown event.")
	}
	return nil
}
