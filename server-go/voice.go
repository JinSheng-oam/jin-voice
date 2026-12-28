package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

// One publisher per peer and one receiving connection per subscribed source.
// Each subscription is bound to a specific publication until the publisher leaves.
type voiceLink struct {
	pc    *webrtc.PeerConnection
	track *webrtc.TrackLocalStaticRTP
}

func opusMediaEngine() (*webrtc.MediaEngine, error) {
	var m webrtc.MediaEngine
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;useinbandfec=1",
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	return &m, nil
}

func localRTC() *webrtc.API {
	var settings webrtc.SettingEngine
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	media, err := opusMediaEngine()
	if err != nil {
		return webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	}
	return webrtc.NewAPI(webrtc.WithMediaEngine(media), webrtc.WithSettingEngine(settings))
}

func (v *voiceLink) close() {
	if err := v.pc.Close(); err != nil {
		slog.Warn("close voice link", "error", err)
	}
}

func (h *hub) removeLink(p *peer, source string) {
	v := p.voice[source]
	if v == nil {
		return
	}
	delete(p.voice, source)
	go v.close()
	if source != p.id {
		return
	}
	for q := range h.peers {
		if q != p && q.room == p.room {
			h.removeLink(q, source)
			q.send("voiceEnded", source)
		}
	}
}

func (h *hub) stopVoice(p *peer) {
	for source := range p.voice {
		h.removeLink(p, source)
	}
}

func (h *hub) source(room, id string) *voiceLink {
	for q := range h.peers {
		if q.id == id && q.room == room {
			return q.voice[id]
		}
	}
	return nil
}

func (h *hub) offer(ctx context.Context, p *peer, cmd command) error {
	d := cmd.Data
	reject := func(reason string) error {
		p.send("voiceError", map[string]string{"requestId": d.RequestID, "message": reason})
		return nil
	}
	if d.RequestID == "" || len(d.RequestID) > 128 || len(d.SDP) > 32768 || strings.Count(d.SDP, "\nm=") != 1 || !strings.Contains(d.SDP, "\nm=audio ") {
		return reject("Expected one audio offer.")
	}
	h.mu.Lock()
	room := p.room
	pub := h.source(room, d.SourceID)
	h.mu.Unlock()
	sending := d.SourceID == p.id
	if room == "" || d.RoomID != room || (!sending && pub == nil) {
		return reject("No matching room or source.")
	}
	api := h.rtc
	if api == nil {
		api = localRTC()
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return err
	}
	link := &voiceLink{pc: pc}
	installed := false
	defer func() {
		if !installed {
			link.close()
		}
	}()
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state != webrtc.PeerConnectionStateFailed && state != webrtc.PeerConnectionStateClosed {
			return
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		if p.voice[d.SourceID] == link {
			h.removeLink(p, d.SourceID)
			if state == webrtc.PeerConnectionStateFailed {
				p.send("voiceError", map[string]string{"requestId": d.RequestID, "message": "Connection failed."})
			}
		}
	})
	if sending {
		link.track, err = webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", p.id)
		if err != nil {
			return err
		}
		pc.OnTrack(func(remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
			go func() {
				for {
					if _, _, err := receiver.ReadRTCP(); err != nil {
						return
					}
				}
			}()
			if !strings.EqualFold(remote.Codec().MimeType, webrtc.MimeTypeOpus) {
				return
			}
			for {
				pkt, _, err := remote.ReadRTP()
				if err != nil {
					if !errors.Is(err, io.EOF) {
						slog.Debug("read voice", "error", err)
					}
					h.mu.Lock()
					if p.voice[p.id] == link {
						h.removeLink(p, p.id)
					}
					h.mu.Unlock()
					return
				}
				pkt.Header.Extension = false
				pkt.Header.ExtensionProfile = 0
				pkt.Header.Extensions = nil
				if err := link.track.WriteRTP(pkt); err != nil {
					slog.Debug("forward voice", "error", err)
				}
			}
		})
	} else {
		sender, err := pc.AddTrack(pub.track)
		if err != nil {
			return err
		}
		go func() {
			for {
				if _, _, err := sender.ReadRTCP(); err != nil {
					return
				}
			}
		}()
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: d.SDP}); err != nil {
		return reject("Invalid offer.")
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return reject("Cannot negotiate audio.")
	}
	ready := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		return reject("Cannot set answer.")
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(5 * time.Second):
		return reject("ICE gathering timed out.")
	case <-ready:
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if ctx.Err() != nil || p.room != room || (!sending && pub != h.source(room, d.SourceID)) {
		return reject("Source changed.")
	}
	if p.voice == nil {
		p.voice = make(map[string]*voiceLink)
	}
	h.removeLink(p, d.SourceID)
	p.voice[d.SourceID] = link
	installed = true
	p.send("voiceAnswer", map[string]string{"requestId": d.RequestID, "sourceId": d.SourceID, "sdp": pc.LocalDescription().SDP})
	if sending {
		for q := range h.peers {
			if q != p && q.room == room {
				q.send("voiceAvailable", p.id)
			}
		}
	}
	return nil
}
