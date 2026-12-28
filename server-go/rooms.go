package main

import (
	"context"
	"database/sql"
	"encoding/json"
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
	Ack    int
	JoinID int
	Event  string
	Data   struct {
		Locked                                              bool
		TargetFunID, To, UserToCall, Mime, PrivateMessageID string
		MessageID, Size                                     int64
		Signal, SignalData, Candidate                       json.RawMessage
		Image                                               *chatImage
		Name                                                string
		RoomID, RoomName, Password, Text                    string
		SourceID, SDP, RequestID                            string
		IsPrivate                                           bool
	}
}

type peer struct {
	guest, uid, ip       string
	admin                bool
	deliver              func(event)
	voice                map[string]*voiceLink
	imageTimes           []time.Time
	offers               chan struct{}
	id, room, hash, name string
	out                  chan event
	cancel               context.CancelFunc
}
type hub struct {
	private      []privateEntry
	rtc          *webrtc.API
	db           *sql.DB
	mu           sync.Mutex
	peers        map[*peer]bool
	attempts     limiter
	imageKeyOnce sync.Once
	imageKey     []byte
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
	guest := r.Header.Get("Sec-WebSocket-Protocol")
	opts := websocket.AcceptOptions{}
	if guestPattern.MatchString(guest) {
		opts.Subprotocols = []string{guest}
	}
	conn, err := websocket.Accept(w, r, &opts)
	if err != nil {
		slog.Debug("websocket rejected", "error", err)
		return
	}
	defer conn.CloseNow()
	go func() {
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-ticker.C:
				ping, stop := context.WithTimeout(r.Context(), 10*time.Second)
				err := conn.Ping(ping)
				stop()
				if err != nil {
					conn.CloseNow()
					return
				}
			}
		}
	}()
	conn.SetReadLimit(950000)
	ctx, cancel := context.WithCancel(r.Context())
	p := &peer{id: id, ip: clientIP(r), name: "访客 #" + id[:4], out: make(chan event, 64), offers: make(chan struct{}, 8), cancel: cancel}
	p.guest = id
	if len(opts.Subprotocols) > 0 {
		p.guest = guest
	}
	if u != nil {
		p.uid, p.admin, p.guest = u.ID, u.IsAdmin, ""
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
		if cmd.Event == "voiceOffer" {
			select {
			case p.offers <- struct{}{}:
				offerCmd := cmd
				go func() {
					defer func() { <-p.offers }()
					if err := h.offer(ctx, p, offerCmd); err != nil && !errors.Is(err, context.Canceled) {
						slog.Error("voice offer", "error", err)
						p.send("voiceError", map[string]string{"requestId": offerCmd.Data.RequestID, "message": "Voice negotiation failed."})
					}
				}()
			default:
				p.send("voiceError", map[string]string{"requestId": cmd.Data.RequestID, "message": "Too many concurrent voice offers."})
			}
			continue
		}
		if err := h.dispatch(ctx, p, u, cmd); err != nil {
			var invalid clientError
			if errors.As(err, &invalid) {
				p.reply(cmd, string(invalid))
				continue
			}
			slog.Error("room operation", "error", err)
			p.reply(cmd, "Room operation failed.")
		} else if cmd.Ack != 0 {
			p.reply(cmd, "")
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
			list = append(list, map[string]string{"funId": p.id, "name": p.name, "userId": p.uid})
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
			view := make([]map[string]any, 0, len(list))
			for _, item := range list {
				v := make(map[string]any)
				for k, val := range item {
					if k != "guest" {
						v[k] = val
					}
				}
				v["canManage"] = p.owns(item["ownerId"].(string), item["guest"].(string))
				view = append(view, v)
			}
			p.send("roomsUpdated", view)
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
	rows, err := h.db.QueryContext(ctx, "SELECT r.id,r.name,r.isPrivate,r.isLocked,coalesce(r.ownerId,''),coalesce(r.ownerGuestId,''),coalesce(u.displayName,r.ownerName,'') FROM Room r LEFT JOIN User u ON r.ownerId=u.id ORDER BY r.createdAt")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []map[string]any{}
	for rows.Next() {
		var id, name string
		var private, locked bool
		var owner, guest, ownerName string
		if err := rows.Scan(&id, &name, &private, &locked, &owner, &guest, &ownerName); err != nil {
			return nil, err
		}
		list = append(list, map[string]any{"id": id, "name": name, "isPrivate": private, "isLocked": locked, "userCount": counts[id], "ownerId": owner, "guest": guest, "ownerName": ownerName})
	}
	return list, rows.Err()
}

func (h *hub) dispatch(ctx context.Context, p *peer, u *user, cmd command) error {
	d := cmd.Data
	reject := func(msg string) error {
		return clientError(msg)
	}
	var uid any
	if u != nil {
		uid = u.ID
	}
	room, name := d.RoomID, strings.TrimSpace(d.RoomName)
	identity := p.guest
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
		createKeys := []string{"create:" + identity}
		if p.ip != "" {
			createKeys = append(createKeys, "create-ip:"+p.ip)
		}
		if !h.attempts.allow(createKeys) {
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
		var hash, owner, guest sql.NullString
		err := h.db.QueryRowContext(ctx, "SELECT name,isLocked,isPrivate,password,ownerId,ownerGuestId FROM Room WHERE id=?", room).Scan(&name, &locked, &private, &hash, &owner, &guest)
		if errors.Is(err, sql.ErrNoRows) {
			return reject("Room not found.")
		}
		if err != nil {
			return err
		}
		if locked && !(u != nil && u.IsAdmin) && !p.owns(owner.String, guest.String) {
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
	locked := true
	unlock := func() {
		if locked {
			locked = false
			h.mu.Unlock()
		}
	}
	defer unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if u != nil {
		p.name, p.admin = u.DisplayName, u.IsAdmin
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
			_, err := h.db.ExecContext(ctx, "INSERT INTO Room(id,name,isPrivate,password,ownerId,ownerName,ownerGuestId,createdAt) VALUES(?,?,?,?,?,?,NULLIF(?,''),?)", room, name, d.IsPrivate, password, uid, p.name, p.guest, time.Now().UnixMilli())
			if err != nil {
				return err
			}
			p.send("roomCreated", map[string]string{"roomId": room, "roomName": name})
		}
		if cmd.Event == "joinRoom" {
			var lockedRoom bool
			var owner, guest sql.NullString
			if err := h.db.QueryRowContext(ctx, "SELECT name,isLocked,ownerId,ownerGuestId FROM Room WHERE id=?", room).Scan(&name, &lockedRoom, &owner, &guest); err != nil {
				return err
			}
			if lockedRoom && !p.owns(owner.String, guest.String) {
				return reject("Room locked.")
			}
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
		if room != "" {
			unlock()
			list, err := h.history(ctx, room)
			if err != nil {
				return err
			}
			if len(list) > 0 {
				h.mu.Lock()
				stillHere := ctx.Err() == nil && p.room == room
				h.mu.Unlock()
				if stillHere {
					p.send("chatHistory", list)
				}
			}
		}
	case "renameRoom", "deleteRoom", "setRoomLocked", "removeRoomMember", "requestRoomMute":
		return h.manage(ctx, p, cmd)
	default:
		return h.message(ctx, p, cmd)
	}
	return nil
}
