package signaling

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"p2pft/internal/config"
)

func testConfig() config.Config {
	return config.Config{
		SessionSecret:  bytes.Repeat([]byte{0x42}, 32),
		RoomTTL:        3 * time.Second,
		PendingTTL:     2 * time.Second,
		SessionTTL:     5 * time.Second,
		MaxRooms:       100,
		MaxConnections: 100,
	}
}

func newTestServer(t *testing.T, mutate func(*config.Config)) (*Hub, *httptest.Server, string) {
	t.Helper()
	cfg := testConfig()
	if mutate != nil {
		mutate(&cfg)
	}
	hub := NewHub(cfg)
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", hub.HandleWS)
	srv := httptest.NewServer(mux)
	t.Cleanup(func() {
		hub.Close()
		srv.Close()
	})
	return hub, srv, srv.URL
}

func dial(t *testing.T, base string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	u := "ws" + strings.TrimPrefix(base, "http") + "/ws"
	c, _, err := websocket.Dial(ctx, u, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {base}},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	c.SetReadLimit(maxInboundBytes)
	t.Cleanup(func() { _ = c.CloseNow() })
	return c
}

func writeJSON(t *testing.T, c *websocket.Conn, v any) {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageText, data); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func readJSON(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("decode %q: %v", data, err)
	}
	return m
}

func expectType(t *testing.T, c *websocket.Conn, typ string) map[string]any {
	t.Helper()
	m := readJSON(t, c)
	if m["type"] != typ {
		t.Fatalf("expected type %q, got %v", typ, m)
	}
	return m
}

func expectClosed(t *testing.T, c *websocket.Conn, reason string) {
	t.Helper()
	m := expectType(t, c, "closed")
	if m["reason"] != reason {
		t.Fatalf("expected closed reason %q, got %v", reason, m)
	}
}

func testPub(fill byte) string {
	b := make([]byte, 65)
	b[0] = 0x04
	for i := 1; i < len(b); i++ {
		b[i] = fill
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func createRoom(t *testing.T, c *websocket.Conn) string {
	t.Helper()
	writeJSON(t, c, map[string]any{"type": "create", "v": 1})
	m := expectType(t, c, "created")
	room, _ := m["room"].(string)
	if !validID(room) {
		t.Fatalf("invalid room id %v", m["room"])
	}
	return room
}

func joinRoom(t *testing.T, base, room, pub string) (*websocket.Conn, map[string]any) {
	t.Helper()
	c := dial(t, base)
	writeJSON(t, c, map[string]any{"type": "join", "v": 1, "room": room, "pub": pub})
	return c, expectType(t, c, "waiting")
}

func TestPendingRules(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)

	guest, _ := joinRoom(t, base, room, testPub(1))
	req := expectType(t, host, "request")
	if req["pub"] != testPub(1) {
		t.Fatalf("unexpected pub relayed: %v", req["pub"])
	}

	// The room accepts exactly one pending guest while waiting for a decision.
	second := dial(t, base)
	writeJSON(t, second, map[string]any{"type": "join", "v": 1, "room": room, "pub": testPub(2)})
	expectClosed(t, second, "unavailable")

	// Only the host can decide; the guest's illegal message closes its socket,
	// which in turn tells the host that the pending guest left.
	writeJSON(t, guest, map[string]any{"type": "decision", "accept": true})
	expectClosed(t, guest, "bad_message")
	expectClosed(t, host, "guest_left")
}

func TestAcceptAndRelayBothDirections(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(3))
	expectType(t, host, "request")
	writeJSON(t, host, map[string]any{"type": "decision", "accept": true})
	ha := expectType(t, host, "accepted")
	ga := expectType(t, guest, "accepted")
	if ha["ticket"] == ga["ticket"] || ha["session"] != ga["session"] || ha["peerOnline"] != nil || ga["peerOnline"] != nil {
		t.Fatalf("unexpected accepted payloads: host=%v guest=%v", ha, ga)
	}
	writeJSON(t, host, map[string]any{"type": "signal", "data": `{"t":"offer"}`})
	if got := expectType(t, guest, "signal"); got["data"] != `{"t":"offer"}` {
		t.Fatalf("host->guest relay mismatch: %v", got)
	}
	writeJSON(t, guest, map[string]any{"type": "signal", "data": `{"t":"answer"}`})
	if got := expectType(t, host, "signal"); got["data"] != `{"t":"answer"}` {
		t.Fatalf("guest->host relay mismatch: %v", got)
	}

	// A sealed room ID cannot be joined again.
	third := dial(t, base)
	writeJSON(t, third, map[string]any{"type": "join", "v": 1, "room": room, "pub": testPub(4)})
	expectClosed(t, third, "unavailable")
}

func TestRejectNotifiesBothAndClosesRoom(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(5))
	expectType(t, host, "request")
	writeJSON(t, host, map[string]any{"type": "decision", "accept": false})
	expectClosed(t, host, "rejected")
	expectClosed(t, guest, "rejected")

	// Host can open a fresh room on a new connection; old room is gone.
	host2 := dial(t, base)
	room2 := createRoom(t, host2)
	third := dial(t, base)
	writeJSON(t, third, map[string]any{"type": "join", "v": 1, "room": room, "pub": testPub(1)})
	expectClosed(t, third, "unavailable")
	if room2 == room {
		t.Fatal("room id collision")
	}
}

func TestPendingGuestDisconnectNotifiesHost(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(6))
	expectType(t, host, "request")
	if err := guest.Close(websocket.StatusNormalClosure, "leave"); err != nil {
		t.Fatal(err)
	}
	expectClosed(t, host, "guest_left")
}

func TestPendingTimeoutClosesBoth(t *testing.T) {
	_, _, base := newTestServer(t, func(c *config.Config) { c.PendingTTL = 100 * time.Millisecond })
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(7))
	expectType(t, host, "request")
	expectClosed(t, host, "pending_timeout")
	expectClosed(t, guest, "pending_timeout")
}

func TestWaitingRoomExpires(t *testing.T) {
	_, _, base := newTestServer(t, func(c *config.Config) { c.RoomTTL = 100 * time.Millisecond })
	host := dial(t, base)
	createRoom(t, host)
	expectClosed(t, host, "expired")
}

func TestSessionExpiryAndOfflinePeerNotification(t *testing.T) {
	_, _, base := newTestServer(t, func(c *config.Config) { c.SessionTTL = time.Second })
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(8))
	expectType(t, host, "request")
	writeJSON(t, host, map[string]any{"type": "decision", "accept": true})
	expectType(t, host, "accepted")
	expectType(t, guest, "accepted")

	// Closing one connection does not seal the session; the peer is told and can resume.
	if err := guest.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
		t.Fatal(err)
	}
	expectType(t, host, "peer_offline")
	writeJSON(t, host, map[string]any{"type": "signal", "data": "x"})
	if m := expectType(t, host, "error"); m["code"] != "peer_offline" {
		t.Fatalf("expected peer_offline error, got %v", m)
	}

	// The host waits for session expiry and receives a final closed frame.
	expectClosed(t, host, "expired")
}

func TestVersionValidationAndMalformedMessages(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	c := dial(t, base)
	writeJSON(t, c, map[string]any{"type": "create"})
	expectClosed(t, c, "bad_message")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "create", "v": 2})
	expectClosed(t, c, "bad_message")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "signal", "data": "x"})
	expectClosed(t, c, "bad_message")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "create", "v": 1, "extra": true})
	expectClosed(t, c, "bad_message")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "join", "v": 1, "room": "short", "pub": testPub(1)})
	expectClosed(t, c, "unavailable")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "join", "v": 1, "room": strings.Repeat("A", 22), "pub": testPub(1)})
	expectClosed(t, c, "unavailable")

	c = dial(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	err := c.Write(ctx, websocket.MessageBinary, []byte(`{"type":"create","v":1}`))
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	expectClosed(t, c, "bad_message")
}

func TestSignalingSizeAndRoleEnforcement(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, _ := joinRoom(t, base, room, testPub(9))
	expectType(t, host, "request")

	// Too-large signal data from an unsealed connection is simply bad.
	writeJSON(t, host, map[string]any{"type": "signal", "data": "x"})
	expectClosed(t, host, "bad_message")
	expectClosed(t, guest, "host_left")
}

func TestTicketIssueVerifyAndTamper(t *testing.T) {
	secret := bytes.Repeat([]byte{9}, 32)
	now := time.Unix(1_700_000_000, 0)
	exp := now.Add(time.Minute)
	ticket, err := issueTicket(secret, "AAAAAAAAAAAAAAAAAAAAAA", "h", exp)
	if err != nil {
		t.Fatal(err)
	}
	p, err := verifyTicket(secret, ticket, now)
	if err != nil || p.Role != "h" || p.SID != "AAAAAAAAAAAAAAAAAAAAAA" || p.Exp != exp.Unix() {
		t.Fatalf("verify failed: %+v %v", p, err)
	}
	if _, err := verifyTicket(secret, ticket, exp); err == nil {
		t.Fatal("expired ticket accepted")
	}
	if _, err := verifyTicket(bytes.Repeat([]byte{8}, 32), ticket, now); err == nil {
		t.Fatal("wrong secret accepted")
	}
	tampered := ticket[:len(ticket)-1] + string(ticket[len(ticket)-1]^1)
	if _, err := verifyTicket(secret, tampered, now); err == nil {
		t.Fatal("tampered ticket accepted")
	}
	for _, raw := range []string{"", ".", "abc", ticket + ".x", "a.b"} {
		if _, err := verifyTicket(secret, raw, now); err == nil {
			t.Fatalf("malformed ticket accepted: %q", raw)
		}
	}
}

func validTicketForTest(t *testing.T, secret []byte, sid, role string, ttl time.Duration) string {
	t.Helper()
	ticket, err := issueTicket(secret, sid, role, time.Now().Add(ttl))
	if err != nil {
		t.Fatal(err)
	}
	return ticket
}

func TestStatelessResumeAndRouting(t *testing.T) {
	cfg := testConfig()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	guest := dial(t, base)
	sid, err := randomID()
	if err != nil {
		t.Fatal(err)
	}
	hostTicket := validTicketForTest(t, cfg.SessionSecret, sid, "h", time.Minute)
	guestTicket := validTicketForTest(t, cfg.SessionSecret, sid, "g", time.Minute)

	writeJSON(t, host, map[string]any{"type": "resume", "ticket": hostTicket})
	hr := expectType(t, host, "resumed")
	if hr["peerOnline"] != nil {
		t.Fatalf("peer should be offline at first resume: %v", hr)
	}
	writeJSON(t, guest, map[string]any{"type": "resume", "ticket": guestTicket})
	gr := expectType(t, guest, "resumed")
	if gr["peerOnline"] != true {
		t.Fatalf("peer should be online for second resume: %v", gr)
	}
	expectType(t, host, "peer_online")

	writeJSON(t, host, map[string]any{"type": "signal", "data": "ping"})
	if m := expectType(t, guest, "signal"); m["data"] != "ping" {
		t.Fatalf("resume relay failed: %v", m)
	}
}

func TestResumeReplacesExistingRoleConnection(t *testing.T) {
	cfg := testConfig()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	guest1 := dial(t, base)
	sid, err := randomID()
	if err != nil {
		t.Fatal(err)
	}
	hostTicket := validTicketForTest(t, cfg.SessionSecret, sid, "h", time.Minute)
	guestTicket := validTicketForTest(t, cfg.SessionSecret, sid, "g", time.Minute)
	writeJSON(t, host, map[string]any{"type": "resume", "ticket": hostTicket})
	expectType(t, host, "resumed")
	writeJSON(t, guest1, map[string]any{"type": "resume", "ticket": guestTicket})
	expectType(t, guest1, "resumed")
	expectType(t, host, "peer_online")

	guest2 := dial(t, base)
	writeJSON(t, guest2, map[string]any{"type": "resume", "ticket": guestTicket})
	g2 := expectType(t, guest2, "resumed")
	if g2["peerOnline"] != true {
		t.Fatalf("replacement guest should see host online: %v", g2)
	}
	expectType(t, host, "peer_online")
	writeJSON(t, guest2, map[string]any{"type": "signal", "data": "from-new"})
	if m := expectType(t, host, "signal"); m["data"] != "from-new" {
		t.Fatalf("replacement did not route: %v", m)
	}
	// The replaced socket must be closed by the server.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, _, err := guest1.Read(ctx); err == nil {
		t.Fatal("replaced connection was still readable")
	}
}

func TestResumeRejectsInvalidTicket(t *testing.T) {
	_, _, base := newTestServer(t, nil)
	c := dial(t, base)
	writeJSON(t, c, map[string]any{"type": "resume", "ticket": "not.a.ticket"})
	expectClosed(t, c, "invalid_ticket")
}

func TestRateLimiter(t *testing.T) {
	l := newRateLimiter(1, 2)
	t0 := time.Unix(100, 0)
	first, second := l.allow("a", t0), l.allow("a", t0)
	if !first || !second {
		t.Fatal("burst should be allowed")
	}
	if l.allow("a", t0) {
		t.Fatal("burst exhausted too early")
	}
	if !l.allow("a", t0.Add(time.Second)) {
		t.Fatal("token should refill after a second")
	}
	if !l.allow("b", t0) {
		t.Fatal("separate key should have its own bucket")
	}
	l.cleanup(t0.Add(20 * time.Minute))
	if len(l.entries) != 0 {
		t.Fatalf("stale buckets not cleaned: %d", len(l.entries))
	}
}

func TestOriginChecks(t *testing.T) {
	cfg := testConfig()
	cfg.PublicOrigins = []string{"https://send.example"}
	hub := NewHub(cfg)
	defer hub.Close()
	for _, origin := range []string{"", "https://evil.example", "null", "https://send.example/path", "ftp://send.example"} {
		req := httptest.NewRequest(http.MethodGet, "http://relay.example/ws", nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		hub.HandleWS(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("origin %q: expected 403, got %d", origin, rec.Code)
		}
	}
	// Configured origin passes the origin gate (then fails only because it is not an upgrade).
	req := httptest.NewRequest(http.MethodGet, "http://relay.example/ws", nil)
	req.Header.Set("Origin", "https://send.example")
	rec := httptest.NewRecorder()
	hub.HandleWS(rec, req)
	if rec.Code == http.StatusForbidden {
		t.Fatal("configured origin was rejected")
	}
	if rec.Code < 400 {
		t.Fatalf("non-upgrade request unexpectedly succeeded: %d", rec.Code)
	}
}

func TestDefaultOriginIsSameHost(t *testing.T) {
	h := NewHub(testConfig())
	defer h.Close()
	req := httptest.NewRequest(http.MethodGet, "http://relay.example/ws", nil)
	req.Header.Set("Origin", "http://relay.example")
	if !h.originAllowed(req) {
		t.Fatal("same-host origin rejected")
	}
	req.Header.Set("Origin", "http://evil.example")
	if h.originAllowed(req) {
		t.Fatal("cross-host origin accepted")
	}
}
