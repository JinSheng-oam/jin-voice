package main

import (
	"context"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

func TestVoiceBothDirections(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	a, b := &peer{id: "a", room: "r", out: make(chan event, 16)}, &peer{id: "b", room: "r", out: make(chan event, 16)}
	h := hub{db: testDatabase(t), peers: map[*peer]bool{a: true, b: true}}
	defer func() { h.mu.Lock(); defer h.mu.Unlock(); h.stopVoice(a); h.stopVoice(b) }()
	connect := func(p, source *peer, received chan byte) *webrtc.TrackLocalStaticSample {
		t.Helper()
		pc, err := localRTC().NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := pc.Close(); err != nil {
				t.Error(err)
			}
		})
		var track *webrtc.TrackLocalStaticSample
		if p == source {
			track, err = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", p.id)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}); err != nil {
				t.Fatal(err)
			}
		} else {
			pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
				pkt, _, err := remote.ReadRTP()
				if err == nil && len(pkt.Payload) > 0 {
					received <- pkt.Payload[0]
				}
			})
			if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
				t.Fatal(err)
			}
		}
		offer, err := pc.CreateOffer(nil)
		if err != nil {
			t.Fatal(err)
		}
		ready := webrtc.GatheringCompletePromise(pc)
		if err := pc.SetLocalDescription(offer); err != nil {
			t.Fatal(err)
		}
		select {
		case <-ready:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		var cmd command
		cmd.Data.RoomID = "r"
		cmd.Data.SourceID = source.id
		cmd.Data.RequestID = p.id + source.id
		cmd.Data.SDP = pc.LocalDescription().SDP
		if err := h.offer(ctx, p, cmd); err != nil {
			t.Fatal(err)
		}
		for {
			select {
			case ev := <-p.out:
				if ev.Event == "voiceAvailable" {
					continue
				}
				if ev.Event != "voiceAnswer" {
					t.Fatal(ev)
				}
				if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: ev.Data.(map[string]string)["sdp"]}); err != nil {
					t.Fatal(err)
				}
				return track
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		}
	}
	ta, tb := connect(a, a, nil), connect(b, b, nil)
	ra, rb := make(chan byte, 1), make(chan byte, 1)
	connect(a, b, ra)
	connect(b, a, rb)
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for ra != nil || rb != nil {
		select {
		case <-ticker.C:
			for tr, marker := range map[*webrtc.TrackLocalStaticSample]byte{ta: 1, tb: 2} {
				if err := tr.WriteSample(media.Sample{Data: []byte{marker, 0, 0}, Duration: 20 * time.Millisecond}); err != nil {
					t.Fatal(err)
				}
			}
		case v := <-ra:
			if v != 2 {
				t.Fatal(v)
			}
			ra = nil
		case v := <-rb:
			if v != 1 {
				t.Fatal(v)
			}
			rb = nil
		case <-ctx.Done():
			t.Fatal("one-way or missing RTP")
		}
	}
	var leave command
	leave.Event = "leaveRoom"
	leave.Data.RoomID = a.room
	if err := h.dispatch(ctx, a, nil, leave); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if a.room != "" {
		t.Fatal("room not cleared")
	}
	if len(a.voice) != 0 || len(b.voice) != 1 || b.voice[b.id] == nil {
		t.Fatal("stale subscription")
	}
}

func TestVoiceStripsRTPHeaderExtensions(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	a, b := &peer{id: "pub", room: "r", out: make(chan event, 16)}, &peer{id: "sub", room: "r", out: make(chan event, 16)}
	h := hub{db: testDatabase(t), peers: map[*peer]bool{a: true, b: true}}
	defer func() { h.mu.Lock(); defer h.mu.Unlock(); h.stopVoice(a); h.stopVoice(b) }()

	pubPC, err := localRTC().NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pubPC.Close() })
	pubTrack, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "pub")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pubPC.AddTransceiverFromTrack(pubTrack, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}); err != nil {
		t.Fatal(err)
	}

	subPC, err := localRTC().NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = subPC.Close() })
	gotPkt := make(chan *rtp.Packet, 1)
	subPC.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		pkt, _, err := remote.ReadRTP()
		if err == nil {
			gotPkt <- pkt
		}
	})
	if _, err := subPC.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}

	negotiate := func(pc *webrtc.PeerConnection, p *peer, sourceID string) {
		t.Helper()
		offer, err := pc.CreateOffer(nil)
		if err != nil {
			t.Fatal(err)
		}
		ready := webrtc.GatheringCompletePromise(pc)
		if err := pc.SetLocalDescription(offer); err != nil {
			t.Fatal(err)
		}
		select {
		case <-ready:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		var cmd command
		cmd.Data.RoomID = "r"
		cmd.Data.SourceID = sourceID
		cmd.Data.RequestID = p.id + sourceID
		cmd.Data.SDP = pc.LocalDescription().SDP
		if err := h.offer(ctx, p, cmd); err != nil {
			t.Fatal(err)
		}
		for {
			select {
			case ev := <-p.out:
				if ev.Event == "voiceAvailable" {
					continue
				}
				if ev.Event != "voiceAnswer" {
					t.Fatalf("unexpected event: %+v", ev)
				}
				if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: ev.Data.(map[string]string)["sdp"]}); err != nil {
					t.Fatal(err)
				}
				return
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		}
	}

	negotiate(pubPC, a, a.id)
	negotiate(subPC, b, a.id)

	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	var seq uint16 = 1
	var ts uint32 = 960
	for {
		select {
		case <-ticker.C:
			pkt := &rtp.Packet{
				Header: rtp.Header{
					Version:          2,
					PayloadType:      111,
					SequenceNumber:   seq,
					Timestamp:        ts,
					SSRC:             0x12345678,
					ExtensionProfile: 0xBEDE,
				},
				Payload: []byte{0xAB, 0xCD, 0xEF},
			}
			if err := pkt.Header.SetExtension(3, []byte{0x42}); err != nil {
				t.Fatal(err)
			}
			seq++
			ts += 960
			if err := pubTrack.WriteRTP(pkt); err != nil {
				t.Fatal(err)
			}
		case pkt := <-gotPkt:
			if pkt.Header.Extension || pkt.Header.ExtensionProfile != 0 || len(pkt.Header.Extensions) != 0 {
				t.Fatalf("expected stripped RTP header extensions, got ext=%v profile=%#x exts=%+v", pkt.Header.Extension, pkt.Header.ExtensionProfile, pkt.Header.Extensions)
			}
			return
		case <-ctx.Done():
			t.Fatal("timed out waiting for forwarded RTP packet")
		}
	}
}
