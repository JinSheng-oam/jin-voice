package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

func (h *hub) syncUser(u user, removed bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p := range h.peers {
		if p.uid != u.ID {
			continue
		}
		if removed {
			p.cancel()
			continue
		}
		p.admin, p.name = u.IsAdmin, u.DisplayName
		p.send("authUserUpdated", u)
		h.members(p.room)
	}
	h.rooms(context.Background(), nil)
}

func (h *hub) adminOnly(fn func(http.ResponseWriter, *http.Request, *user) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if !localRequest(r) {
			problem(w, 403, "Forbidden")
			return
		}
		u, err := sessionUser(r, h.db, w, true)
		if err == nil {
			if u == nil {
				problem(w, 401, "请先登录")
				return
			}
			if !u.IsAdmin {
				problem(w, 403, "需要管理员权限")
				return
			}
			err = fn(w, r, u)
		}
		if err != nil {
			var bad clientError
			switch {
			case errors.As(err, &bad):
				problem(w, 400, bad.Error())
			case errors.Is(err, sql.ErrNoRows):
				problem(w, 404, "未找到记录")
			default:
				slog.Error("admin operation", "error", err)
				problem(w, 500, "操作失败")
			}
		}
	}
}

func (h *hub) adminUser(w http.ResponseWriter, r *http.Request, actor *user) error {
	id := r.PathValue("id")
	remove := r.Method == "DELETE"
	if remove && id == actor.ID {
		return clientError("不能删除自己的账号")
	}
	var patch struct {
		DisplayName *string
		IsAdmin     *bool
	}
	if !remove && json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&patch) != nil {
		return clientError("无效参数")
	}
	ctx := r.Context()
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var u user
	var count int
	err = tx.QueryRowContext(ctx, `SELECT id,email,displayName,isAdmin,(SELECT count(*) FROM User WHERE isAdmin=1) FROM User WHERE id=? AND EXISTS (SELECT 1 FROM User WHERE id=? AND isAdmin=1)`, id, actor.ID).Scan(&u.ID, &u.Email, &u.DisplayName, &u.IsAdmin, &count)
	if err != nil {
		return err
	}
	if u.IsAdmin && count <= 1 && (remove || patch.IsAdmin != nil && !*patch.IsAdmin) {
		return clientError("至少保留一名管理员")
	}
	if remove {
		if _, err = tx.ExecContext(ctx, "UPDATE Room SET ownerId=? WHERE ownerId=?", actor.ID, id); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "DELETE FROM Session WHERE userId=?", id); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "DELETE FROM User WHERE id=?", id); err != nil {
			return err
		}
	} else {
		if patch.IsAdmin != nil {
			u.IsAdmin = *patch.IsAdmin
		}
		if patch.DisplayName != nil {
			u.DisplayName = strings.TrimSpace(*patch.DisplayName)
			n := utf8.RuneCountInString(u.DisplayName)
			if n < 2 || n > 24 {
				return clientError("昵称应为 2 至 24 个字符")
			}
		}
		if _, err = tx.ExecContext(ctx, "UPDATE User SET isAdmin=?,displayName=?,updatedAt=? WHERE id=?", u.IsAdmin, u.DisplayName, time.Now().UnixMilli(), id); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	h.syncUser(u, remove)
	respond(w, 200, map[string]any{"success": true, "user": u})
	return nil
}
