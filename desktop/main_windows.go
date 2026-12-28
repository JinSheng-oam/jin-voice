package main

import (
	"context"
	_ "embed"
	"fmt"
	"html"
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed bridge.js
var bridge string

var server = "https://voice.jinworld.cn"
var asyncKey = syscall.NewLazyDLL("user32.dll").NewProc("GetAsyncKeyState")

func canonicalOrigin(raw string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" || u.User != nil || !strings.EqualFold(u.Scheme, "https") {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port != "" && port != "443" {
		host += ":" + port
	}
	return "https://" + host, u.Path == "/" || u.Path == ""
}

func trusted(raw string) bool {
	origin, ok := canonicalOrigin(raw)
	expected, expectedOK := canonicalOrigin(server)
	return ok && expectedOK && origin == expected
}

func key(code string) int {
	if len(code) == 4 && strings.HasPrefix(code, "Key") && code[3] >= 'A' && code[3] <= 'Z' {
		return int(code[3])
	}
	for prefix, base := range map[string]int{"Digit": 48, "Numpad": 96} {
		if s, ok := strings.CutPrefix(code, prefix); ok && len(s) == 1 && s[0] >= '0' && s[0] <= '9' {
			return base + int(s[0]-'0')
		}
	}
	if s, ok := strings.CutPrefix(code, "F"); ok {
		if n, err := strconv.Atoi(s); err == nil && n >= 1 && n <= 24 && s == strconv.Itoa(n) {
			return 111 + n
		}
	}
	return map[string]int{"Space": 32, "ShiftLeft": 160, "ShiftRight": 161, "ControlLeft": 162, "ControlRight": 163, "AltLeft": 164, "AltRight": 165,
		"MetaLeft": 91, "MetaRight": 92, "Tab": 9, "Backspace": 8, "Escape": 27, "Enter": 13, "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40,
		"Semicolon": 186, "Equal": 187, "Comma": 188, "Minus": 189, "Period": 190, "Slash": 191, "Backquote": 192, "BracketLeft": 219, "Backslash": 220, "BracketRight": 221, "Quote": 222,
		"NumpadAdd": 107, "NumpadSubtract": 109, "NumpadMultiply": 106, "NumpadDivide": 111, "NumpadDecimal": 110, "CapsLock": 20, "Insert": 45, "Delete": 46, "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34}[code]
}

type listener struct {
	mu     sync.Mutex
	cancel context.CancelFunc
}

func (l *listener) handle(w application.Window, msg string, origin *application.OriginInfo) {
	if origin == nil || !trusted(origin.Origin) || !trusted(origin.TopOrigin) || len(msg) > 80 {
		return
	}
	parts := strings.Split(msg, ":")
	if len(parts) != 3 || parts[0] != "jinvoice" {
		return
	}
	id, err := strconv.ParseUint(parts[1], 10, 32)
	if err != nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cancel != nil {
		l.cancel()
		l.cancel = nil
	}
	vk := key(parts[2])
	send := func(state string) {
		w.ExecJS(fmt.Sprintf("if(location.origin===%q && location.pathname==='/') window.__jinvoiceKey?.(%d,%q)", server, id, state))
	}
	if parts[2] == "" {
		return
	}
	if vk == 0 {
		send("unsupported")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	l.cancel = cancel
	send("ready")
	go func() {
		tick := time.NewTicker(15 * time.Millisecond)
		defer tick.Stop()
		down := false
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				state, _, _ := asyncKey.Call(uintptr(vk))
				if pressed := state&0x8000 != 0; pressed != down {
					down = pressed
					send(strconv.FormatBool(pressed))
				}
			}
		}
	}()
}

func main() {
	if v := os.Getenv("JINVOICE_DESKTOP_SERVER_URL"); v != "" {
		server = strings.TrimSuffix(v, "/")
	}
	if !trusted(server) || server == "https://" {
		log.Fatal("invalid desktop HTTPS origin")
	}
	if err := asyncKey.Find(); err != nil {
		log.Fatal(err)
	}
	var keys listener
	js := fmt.Sprintf("(%s)(%q);", bridge, server)
	handler := keys.handle
	if len(os.Args) == 2 && os.Args[1] == "--smoke" {
		handler = func(w application.Window, msg string, origin *application.OriginInfo) {
			if msg == "jinvoice:smoke-ok" && origin != nil && trusted(origin.Origin) && trusted(origin.TopOrigin) {
				fmt.Println("WebView2: page, socket and push-to-talk bridge ready")
				application.Get().Quit()
				return
			}
			keys.handle(w, msg, origin)
		}
		js += `if (window.jinvoiceDesktop) {
			const t=setInterval(async()=>{
				if(!window.__JINVOICE_SOCKET__?.connected || !document.querySelector('#root > *')) return;
				clearInterval(t);
				await window.jinvoiceDesktop.setPushToTalkAccelerator('F24');
				window.chrome.webview.postMessage('jinvoice:smoke-ok');
			},500);
		}`
		time.AfterFunc(30*time.Second, func() { log.Fatal("WebView2 smoke timeout") })
	}
	app := application.New(application.Options{
		Name: "JinVoice", RawMessageHandler: handler,
		Windows: application.WindowsOptions{DisabledFeatures: []string{"BackForwardCache"}},
	})
	app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title: "JinVoice", Width: 1280, Height: 820, MinWidth: 960, MinHeight: 620,
		HTML:        `<!doctype html><meta charset=utf-8><title>JinVoice</title><meta http-equiv="refresh" content="0;url=` + html.EscapeString(server) + `">`,
		JS:          js,
		Permissions: map[application.PermissionType]application.Permission{application.PermissionCamera: application.PermissionDeny, application.PermissionGeolocation: application.PermissionDeny},
	})
	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
