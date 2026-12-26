package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"sync"

	"github.com/pion/webrtc/v4"
)

// Only the parent process authorizes membership. No HTTP or database access.
func voiceWorker() error {
	ip := net.ParseIP(os.Getenv("MEDIASOUP_ANNOUNCED_IP"))
	if ip == nil || ip.To4() == nil || ip.IsUnspecified() || ip.IsMulticast() {
		return errors.New("invalid announced IPv4")
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: 40100})
	if err != nil {
		return err
	}
	mux := webrtc.NewICEUDPMux(nil, conn)
	defer mux.Close()
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetICEUDPMux(mux)
	settings.SetLite(true)
	settings.SetNAT1To1IPs([]string{ip.String()}, webrtc.ICECandidateTypeHost)
	h := &hub{peers: make(map[*peer]bool), rtc: webrtc.NewAPI(webrtc.WithSettingEngine(settings))}
	peers := make(map[string]*peer)
	enc := json.NewEncoder(os.Stdout)
	var mu sync.Mutex
	send := func(id string, ev event) {
		mu.Lock()
		defer mu.Unlock()
		if err := enc.Encode(struct {
			ID string `json:"id"`
			event
		}{id, ev}); err != nil {
			os.Exit(1)
		}
	}
	send("", event{"ready", nil})
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(nil, 128<<10)
	for scanner.Scan() {
		var msg struct {
			ID, Room string
			command
		}
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			return err
		}
		p := peers[msg.ID]
		switch msg.Event {
		case "join":
			h.mu.Lock()
			if p != nil {
				h.stopVoice(p)
				delete(h.peers, p)
			}
			p = &peer{id: msg.ID, room: msg.Room}
			p.deliver = func(ev event) { send(msg.ID, ev) }
			peers[msg.ID] = p
			h.peers[p] = true
			for other := range h.peers {
				if other != p && other.room == p.room && other.voice[other.id] != nil {
					p.send("voiceAvailable", other.id)
				}
			}
			h.mu.Unlock()
		case "leave":
			if p != nil {
				h.mu.Lock()
				h.stopVoice(p)
				delete(h.peers, p)
				delete(peers, p.id)
				h.mu.Unlock()
			}
		case "voiceOffer":
			if p != nil && p.room == msg.Data.RoomID {
				if err := h.offer(context.Background(), p, msg.command); err != nil {
					return err
				}
			}
		}
	}
	return scanner.Err()
}
