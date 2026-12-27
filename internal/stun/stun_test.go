package stun

import (
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"net"
	"net/netip"
	"testing"
	"time"
)

func testTransaction() [12]byte {
	return [12]byte{0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b}
}

func testRequest(transaction [12]byte, attrs ...[]byte) []byte {
	body := make([]byte, 0, 64)
	for _, attr := range attrs {
		body = append(body, attr...)
	}
	packet := make([]byte, headerSize, headerSize+len(body))
	binary.BigEndian.PutUint16(packet[0:2], bindingRequest)
	binary.BigEndian.PutUint16(packet[2:4], uint16(len(body)))
	binary.BigEndian.PutUint32(packet[4:8], magicCookie)
	copy(packet[8:20], transaction[:])
	return append(packet, body...)
}

func testAttribute(attrType uint16, value []byte) []byte {
	padded := (len(value) + 3) &^ 3
	attr := make([]byte, attributeHeader+padded)
	binary.BigEndian.PutUint16(attr[0:2], attrType)
	binary.BigEndian.PutUint16(attr[2:4], uint16(len(value)))
	copy(attr[attributeHeader:], value)
	return attr
}

func addFingerprint(transaction [12]byte, attrs ...[]byte) []byte {
	request := testRequest(transaction, attrs...)
	binary.BigEndian.PutUint16(request[2:4], uint16(len(request)-headerSize+attributeHeader+4))
	sum := crc32.ChecksumIEEE(request) ^ fingerprintXOR
	fingerprint := make([]byte, 8)
	binary.BigEndian.PutUint16(fingerprint[0:2], attrFingerprint)
	binary.BigEndian.PutUint16(fingerprint[2:4], 4)
	binary.BigEndian.PutUint32(fingerprint[4:8], sum)
	return append(request, fingerprint...)
}

type responseAttribute struct {
	attrType uint16
	value    []byte
}

func parseResponse(t *testing.T, packet []byte, wantType uint16, transaction [12]byte) []responseAttribute {
	t.Helper()
	if len(packet) < headerSize {
		t.Fatalf("short response: %d", len(packet))
	}
	if got := binary.BigEndian.Uint16(packet[0:2]); got != wantType {
		t.Fatalf("response type = %#04x, want %#04x", got, wantType)
	}
	if got := binary.BigEndian.Uint32(packet[4:8]); got != magicCookie {
		t.Fatalf("response cookie = %#x", got)
	}
	if string(packet[8:20]) != string(transaction[:]) {
		t.Fatalf("response transaction mismatch")
	}
	if got, want := int(binary.BigEndian.Uint16(packet[2:4])), len(packet)-headerSize; got != want {
		t.Fatalf("response length = %d, want %d", got, want)
	}
	var attrs []responseAttribute
	for offset := headerSize; offset < len(packet); {
		if len(packet)-offset < attributeHeader {
			t.Fatalf("truncated response attribute")
		}
		attrType := binary.BigEndian.Uint16(packet[offset : offset+2])
		attrLen := int(binary.BigEndian.Uint16(packet[offset+2 : offset+4]))
		padded := (attrLen + 3) &^ 3
		if offset+attributeHeader+padded > len(packet) {
			t.Fatalf("response attribute exceeds message")
		}
		value := append([]byte(nil), packet[offset+4:offset+4+attrLen]...)
		attrs = append(attrs, responseAttribute{attrType: attrType, value: value})
		offset += attributeHeader + padded
	}
	return attrs
}

func decodeXORMappedAddress(t *testing.T, transaction [12]byte, attrs []responseAttribute) netip.AddrPort {
	t.Helper()
	var value []byte
	for _, attr := range attrs {
		if attr.attrType == attrXORMappedAddress {
			value = attr.value
			break
		}
	}
	if value == nil {
		t.Fatal("missing XOR-MAPPED-ADDRESS")
	}
	if len(value) < 4 {
		t.Fatalf("short XOR-MAPPED-ADDRESS: %d", len(value))
	}
	port := binary.BigEndian.Uint16(value[2:4]) ^ uint16(magicCookie>>16)
	switch value[1] {
	case 0x01:
		if len(value) != 8 {
			t.Fatalf("IPv4 XOR-MAPPED-ADDRESS length = %d", len(value))
		}
		ip := make(net.IP, 4)
		for i := range ip {
			ip[i] = value[4+i] ^ byte(uint32(magicCookie)>>uint(24-8*i))
		}
		return netip.AddrPortFrom(netip.AddrFrom4([4]byte(ip)), port)
	case 0x02:
		if len(value) != 20 {
			t.Fatalf("IPv6 XOR-MAPPED-ADDRESS length = %d", len(value))
		}
		var mask [16]byte
		binary.BigEndian.PutUint32(mask[0:4], magicCookie)
		copy(mask[4:], transaction[:])
		ip := make(net.IP, 16)
		for i := range ip {
			ip[i] = value[4+i] ^ mask[i]
		}
		return netip.AddrPortFrom(netip.AddrFrom16([16]byte(ip)), port)
	default:
		t.Fatalf("unexpected address family %#x", value[1])
		return netip.AddrPort{}
	}
}

func truncatedAttribute(transaction [12]byte) []byte {
	packet := make([]byte, headerSize+4)
	binary.BigEndian.PutUint16(packet[0:2], bindingRequest)
	binary.BigEndian.PutUint16(packet[2:4], 4)
	binary.BigEndian.PutUint32(packet[4:8], magicCookie)
	copy(packet[8:20], transaction[:])
	binary.BigEndian.PutUint16(packet[20:22], 0x0001)
	binary.BigEndian.PutUint16(packet[22:24], 4)
	return packet
}

func TestBindingResponseIPv4AndIPv6(t *testing.T) {
	t.Parallel()
	transaction := testTransaction()
	for _, source := range []netip.AddrPort{
		netip.MustParseAddrPort("192.0.2.17:54321"),
		netip.MustParseAddrPort("[2001:db8::17]:54321"),
	} {
		response, ok := answerBinding(testRequest(transaction), source)
		if !ok {
			t.Fatalf("no response for %s", source)
		}
		attrs := parseResponse(t, response, bindingSuccess, transaction)
		if got := decodeXORMappedAddress(t, transaction, attrs); got != source {
			t.Fatalf("mapped address = %s, want %s", got, source)
		}
	}
}

func TestBindingUnmapsIPv4Source(t *testing.T) {
	t.Parallel()
	transaction := testTransaction()
	source := netip.MustParseAddrPort("[::ffff:192.0.2.17]:54321")
	response, ok := answerBinding(testRequest(transaction), source)
	if !ok {
		t.Fatal("no response for IPv4-mapped source")
	}
	attrs := parseResponse(t, response, bindingSuccess, transaction)
	if got, want := decodeXORMappedAddress(t, transaction, attrs), netip.MustParseAddrPort("192.0.2.17:54321"); got != want {
		t.Fatalf("mapped address = %s, want %s", got, want)
	}
}

func TestBindingIgnoresMalformedAndNonBindingMessages(t *testing.T) {
	t.Parallel()
	transaction := testTransaction()
	source := netip.MustParseAddrPort("192.0.2.17:54321")
	request := testRequest(transaction)
	badLength := append([]byte(nil), request...)
	badLength[3] = 4
	badCookie := append([]byte(nil), request...)
	badCookie[4] = 0
	wrongMethod := append([]byte(nil), request...)
	binary.BigEndian.PutUint16(wrongMethod[0:2], 0x0003)
	for name, packet := range map[string][]byte{
		"short":       request[:19],
		"bad method":  wrongMethod,
		"bad cookie":  badCookie,
		"bad length":  badLength,
		"trailing":    append(append([]byte(nil), request...), 0),
		"oversize":    make([]byte, maxPacketSize+1),
		"bad padding": testRequest(transaction, []byte{0x00, 0x34, 0x12, 0x00, 1}),
		"truncated":   truncatedAttribute(transaction),
	} {
		if response, ok := answerBinding(packet, source); ok || response != nil {
			t.Fatalf("%s packet received a response", name)
		}
	}
}

func TestBindingAttributeValidation(t *testing.T) {
	t.Parallel()
	transaction := testTransaction()
	source := netip.MustParseAddrPort("192.0.2.17:54321")

	response, ok := answerBinding(testRequest(transaction, testAttribute(0x1234, []byte{1})), source)
	if !ok {
		t.Fatal("unknown required attribute did not receive a response")
	}
	attrs := parseResponse(t, response, bindingError, transaction)
	var code, unknown bool
	for _, attr := range attrs {
		switch attr.attrType {
		case attrErrorCode:
			code = len(attr.value) == 4 && attr.value[2] == 4 && attr.value[3] == 0x14
		case attrUnknownAttributes:
			unknown = len(attr.value) == 2 && binary.BigEndian.Uint16(attr.value) == 0x1234
		}
	}
	if !code || !unknown {
		t.Fatalf("unexpected 420 response attributes: %+v", attrs)
	}

	response, ok = answerBinding(testRequest(transaction, testAttribute(0x9234, []byte{1})), source)
	if !ok {
		t.Fatal("unknown optional attribute was rejected")
	}
	parseResponse(t, response, bindingSuccess, transaction)

	valid := addFingerprint(transaction, testAttribute(0x8022, []byte("test")))
	if _, ok := answerBinding(valid, source); !ok {
		t.Fatal("valid fingerprint was rejected")
	}
	tampered := append([]byte(nil), valid...)
	tampered[len(tampered)-1] ^= 1
	if _, ok := answerBinding(tampered, source); ok {
		t.Fatal("tampered fingerprint was accepted")
	}
}

func TestRateLimiterBoundsAndRefill(t *testing.T) {
	t.Parallel()
	limiter := newRateLimiter(1, 2, 2, time.Minute)
	now := time.Unix(100, 0)
	a := netip.MustParseAddr("192.0.2.1")
	b := netip.MustParseAddr("192.0.2.2")
	c := netip.MustParseAddr("192.0.2.3")
	if !limiter.allow(a, now) || !limiter.allow(a, now) {
		t.Fatal("initial burst was rejected")
	}
	if limiter.allow(a, now) {
		t.Fatal("burst was not limited")
	}
	if !limiter.allow(a, now.Add(time.Second)) {
		t.Fatal("token did not refill")
	}
	if !limiter.allow(b, now) {
		t.Fatal("separate source should have its own bucket")
	}
	if limiter.allow(c, now) {
		t.Fatal("entry cap was not enforced")
	}
	limiter.cleanup(now.Add(2 * time.Minute))
	if len(limiter.entries) != 0 {
		t.Fatalf("stale entries not reclaimed: %d", len(limiter.entries))
	}
}

func TestRateLimiterThrottlesFullMapCleanup(t *testing.T) {
	t.Parallel()
	limiter := newRateLimiter(1, 1, 1, time.Minute)
	now := time.Unix(100, 0)
	old := netip.MustParseAddr("192.0.2.1")
	fresh := netip.MustParseAddr("192.0.2.2")
	if !limiter.allow(old, now) {
		t.Fatal("initial entry rejected")
	}
	checkTime := now.Add(3 * time.Minute) // old is stale
	limiter.lastCleanup = checkTime       // cleanup ran at the same instant
	if limiter.allow(fresh, checkTime) {
		t.Fatal("full limiter admitted a new source before the cleanup interval elapsed")
	}
	if _, ok := limiter.entries[old]; !ok {
		t.Fatal("throttled path unexpectedly swept entries")
	}
	if !limiter.allow(fresh, checkTime.Add(sourceCleanupInterval)) {
		t.Fatal("new source was not admitted after the cleanup interval")
	}
	if len(limiter.entries) != 1 {
		t.Fatalf("entries after throttled cleanup = %d, want 1", len(limiter.entries))
	}
}

func TestServerLimitsResponsesBySource(t *testing.T) {
	t.Parallel()
	now := time.Unix(100, 0)
	srv := &Server{
		sources: newRateLimiter(1, 1, 10, time.Minute),
		global:  newRateLimiter(100, 100, 1, time.Minute),
	}
	source := netip.MustParseAddrPort("192.0.2.17:54321")
	packet := testRequest(testTransaction())
	if _, ok := srv.responseFor(packet, source, now); !ok {
		t.Fatal("first response was rejected")
	}
	if _, ok := srv.responseFor(packet, source, now); ok {
		t.Fatal("second response in the same instant was not limited")
	}
	if _, ok := srv.responseFor(packet, source, now.Add(time.Second)); !ok {
		t.Fatal("response was still limited after refill")
	}
}

func TestServerUDP(t *testing.T) {
	t.Parallel()
	srv, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		_ = srv.Close()
		select {
		case err := <-done:
			if err != nil && !errors.Is(err, net.ErrClosed) {
				t.Errorf("Serve: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Serve did not stop")
		}
	})

	client, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	transaction := testTransaction()
	serverAddr := srv.AddrPort()
	if _, err := client.WriteToUDPAddrPort(make([]byte, maxPacketSize+1), serverAddr); err != nil {
		t.Fatal(err)
	}
	if _, err := client.WriteToUDPAddrPort(testRequest(transaction), serverAddr); err != nil {
		t.Fatal(err)
	}
	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	packet := make([]byte, 512)
	n, _, err := client.ReadFromUDP(packet)
	if err != nil {
		t.Fatal(err)
	}
	attrs := parseResponse(t, packet[:n], bindingSuccess, transaction)
	local := client.LocalAddr().(*net.UDPAddr)
	want := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), uint16(local.Port))
	if got := decodeXORMappedAddress(t, transaction, attrs); got != want {
		t.Fatalf("mapped address = %s, want %s", got, want)
	}
	if err := srv.Close(); err != nil {
		t.Fatalf("repeated Close: %v", err)
	}
}

func TestServerUDPIPv6(t *testing.T) {
	t.Parallel()
	srv, err := Listen("[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		_ = srv.Close()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("Serve: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Serve did not stop")
		}
	})

	client, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Skipf("IPv6 client socket unavailable: %v", err)
	}
	defer client.Close()
	transaction := testTransaction()
	if _, err := client.WriteToUDPAddrPort(testRequest(transaction), srv.AddrPort()); err != nil {
		t.Fatal(err)
	}
	if err := client.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	packet := make([]byte, 512)
	n, _, err := client.ReadFromUDP(packet)
	if err != nil {
		t.Fatal(err)
	}
	attrs := parseResponse(t, packet[:n], bindingSuccess, transaction)
	got := decodeXORMappedAddress(t, transaction, attrs)
	local := client.LocalAddr().(*net.UDPAddr)
	want := netip.AddrPortFrom(netip.MustParseAddr("::1"), uint16(local.Port))
	if got != want {
		t.Fatalf("mapped IPv6 address = %s, want %s", got, want)
	}
}
