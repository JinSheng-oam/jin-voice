package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	chatImageRateWindow = 10 * time.Second
	chatImageRateLimit  = 3
)

type privateEntry struct{ id, from, to, room string }
type chatImage struct {
	URL    string `json:"dataUrl"`
	Name   string `json:"name"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

func (i *chatImage) valid() bool {
	header, encoded, ok := strings.Cut(i.URL, ",")
	if !ok || i.Width < 1 || i.Height < 1 || i.Width > 4096 || i.Height > 4096 || len(i.Name) > 1024 {
		return false
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(data) > 600*1024 {
		return false
	}
	mime := http.DetectContentType(data)
	return (mime == "image/jpeg" || mime == "image/png" || mime == "image/webp") && header == "data:"+mime+";base64"
}

func decodeChatImageDataURL(raw string) (string, []byte, bool) {
	header, encoded, ok := strings.Cut(raw, ",")
	if !ok {
		return "", nil, false
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(data) == 0 || len(data) > 600*1024 {
		return "", nil, false
	}
	mime := http.DetectContentType(data)
	if (mime != "image/jpeg" && mime != "image/png" && mime != "image/webp") || header != "data:"+mime+";base64" {
		return "", nil, false
	}
	return mime, data, true
}

func (h *hub) chatImageSigningKey() []byte {
	h.imageKeyOnce.Do(func() {
		if secret := strings.TrimSpace(os.Getenv("TURN_SECRET")); secret != "" {
			sum := sha256.Sum256([]byte("jinvoice-chat-image-v1:" + secret))
			h.imageKey = sum[:]
			return
		}
		key := make([]byte, 32)
		if _, err := rand.Read(key); err == nil {
			h.imageKey = key
		} else {
			sum := sha256.Sum256([]byte(time.Now().String()))
			h.imageKey = sum[:]
		}
	})
	return h.imageKey
}

func (h *hub) chatImageSig(id int64, roomID string) string {
	mac := hmac.New(sha256.New, h.chatImageSigningKey())
	fmt.Fprintf(mac, "chat-img:%d:%s", id, roomID)
	return hex.EncodeToString(mac.Sum(nil))[:32]
}

func (h *hub) chatImageURL(id int64, roomID string) string {
	return "/api/chat-images/" + strconv.FormatInt(id, 10) + "?sig=" + h.chatImageSig(id, roomID)
}

func (h *hub) serveChatImage(w http.ResponseWriter, r *http.Request) {
	if !localRequest(r) {
		http.Error(w, "Local access only", http.StatusForbidden)
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		http.NotFound(w, r)
		return
	}
	sig := r.URL.Query().Get("sig")
	if len(sig) != 32 {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	var roomID, raw string
	err = h.db.QueryRowContext(r.Context(), `SELECT roomId, coalesce(imageData,'') FROM Message WHERE id=? AND deletedAt IS NULL`, id).Scan(&roomID, &raw)
	if errors.Is(err, sql.ErrNoRows) || raw == "" {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "Image unavailable", http.StatusInternalServerError)
		return
	}
	expected := h.chatImageSig(id, roomID)
	if !hmac.Equal([]byte(sig), []byte(expected)) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	mime, data, ok := decodeChatImageDataURL(raw)
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "private, max-age=3600")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (p *peer) allowChatImage(now time.Time) bool {
	cutoff := now.Add(-chatImageRateWindow)
	kept := p.imageTimes[:0]
	for _, ts := range p.imageTimes {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	p.imageTimes = kept
	if len(p.imageTimes) >= chatImageRateLimit {
		return false
	}
	p.imageTimes = append(p.imageTimes, now)
	return true
}

func (h *hub) history(ctx context.Context, roomID string) ([]map[string]any, error) {
	rows, err := h.db.QueryContext(ctx, `SELECT id,content,sender,coalesce(senderUserId,''),coalesce(senderFunId,''),CAST(createdAt AS TEXT),CASE WHEN imageData IS NOT NULL AND imageData != '' THEN 1 ELSE 0 END,coalesce(imageName,''),coalesce(imageWidth,0),coalesce(imageHeight,0) FROM Message WHERE roomId=? AND deletedAt IS NULL ORDER BY id DESC LIMIT 50`, roomID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []map[string]any
	for rows.Next() {
		var id int64
		var text, name, uid, from, raw string
		var hasImage int
		var im chatImage
		if err := rows.Scan(&id, &text, &name, &uid, &from, &raw, &hasImage, &im.Name, &im.Width, &im.Height); err != nil {
			return nil, err
		}
		at, err := timestamp(raw)
		if err != nil {
			return nil, err
		}
		msg := map[string]any{"id": id, "text": text, "user": name, "userId": uid, "from": from, "time": at.Format(time.TimeOnly), "roomId": roomID}
		if hasImage == 1 {
			im.URL = h.chatImageURL(id, roomID)
			msg["image"] = im
		}
		list = append(list, msg)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(list) > 0 {
		slices.Reverse(list)
	}
	return list, nil
}

var fileID = regexp.MustCompile("(?i)^file_[a-z0-9_]{8,80}$")

func (h *hub) message(ctx context.Context, p *peer, c command) error {
	if p.room == "" {
		return clientError("请先进入房间")
	}
	d := c.Data
	if c.Event == "deleteMessage" {
		if d.PrivateMessageID != "" {
			for i, m := range h.private {
				if m.id == d.PrivateMessageID && m.room == p.room && (p.admin || m.from == p.id) {
					for q := range h.peers {
						if q.id == m.from || q.id == m.to {
							q.send("privateMessageDeleted", map[string]string{"messageId": m.id})
						}
					}
					h.private = slices.Delete(h.private, i, i+1)
					return nil
				}
			}
			return clientError("不能删除此私聊消息")
		}
		res, err := h.db.ExecContext(ctx, `UPDATE Message SET deletedAt=?,content='',imageData=NULL,imageName=NULL,imageWidth=NULL,imageHeight=NULL WHERE id=? AND roomId=? AND deletedAt IS NULL AND (? OR senderUserId=NULLIF(?,'') OR (senderUserId IS NULL AND senderFunId=?))`, time.Now().UnixMilli(), d.MessageID, p.room, p.admin, p.uid, p.id)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return clientError("不能删除此消息")
		}
		h.broadcast(p.room, "messageDeleted", map[string]int64{"messageId": d.MessageID})
		return nil
	}
	to := d.To
	if c.Event == "callUser" {
		to = d.UserToCall
	}
	var target *peer
	if c.Event != "sendMessage" {
		for q := range h.peers {
			if q.id == to && q.room == p.room && q != p {
				target = q
				break
			}
		}
		if target == nil {
			return clientError("目标成员不在当前房间")
		}
	}
	out := map[string]any{"from": p.id, "user": p.name, "userId": p.uid, "roomId": p.room}
	switch c.Event {
	case "sendMessage", "sendPrivateMessage":
		text := strings.TrimSpace(d.Text)
		if text == "" && d.Image == nil || utf8.RuneCountInString(text) > 2000 || d.Image != nil && !d.Image.valid() {
			return clientError("消息内容或图片无效")
		}
		now := time.Now()
		if d.Image != nil && !p.allowChatImage(now) {
			return clientError("图片发送过于频繁，请稍后再试")
		}
		out["time"], out["text"], out["image"], out["sender"] = now.Format(time.TimeOnly), text, d.Image, p.name
		if target != nil {
			id, err := randomID()
			if err != nil {
				return err
			}
			id = "private_" + id
			h.private = append(h.private, privateEntry{id, p.id, to, p.room})
			if len(h.private) > 2000 {
				h.private = h.private[1:]
			}
			out["id"], out["to"] = id, to
			target.send("receivePrivateMessage", out)
			p.send("receivePrivateMessage", out)
			return nil
		}
		var img, name, width, height any
		if d.Image != nil {
			img, name, width, height = d.Image.URL, d.Image.Name, d.Image.Width, d.Image.Height
		}
		res, err := h.db.ExecContext(ctx, "INSERT INTO Message(content,sender,senderUserId,senderFunId,roomId,createdAt,imageData,imageName,imageWidth,imageHeight) VALUES(?,?,NULLIF(?,''),?,?,?,?,?,?,?)", text, p.name, p.uid, p.id, p.room, now.UnixMilli(), img, name, width, height)
		if err != nil {
			return err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return err
		}
		out["id"] = id
		if d.Image != nil {
			out["image"] = chatImage{
				URL:    h.chatImageURL(id, p.room),
				Name:   d.Image.Name,
				Width:  d.Image.Width,
				Height: d.Image.Height,
			}
		}
		h.broadcast(p.room, "receiveMessage", out)
	case "callUser", "answerCall", "iceCandidate":
		signal, event, key := d.Signal, "callAccepted", "signal"
		if c.Event == "callUser" {
			signal, event = d.SignalData, "callUser"
			out["name"] = p.name
		}
		if c.Event == "iceCandidate" {
			signal, event, key = d.Candidate, "iceCandidate", "candidate"
		}
		if len(signal) == 0 || len(signal) > 128*1024 || signal[0] != '{' {
			return clientError("文件信令无效")
		}
		out[key] = json.RawMessage(signal)
		target.send(event, out)
	case "requestFileTransfer", "acceptFileTransferRequest", "rejectFileTransferRequest":
		if !fileID.MatchString(d.RequestID) {
			return clientError("文件请求无效")
		}
		out["requestId"] = d.RequestID
		if c.Event == "requestFileTransfer" {
			if d.Size <= 0 || d.Size > 64<<20 || d.Name == "" || utf8.RuneCountInString(d.Name) > 255 || len(d.Mime) > 120 {
				return clientError("文件信息无效")
			}
			out["size"], out["name"], out["mime"] = d.Size, d.Name, d.Mime
		}
		target.send(map[string]string{"requestFileTransfer": "fileTransferRequested", "acceptFileTransferRequest": "fileTransferRequestAccepted", "rejectFileTransferRequest": "fileTransferRequestRejected"}[c.Event], out)
	default:
		return clientError("不支持该事件")
	}
	return nil
}
