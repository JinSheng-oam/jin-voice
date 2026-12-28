package main

import (
	"errors"
	"github.com/pion/webrtc/v4"
	"net"
	"os"
)

var publicRTC *webrtc.API

func startRTC() (func() error, error) {
	ip := net.ParseIP(os.Getenv("MEDIASOUP_ANNOUNCED_IP"))
	if ip == nil || ip.To4() == nil || ip.IsUnspecified() || ip.IsMulticast() {
		return nil, errors.New("invalid announced IPv4")
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: 40100})
	if err != nil {
		return nil, err
	}
	mux := webrtc.NewICEUDPMux(nil, conn)
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetICEUDPMux(mux)
	settings.SetLite(true)
	settings.SetNAT1To1IPs([]string{ip.String()}, webrtc.ICECandidateTypeHost)
	media, err := opusMediaEngine()
	if err != nil {
		_ = mux.Close()
		return nil, err
	}
	publicRTC = webrtc.NewAPI(webrtc.WithMediaEngine(media), webrtc.WithSettingEngine(settings))
	return mux.Close, nil
}
