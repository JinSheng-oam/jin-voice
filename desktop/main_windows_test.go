package main

import "testing"

func TestTrusted(t *testing.T) {
	for _, raw := range []string{"https://voice.jinworld.cn.evil.example", "http://voice.jinworld.cn", "https://voice.jinworld.cn@other.example", "https://voice.jinworld.cn/path", "about:blank"} {
		if trusted(raw) {
			t.Fatal(raw)
		}
	}
	if !trusted(server + "/?roomId=room_test") {
		t.Fatal("room links must work")
	}
}

func TestKeys(t *testing.T) {
	for code, want := range map[string]int{"Space": 32, "KeyV": 86, "ShiftRight": 161, "ControlLeft": 162, "Digit0": 48, "Numpad9": 105, "F24": 135, "F25": 0, "Key": 0, "Keyv": 0, "Alt": 0, "": 0} {
		if got := key(code); got != want {
			t.Errorf("%s: %d", code, got)
		}
	}
}
