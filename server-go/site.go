package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var numbers = map[string]float64{"backgroundBlur": 40, "backgroundOpacity": 100, "panelOpacity": 100, "panelBlur": 100, "panelGlow": 30, "lgOpacity": 100, "lgBlur": 100, "lgSaturation": 300, "lgBrightness": 300, "lgEdgeHighlight": 100, "lgEdgeHighlightBottom": 100, "lgInnerGlow": 100, "lgInsetShadow": 100}
var mediaFile = regexp.MustCompile("^[a-zA-Z0-9_-]+[.](jpg|png|avif|webp|mp4|webm|ogv)$")
var itemID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")
var embedded = regexp.MustCompile("^data:image/(jpeg|png|webp|avif);base64,[a-zA-Z0-9+/]+={0,2}$")

func validURL(s string) bool {
	if strings.HasPrefix(s, "data:") {
		return len(s) <= 300000 && embedded.MatchString(s)
	}
	if len(s) > 2048 {
		return false
	}
	if strings.HasPrefix(s, "/site-media/") {
		return mediaFile.MatchString(strings.TrimPrefix(s, "/site-media/"))
	}
	u, err := url.Parse(s)
	return err == nil && u.Host != "" && (u.Scheme == "http" || u.Scheme == "https")
}

func siteValue(k string, v any) (any, error) {
	if max, ok := numbers[k]; ok {
		if n, ok := v.(float64); ok && n >= 0 && n <= max && n == float64(int(n)) {
			return int(n), nil
		}
	} else {
		s, _ := v.(string)
		switch k {
		case "backgroundMode":
			if s == "preset" || s == "media" || s == "image" {
				return s, nil
			}
		case "backgroundPreset":
			if s == "aurora" || s == "midnight-grid" || s == "minimal-paper" || s == "sunset-flow" {
				return s, nil
			}
		case "backgroundMediaType":
			if s == "image" || s == "video" {
				return s, nil
			}
		case "backgroundImageUrl":
			if v == nil || v == "" {
				return nil, nil
			}
			if validURL(s) {
				return s, nil
			}
		case "backgroundMediaId":
			if v == nil || v == "" {
				return nil, nil
			}
			if itemID.MatchString(s) {
				return s, nil
			}
		case "backgroundMediaLibrary":
			items, ok := v.([]any)
			if !ok || len(items) > 24 {
				break
			}
			seen := map[string]bool{}
			for _, entry := range items {
				item, _ := entry.(map[string]any)
				id, _ := item["id"].(string)
				src, _ := item["url"].(string)
				name, _ := item["name"].(string)
				if seen[id] || !itemID.MatchString(id) || !validURL(src) || name == "" || len(name) > 512 || (item["type"] != "image" && item["type"] != "video") {
					return nil, clientError("背景媒体无效")
				}
				seen[id] = true
			}
			b, err := json.Marshal(items)
			return string(b), err
		}
	}
	return nil, clientError("无效主题参数")
}

func (h *hub) appearance(ctx context.Context) (map[string]any, error) {
	rows, err := h.db.QueryContext(ctx, "SELECT *, CAST(updatedAt AS TEXT) AS stamp FROM SiteAppearance WHERE id=1")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	if !rows.Next() {
		return nil, rows.Err()
	}
	vals := make([]any, len(keys))
	for i := range vals {
		vals[i] = new(any)
	}
	if err := rows.Scan(vals...); err != nil {
		return nil, err
	}
	result := map[string]any{}
	for i, k := range keys {
		value := *vals[i].(*any)
		switch k {
		case "id", "createdAt", "updatedAt":
			continue
		case "stamp":
			t, err := timestamp(fmt.Sprint(value))
			if err != nil {
				return nil, err
			}
			result["updatedAt"] = t.Format("2006-01-02T15:04:05.000Z")
			continue
		case "backgroundMediaLibrary":
			var items []any
			if err := json.Unmarshal([]byte(fmt.Sprint(value)), &items); err != nil {
				return nil, err
			}
			value = items
		}
		result[k] = value
	}
	return result, nil
}

func (h *hub) saveAppearance(w http.ResponseWriter, r *http.Request, _ *user) error {
	var patch map[string]any
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&patch); err != nil {
		return clientError("无效主题")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	ctx := r.Context()
	old, err := h.appearance(ctx)
	if err != nil {
		return err
	}
	if patch["expectedUpdatedAt"] != old["updatedAt"] {
		problem(w, 409, "主题已更新，请刷新后重试")
		return nil
	}
	delete(patch, "expectedUpdatedAt")
	now := time.Now().UnixMilli()
	cols := []string{"updatedAt=?"}
	args := []any{now}
	for k, v := range patch {
		normalized, err := siteValue(k, v)
		if err != nil {
			return err
		}
		cols = append(cols, k+"=?")
		args = append(args, normalized)
	}
	tx, err := h.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO SiteAppearance(id,updatedAt) VALUES(1,?)", now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE SiteAppearance SET "+strings.Join(cols, ",")+" WHERE id=1", args...); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	next, err := h.appearance(ctx)
	if err != nil {
		return err
	}
	for p := range h.peers {
		p.send("siteAppearanceUpdated", next)
	}
	respond(w, 200, map[string]any{"appearance": next})
	return nil
}

func mediaDir() string {
	return filepath.Join(filepath.Dir(os.Getenv("JINVOICE_GO_DATABASE")), "site-media")
}
func (h *hub) upload(w http.ResponseWriter, r *http.Request, _ *user) error {
	const limit = 100 << 20
	id, err := randomID()
	if err != nil {
		return err
	}
	name, err := url.PathUnescape(r.Header.Get("X-File-Name"))
	if err != nil || len(name) > 512 {
		return clientError("无效文件名")
	}
	if name == "" {
		name = id
	}
	mime := strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0])
	ext := map[string]string{"image/jpeg": "jpg", "image/webp": "webp", "image/avif": "avif", "image/png": "png", "video/webm": "webm", "video/mp4": "mp4", "video/ogg": "ogv"}[mime]
	if ext == "" {
		return clientError("不支持的媒体格式")
	}
	dir := mediaDir()
	if err := os.MkdirAll(dir, 0750); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	size, err := io.Copy(f, http.MaxBytesReader(w, r.Body, limit))
	if closeErr := f.Close(); closeErr != nil {
		return closeErr
	}
	if err != nil || size == 0 {
		return clientError("上传失败，文件上限为 100 MB")
	}
	kind := "image"
	if strings.HasPrefix(mime, "video/") {
		kind = "video"
		ext = "mp4"
		ctx, cancel := context.WithTimeout(r.Context(), 100*time.Second)
		defer cancel()
		tmp := f.Name() + ".mp4"
		defer os.Remove(tmp)
		cmd := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,ogg", "-i", f.Name(), "-an", "-vf", "scale=trunc(iw/2)*2:trunc(min(1080\\,ih)/2)*2", "-c:v", "libx264", "-threads", "2", "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp)
		if err := cmd.Run(); err != nil {
			return clientError("视频转码失败")
		}
		info, err := os.Stat(tmp)
		if err != nil {
			return err
		}
		size = info.Size()
		if size > limit {
			return clientError("转码结果过大")
		}
		if err := os.Rename(tmp, filepath.Join(dir, id+"."+ext)); err != nil {
			return err
		}
	} else {
		file, err := os.Open(f.Name())
		if err != nil {
			return err
		}
		var head [512]byte
		n, err := file.Read(head[:])
		file.Close()
		if err != nil {
			return err
		}
		if http.DetectContentType(head[:n]) != mime && !(ext == "avif" && n >= 12 && string(head[4:12]) == "ftypavif") {
			return clientError("文件类型不匹配")
		}
		if err := os.Rename(f.Name(), filepath.Join(dir, id+"."+ext)); err != nil {
			return err
		}
	}
	respond(w, 201, map[string]any{"media": map[string]any{"id": id, "url": "/site-media/" + id + "." + ext, "type": kind, "source": "upload", "size": size, "name": name}})
	return nil
}
func (h *hub) siteRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/site-appearance", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		data, err := h.appearance(r.Context())
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			slog.Error("appearance", "error", err)
			problem(w, 500, "主题读取失败")
			return
		}
		respond(w, 200, map[string]any{"appearance": data})
	})
	mux.HandleFunc("GET /site-media/{name}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		if !mediaFile.MatchString(name) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
		http.ServeFile(w, r, filepath.Join(mediaDir(), name))
	})
	mux.HandleFunc("PATCH /api/admin/site-appearance", h.adminOnly(h.saveAppearance))
	mux.HandleFunc("POST /api/admin/site-media", h.adminOnly(h.upload))
}
