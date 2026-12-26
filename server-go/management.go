package main

import (
	"context"
	"database/sql"
	"regexp"
	"strings"
	"unicode/utf8"
)

type clientError string

func (e clientError) Error() string { return string(e) }

var guestPattern = regexp.MustCompile("^[a-zA-Z0-9-]{16,128}$")

func (p *peer) owns(owner, guest string) bool {
	return p.admin || owner != "" && owner == p.uid || owner == "" && guest != "" && guest == p.guest
}

func (p *peer) reply(cmd command, msg string) {
	if cmd.Ack != 0 {
		p.send("ack", map[string]any{"id": cmd.Ack, "success": msg == "", "error": msg})
		return
	}
	p.send("roomError", map[string]any{"message": msg, "joinId": cmd.JoinID})
}

func (h *hub) manage(ctx context.Context, p *peer, c command) error {
	d := c.Data
	id := d.RoomID
	var owner, guest sql.NullString
	var name string
	err := h.db.QueryRowContext(ctx, "SELECT ownerId,ownerGuestId,name FROM Room WHERE id=?", id).Scan(&owner, &guest, &name)
	if err != nil {
		return err
	}
	if !p.owns(owner.String, guest.String) {
		return clientError("仅房主或管理员可操作")
	}
	switch c.Event {
	case "renameRoom":
		name = strings.TrimSpace(d.RoomName)
		if len(name) == 0 || utf8.RuneCountInString(name) > 40 {
			return clientError("房间名无效")
		}
		if _, err := h.db.ExecContext(ctx, "UPDATE Room SET name=? WHERE id=?", name, id); err != nil {
			return err
		}
		for q := range h.peers {
			q.send("roomRenamed", map[string]string{"roomId": id, "roomName": name, "name": name})
		}
	case "setRoomLocked":
		if _, err := h.db.ExecContext(ctx, "UPDATE Room SET isLocked=? WHERE id=?", d.Locked, id); err != nil {
			return err
		}
		h.broadcast(id, "roomLockChanged", map[string]any{"roomId": id, "isLocked": d.Locked})
	case "deleteRoom":
		tx, err := h.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, "DELETE FROM Message WHERE roomId=?", id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM Room WHERE id=?", id); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
		for q := range h.peers {
			if q.room == id {
				h.stopVoice(q)
				q.room = ""
				q.send("roomDeleted", map[string]string{"roomId": id, "roomName": name})
			}
		}
	case "removeRoomMember":
		found := false
		for q := range h.peers {
			if q.room == id && q != p && q.id == d.TargetFunID {
				h.stopVoice(q)
				q.room = ""
				q.send("removedFromRoom", map[string]string{"roomId": id, "message": "你已被移出房间"})
				found = true
			}
		}
		if !found {
			return clientError("成员不在房间")
		}
		h.members(id)
	case "requestRoomMute":
		for q := range h.peers {
			if q.room == id && q != p {
				q.send("hostMuteRequested", map[string]string{"roomId": id, "message": "房主已请求全员静音"})
			}
		}
		return nil
	}
	h.rooms(ctx, nil)
	return nil
}
