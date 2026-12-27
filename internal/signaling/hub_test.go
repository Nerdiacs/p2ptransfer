package signaling

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"p2ptransfer/internal/config"
	"p2ptransfer/internal/stats"
)

func testConfig() config.Config {
	return config.Config{
		SessionSecret:  bytes.Repeat([]byte{0x42}, 32),
		PendingTTL:     2 * time.Second,
		SessionTTL:     5 * time.Second,
		MaxRooms:       100,
		MaxConnections: 200,
	}
}

func newTestServer(t *testing.T, mutate func(*config.Config)) (*Hub, *httptest.Server, string) {
	return newTestServerWithStats(t, mutate, nil)
}

func newTestServerWithStats(t *testing.T, mutate func(*config.Config), store *stats.Store) (*Hub, *httptest.Server, string) {
	t.Helper()
	cfg := testConfig()
	if mutate != nil {
		mutate(&cfg)
	}
	hub := NewHub(cfg, store)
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
	writeJSON(t, c, map[string]any{"type": "create", "v": 3})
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
	writeJSON(t, c, map[string]any{"type": "join", "v": 3, "room": room, "pub": pub})
	return c, expectType(t, c, "waiting")
}

// joinRequest joins and returns the connection plus the host-side request id.
func joinRequest(t *testing.T, base, room, pub string, host *websocket.Conn) (*websocket.Conn, string) {
	t.Helper()
	c, _ := joinRoom(t, base, room, pub)
	req := expectType(t, host, "request")
	if req["pub"] != pub {
		t.Fatalf("unexpected pub relayed: %v", req["pub"])
	}
	id, _ := req["client"].(string)
	if !validID(id) {
		t.Fatalf("invalid request id %v", req["client"])
	}
	return c, id
}

func acceptClient(t *testing.T, host *websocket.Conn, id string) (string, string) {
	t.Helper()
	writeJSON(t, host, map[string]any{"type": "decision", "client": id, "accept": true})
	ha := expectType(t, host, "accepted")
	if ha["client"] != id {
		t.Fatalf("host accepted wrong client: %v", ha)
	}
	return id, ""
}

func acceptClientAndGuest(t *testing.T, host *websocket.Conn, guest *websocket.Conn, id string) string {
	t.Helper()
	acceptClient(t, host, id)
	ga := expectType(t, guest, "accepted")
	ticket, _ := ga["ticket"].(string)
	if ticket == "" {
		t.Fatalf("missing guest ticket: %v", ga)
	}
	if ga["session"] == nil {
		t.Fatalf("missing guest session: %v", ga)
	}
	return ticket
}

func hubCounts(h *Hub) (rooms, sessions, clients int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.rooms), len(h.sessions), len(h.clients)
}

func waitForClients(t *testing.T, h *Hub, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		_, _, clients := hubCounts(h)
		if clients == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	_, _, clients := hubCounts(h)
	t.Fatalf("clients = %d, want %d", clients, want)
}

func TestMultiplePendingAndPerClientDecisions(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)

	guest1, id1 := joinRequest(t, base, room, testPub(1), host)
	guest2, id2 := joinRequest(t, base, room, testPub(2), host)
	if id1 == id2 {
		t.Fatal("request ids collide")
	}

	// Only the host can decide. The offending guest is closed and the host is
	// notified for that slot only; the room remains active.
	writeJSON(t, guest1, map[string]any{"type": "decision", "client": id1, "accept": true})
	expectClosed(t, guest1, "bad_message")
	closed := expectType(t, host, "request_closed")
	if closed["client"] != id1 || closed["reason"] != "guest_left" {
		t.Fatalf("unexpected request_closed: %v", closed)
	}

	// Denying guest2 frees its slot but leaves the URL/room alive.
	writeJSON(t, host, map[string]any{"type": "decision", "client": id2, "accept": false})
	expectClosed(t, guest2, "rejected")
	closed = expectType(t, host, "request_closed")
	if closed["client"] != id2 || closed["reason"] != "rejected" {
		t.Fatalf("unexpected rejection notice: %v", closed)
	}
	guest3, id3 := joinRequest(t, base, room, testPub(3), host)
	acceptClientAndGuest(t, host, guest3, id3)

	// A fourth guest can still use the same room link while the host is active.
	guest4, id4 := joinRequest(t, base, room, testPub(4), host)
	acceptClientAndGuest(t, host, guest4, id4)
}

func TestAcceptedMultiClientSignalingIsolation(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	g1, id1 := joinRequest(t, base, room, testPub(3), host)
	g2, id2 := joinRequest(t, base, room, testPub(4), host)
	acceptClientAndGuest(t, host, g1, id1)
	acceptClientAndGuest(t, host, g2, id2)

	writeJSON(t, host, map[string]any{"type": "signal", "client": id1, "data": `{"t":"offer","who":1}`})
	if got := expectType(t, g1, "signal"); got["data"] != `{"t":"offer","who":1}` {
		t.Fatalf("client 1 relay mismatch: %v", got)
	}
	writeJSON(t, g2, map[string]any{"type": "signal", "data": `{"t":"answer","who":2}`})
	got := expectType(t, host, "signal")
	if got["client"] != id2 || got["data"] != `{"t":"answer","who":2}` {
		t.Fatalf("host relay mismatch: %v", got)
	}
}

func TestMaxClientsAndSlotRemoval(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guests := make([]*websocket.Conn, 0, config.MaxClientsPerRoom)
	ids := make([]string, 0, config.MaxClientsPerRoom)
	for i := 0; i < config.MaxClientsPerRoom; i++ {
		g, id := joinRequest(t, base, room, testPub(byte(i+1)), host)
		guests = append(guests, g)
		ids = append(ids, id)
	}
	full := dial(t, base)
	writeJSON(t, full, map[string]any{"type": "join", "v": 3, "room": room, "pub": testPub(99)})
	expectClosed(t, full, "room_full")

	// Removing a slot keeps the room link usable for a new client.
	writeJSON(t, host, map[string]any{"type": "remove", "client": ids[0]})
	expectClosed(t, guests[0], "removed")
	replacement, id := joinRequest(t, base, room, testPub(100), host)
	acceptClientAndGuest(t, host, replacement, id)
}

func TestPendingGuestDisconnectAndTimeoutKeepRoom(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, func(c *config.Config) { c.PendingTTL = 100 * time.Millisecond })
	host := dial(t, base)
	room := createRoom(t, host)

	guest, id := joinRequest(t, base, room, testPub(6), host)
	if err := guest.Close(websocket.StatusNormalClosure, "leave"); err != nil {
		t.Fatal(err)
	}
	msg := expectType(t, host, "request_closed")
	if msg["client"] != id || msg["reason"] != "guest_left" {
		t.Fatalf("unexpected disconnect notice: %v", msg)
	}

	guest2, id2 := joinRequest(t, base, room, testPub(7), host)
	msg = expectType(t, host, "request_closed")
	if msg["client"] != id2 || msg["reason"] != "pending_timeout" {
		t.Fatalf("unexpected timeout notice: %v", msg)
	}
	expectClosed(t, guest2, "pending_timeout")

	// Host and link are still live after guest-side timeouts.
	_, id3 := joinRequest(t, base, room, testPub(8), host)
	_ = id3
}

func TestHostCloseRemovesEverything(t *testing.T) {
	t.Parallel()
	hub, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	pending, pendingID := joinRequest(t, base, room, testPub(8), host)
	guest, id := joinRequest(t, base, room, testPub(9), host)
	acceptClientAndGuest(t, host, guest, id)

	// Guest signaling disconnect keeps the accepted slot for resume.
	if err := guest.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
		t.Fatal(err)
	}
	offline := expectType(t, host, "peer_offline")
	if offline["client"] != id {
		t.Fatalf("unexpected peer_offline: %v", offline)
	}

	// An explicit close tears down the room, all sessions and all guests.
	writeJSON(t, host, map[string]any{"type": "close"})
	expectClosed(t, host, "closed")
	expectClosed(t, pending, "host_left")
	waitForClients(t, hub, 0)
	if rooms, sessions, _ := hubCounts(hub); rooms != 0 || sessions != 0 {
		t.Fatalf("state leaked after host close: rooms=%d sessions=%d pending=%s", rooms, sessions, pendingID)
	}
}

func TestHostSocketDisconnectRemovesEverything(t *testing.T) {
	t.Parallel()
	hub, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(10), host)
	acceptClientAndGuest(t, host, guest, id)

	if err := host.Close(websocket.StatusNormalClosure, "tab closed"); err != nil {
		t.Fatal(err)
	}
	expectClosed(t, guest, "host_left")
	waitForClients(t, hub, 0)
	if rooms, sessions, _ := hubCounts(hub); rooms != 0 || sessions != 0 {
		t.Fatalf("state leaked after host disconnect: rooms=%d sessions=%d", rooms, sessions)
	}
}

func TestGuestResumeAndHostAuthority(t *testing.T) {
	t.Parallel()
	hub, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(11), host)
	ticket := acceptClientAndGuest(t, host, guest, id)

	if err := guest.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
		t.Fatal(err)
	}
	expectType(t, host, "peer_offline")
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "x"})
	if m := expectType(t, host, "error"); m["code"] != "peer_offline" || m["client"] != id {
		t.Fatalf("expected peer_offline client error, got %v", m)
	}

	guest2 := dial(t, base)
	writeJSON(t, guest2, map[string]any{"type": "resume", "ticket": ticket})
	resumed := expectType(t, guest2, "resumed")
	if resumed["peerOnline"] != true {
		t.Fatalf("host should be online for resumed guest: %v", resumed)
	}
	online := expectType(t, host, "peer_online")
	if online["client"] != id {
		t.Fatalf("unexpected peer_online: %v", online)
	}
	writeJSON(t, guest2, map[string]any{"type": "signal", "data": "resumed"})
	if m := expectType(t, host, "signal"); m["client"] != id || m["data"] != "resumed" {
		t.Fatalf("resume relay failed: %v", m)
	}

	// Replacing an existing guest connection kicks the old socket.
	guest3 := dial(t, base)
	writeJSON(t, guest3, map[string]any{"type": "resume", "ticket": ticket})
	expectType(t, guest3, "resumed")
	expectType(t, host, "peer_online")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, _, err := guest2.Read(ctx); err == nil {
		t.Fatal("replaced connection was still readable")
	}

	// Once the host closes, the signed ticket is useless and creates no state.
	writeJSON(t, host, map[string]any{"type": "close"})
	expectClosed(t, guest3, "host_left")
	late := dial(t, base)
	writeJSON(t, late, map[string]any{"type": "resume", "ticket": ticket})
	expectClosed(t, late, "invalid_ticket")
	if rooms, sessions, _ := hubCounts(hub); rooms != 0 || sessions != 0 {
		t.Fatalf("ticket recreated state: rooms=%d sessions=%d", rooms, sessions)
	}
}

func TestHostExpireRemovesAcceptedClientAndRejectsLateResume(t *testing.T) {
	t.Parallel()
	hub, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	pending, pendingID := joinRequest(t, base, room, testPub(12), host)
	guest, id := joinRequest(t, base, room, testPub(13), host)
	ticket := acceptClientAndGuest(t, host, guest, id)

	writeJSON(t, host, map[string]any{"type": "expire", "client": pendingID})
	if msg := expectType(t, host, "error"); msg["code"] != "stale_client" || msg["client"] != pendingID {
		t.Fatalf("pending expire should be stale: %v", msg)
	}

	writeJSON(t, host, map[string]any{"type": "expire", "client": id})
	expectClosed(t, guest, "connection_lost")
	// The pending slot and host room remain usable.
	writeJSON(t, host, map[string]any{"type": "remove", "client": pendingID})
	expectClosed(t, pending, "removed")

	writeJSON(t, host, map[string]any{"type": "expire", "client": id})
	if msg := expectType(t, host, "error"); msg["code"] != "stale_client" || msg["client"] != id {
		t.Fatalf("duplicate expire should be stale: %v", msg)
	}
	late := dial(t, base)
	writeJSON(t, late, map[string]any{"type": "resume", "ticket": ticket})
	expectClosed(t, late, "invalid_ticket")
	if rooms, sessions, _ := hubCounts(hub); rooms != 1 || sessions != 0 {
		t.Fatalf("expired session leaked: rooms=%d sessions=%d", rooms, sessions)
	}
}

func TestResumeRejectsForgedAndRoleTickets(t *testing.T) {
	t.Parallel()
	cfg := testConfig()
	_, _, base := newTestServer(t, nil)
	secret := cfg.SessionSecret
	now := time.Now()
	hostTicket, err := issueTicket(secret, "AAAAAAAAAAAAAAAAAAAAAA", "h", now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	c := dial(t, base)
	writeJSON(t, c, map[string]any{"type": "resume", "ticket": hostTicket})
	expectClosed(t, c, "invalid_ticket")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "resume", "ticket": "not.a.ticket"})
	expectClosed(t, c, "invalid_ticket")
}

func TestVersionValidationAndMalformedMessages(t *testing.T) {
	t.Parallel()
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
	writeJSON(t, c, map[string]any{"type": "create", "v": 3, "extra": true})
	expectClosed(t, c, "bad_message")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "join", "v": 3, "room": "short", "pub": testPub(1)})
	expectClosed(t, c, "unavailable")

	c = dial(t, base)
	writeJSON(t, c, map[string]any{"type": "join", "v": 3, "room": strings.Repeat("A", 22), "pub": testPub(1)})
	expectClosed(t, c, "unavailable")

	c = dial(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	err := c.Write(ctx, websocket.MessageBinary, []byte(`{"type":"create","v":3}`))
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	expectClosed(t, c, "bad_message")
}

func TestSignalingSizeAndRoleEnforcement(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(9), host)
	acceptClientAndGuest(t, host, guest, id)

	// Signaling for an unknown client id is a non-fatal stale slot error; the
	// room and existing guests must survive.
	writeJSON(t, host, map[string]any{"type": "signal", "client": "AAAAAAAAAAAAAAAAAAAAAA", "data": "x"})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" || m["client"] != "AAAAAAAAAAAAAAAAAAAAAA" {
		t.Fatalf("unexpected stale signal error: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "still-here"})
	if m := expectType(t, guest, "signal"); m["data"] != "still-here" {
		t.Fatalf("guest was disconnected by stale host signal: %v", m)
	}
}

func TestOversizedEscapedSignalDoesNotCloseHost(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(12), host)
	acceptClientAndGuest(t, host, guest, id)

	// Find a peer string whose inbound frame fits below the read limit but whose
	// escaped outbound host frame would exceed it after adding the client id.
	measure := func(n int) (int, int) {
		candidate := strings.Repeat(`"`, n)
		inbound, err := json.Marshal(map[string]any{"type": "signal", "data": candidate})
		if err != nil {
			t.Fatal(err)
		}
		outbound, err := json.Marshal(serverMsg{Type: "signal", Client: id, Data: candidate})
		if err != nil {
			t.Fatal(err)
		}
		return len(inbound), len(outbound)
	}
	lo, hi := 1, maxSignalBytes
	for lo < hi {
		mid := (lo + hi) / 2
		if _, outbound := measure(mid); outbound > maxInboundBytes {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	inLen, outLen := measure(lo)
	if inLen > maxInboundBytes || outLen <= maxInboundBytes {
		t.Fatalf("could not construct boundary escaped signal: in=%d out=%d n=%d", inLen, outLen, lo)
	}
	data := strings.Repeat(`"`, lo)
	writeJSON(t, guest, map[string]any{"type": "signal", "data": data})
	// The sender is rejected, not the host.
	expectClosed(t, guest, "bad_message")
	if m := expectType(t, host, "peer_offline"); m["client"] != id {
		t.Fatalf("host did not stay connected after rejected guest signal: %v", m)
	}
	// Host signaling still works on the surviving room.
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "x"})
	if m := expectType(t, host, "error"); m["code"] != "peer_offline" {
		t.Fatalf("room did not survive rejected oversized signal: %v", m)
	}
}

func TestOversizedHostSignalIsNonFatal(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(13), host)
	acceptClientAndGuest(t, host, guest, id)

	// A host signal over the per-signal data bound is rejected per command
	// without closing the host or room.
	data := strings.Repeat("a", maxSignalBytes+1)
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": data})
	if m := expectType(t, host, "error"); m["code"] != "signal_too_large" {
		t.Fatalf("unexpected oversized host signal reply: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "ok"})
	if m := expectType(t, guest, "signal"); m["data"] != "ok" {
		t.Fatalf("host room was closed by oversized signal: %v", m)
	}
}

func TestStaleHostSlotCommandsKeepRoomAlive(t *testing.T) {
	t.Parallel()
	_, _, base := newTestServer(t, nil)
	host := dial(t, base)
	room := createRoom(t, host)
	accepted, id := joinRequest(t, base, room, testPub(14), host)
	acceptClientAndGuest(t, host, accepted, id)

	// A pending guest disconnects; the host's later decision for that vanished
	// slot must not close the host connection or disturb accepted guests.
	pending, pendingID := joinRequest(t, base, room, testPub(15), host)
	if err := pending.Close(websocket.StatusNormalClosure, "leave"); err != nil {
		t.Fatal(err)
	}
	if m := expectType(t, host, "request_closed"); m["client"] != pendingID || m["reason"] != "guest_left" {
		t.Fatalf("unexpected request_closed: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "decision", "client": pendingID, "accept": true})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" || m["client"] != pendingID {
		t.Fatalf("unexpected stale decision error: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "remove", "client": pendingID})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" {
		t.Fatalf("unexpected stale remove error: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "complete", "client": "AAAAAAAAAAAAAAAAAAAAAA"})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" {
		t.Fatalf("unexpected stale complete error: %v", m)
	}
	// The accepted guest and host socket are still usable.
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "alive"})
	if m := expectType(t, accepted, "signal"); m["data"] != "alive" {
		t.Fatalf("accepted guest lost signaling after stale host commands: %v", m)
	}
}

func TestStatsTracksCompletedSessionsOnceAndLiveSessions(t *testing.T) {
	t.Parallel()
	store, err := stats.Open(filepath.Join(t.TempDir(), "stats"))
	if err != nil {
		t.Fatal(err)
	}
	hub, _, base := newTestServerWithStats(t, nil, store)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(41), host)

	// Pending slots are not live sessions.
	if completed, active := hub.Stats(); completed != 0 || active != 0 {
		t.Fatalf("pending stats = (%d, %d), want (0, 0)", completed, active)
	}
	acceptClientAndGuest(t, host, guest, id)
	if completed, active := hub.Stats(); completed != 0 || active != 1 {
		t.Fatalf("accepted stats = (%d, %d), want (0, 1)", completed, active)
	}
	writeJSON(t, host, map[string]any{"type": "complete", "client": id})
	writeJSON(t, host, map[string]any{"type": "complete", "client": id})
	// A signal round trip proves both duplicate reports were processed.
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "after-complete"})
	if got := expectType(t, guest, "signal"); got["data"] != "after-complete" {
		t.Fatalf("unexpected signal: %v", got)
	}
	if completed, active := hub.Stats(); completed != 1 || active != 1 {
		t.Fatalf("after duplicate complete stats = (%d, %d), want (1, 1)", completed, active)
	}
	if store.Value() != 1 {
		t.Fatalf("persisted value = %d, want 1", store.Value())
	}

	// Offline accepted slots keep their session for resume but are not live.
	if err := guest.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
		t.Fatal(err)
	}
	expectType(t, host, "peer_offline")
	if completed, active := hub.Stats(); completed != 1 || active != 0 {
		t.Fatalf("offline stats = (%d, %d), want (1, 0)", completed, active)
	}
}

func TestStatsResumeDoesNotRecountAndRemovalFreesActivity(t *testing.T) {
	t.Parallel()
	store, err := stats.Open(filepath.Join(t.TempDir(), "stats"))
	if err != nil {
		t.Fatal(err)
	}
	hub, _, base := newTestServerWithStats(t, nil, store)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(42), host)
	ticket := acceptClientAndGuest(t, host, guest, id)
	writeJSON(t, host, map[string]any{"type": "complete", "client": id})
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "synced"})
	expectType(t, guest, "signal")
	if completed, active := hub.Stats(); completed != 1 || active != 1 {
		t.Fatalf("after complete stats = (%d, %d), want (1, 1)", completed, active)
	}
	if err := guest.Close(websocket.StatusNormalClosure, "reconnect"); err != nil {
		t.Fatal(err)
	}
	expectType(t, host, "peer_offline")
	guest2 := dial(t, base)
	writeJSON(t, guest2, map[string]any{"type": "resume", "ticket": ticket})
	expectType(t, guest2, "resumed")
	expectType(t, host, "peer_online")
	if completed, active := hub.Stats(); completed != 1 || active != 1 {
		t.Fatalf("after resume stats = (%d, %d), want (1, 1)", completed, active)
	}
	writeJSON(t, host, map[string]any{"type": "complete", "client": id})
	writeJSON(t, host, map[string]any{"type": "signal", "client": id, "data": "after-resume"})
	expectType(t, guest2, "signal")
	if completed, active := hub.Stats(); completed != 1 || active != 1 {
		t.Fatalf("duplicate after resume stats = (%d, %d), want (1, 1)", completed, active)
	}
	writeJSON(t, host, map[string]any{"type": "remove", "client": id})
	expectClosed(t, guest2, "removed")
	if completed, active := hub.Stats(); completed != 1 || active != 0 {
		t.Fatalf("after removal stats = (%d, %d), want (1, 0)", completed, active)
	}
}

func TestStatsRejectsPendingUnknownAndGuestReports(t *testing.T) {
	t.Parallel()
	store, err := stats.Open(filepath.Join(t.TempDir(), "stats"))
	if err != nil {
		t.Fatal(err)
	}
	hub, _, base := newTestServerWithStats(t, nil, store)
	host := dial(t, base)
	room := createRoom(t, host)
	guest, id := joinRequest(t, base, room, testPub(43), host)

	// Pending slots are not completed transfers; stale reports are non-fatal
	// per-command errors and never count.
	writeJSON(t, host, map[string]any{"type": "complete", "client": id})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" || m["client"] != id {
		t.Fatalf("unexpected pending complete error: %v", m)
	}
	writeJSON(t, host, map[string]any{"type": "complete", "client": "AAAAAAAAAAAAAAAAAAAAAA"})
	if m := expectType(t, host, "error"); m["code"] != "stale_client" {
		t.Fatalf("unexpected unknown complete error: %v", m)
	}
	acceptClientAndGuest(t, host, guest, id)

	host2 := dial(t, base)
	room2 := createRoom(t, host2)
	guest2, id2 := joinRequest(t, base, room2, testPub(44), host2)
	acceptClientAndGuest(t, host2, guest2, id2)

	// Only the host may report completion.
	writeJSON(t, guest2, map[string]any{"type": "complete", "client": id2})
	expectClosed(t, guest2, "bad_message")
	expectType(t, host2, "peer_offline")
	if completed, active := hub.Stats(); completed != 0 || active != 1 {
		t.Fatalf("after guest report stats = (%d, %d), want (0, 1)", completed, active)
	}

	// Extra fields remain malformed and close the offending host.
	for _, extra := range []map[string]any{
		{"data": "extra"},
		{"v": 3},
	} {
		host3 := dial(t, base)
		room3 := createRoom(t, host3)
		guest3, id3 := joinRequest(t, base, room3, testPub(45), host3)
		acceptClientAndGuest(t, host3, guest3, id3)
		msg := map[string]any{"type": "complete", "client": id3}
		for k, v := range extra {
			msg[k] = v
		}
		writeJSON(t, host3, msg)
		expectClosed(t, host3, "bad_message")
		expectClosed(t, guest3, "host_left")
	}
	if completed, _ := hub.Stats(); completed != 0 {
		t.Fatalf("invalid reports incremented count to %d", completed)
	}
}

func TestTicketIssueVerifyAndTamper(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{9}, 32)
	now := time.Unix(1_700_000_000, 0)
	exp := now.Add(time.Minute)
	ticket, err := issueTicket(secret, "AAAAAAAAAAAAAAAAAAAAAA", "g", exp)
	if err != nil {
		t.Fatal(err)
	}
	p, err := verifyTicket(secret, ticket, now)
	if err != nil || p.Role != "g" || p.SID != "AAAAAAAAAAAAAAAAAAAAAA" || p.Exp != exp.Unix() {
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

func TestRateLimiter(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
	cfg := testConfig()
	cfg.PublicOrigins = []string{"https://send.example"}
	hub := NewHub(cfg, nil)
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
	t.Parallel()
	h := NewHub(testConfig(), nil)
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

func TestParseInboundRejectsAmbiguousJSON(t *testing.T) {
	cases := [][]byte{
		[]byte(`{"type":"create","v":2,"type":"create"}`),
		[]byte(`{"Type":"create","v":2}`),
		[]byte("{\"type\":\"join\",\"v\":2,\"room\":\"AAAAAAAAAAAAAAAAAAAAAA\",\"pub\":\"x\",\"ticket\":\"y\"}"),
		[]byte(`{"type":"decision","client":"AAAAAAAAAAAAAAAAAAAAAA","accept":true,"v":2}`),
		[]byte("{\"type\":\"create\",\"v\":2,\"x\":\"\xff\"}"),
		[]byte(`{"type":"create","v":2.0}`),
		[]byte(`{"type":"create","v":2} {}`),
	}
	for _, raw := range cases {
		if _, err := parseInbound(raw); err == nil {
			t.Fatalf("accepted ambiguous message %q", raw)
		}
	}
	m, err := parseInbound([]byte(`{"type":"join","v":2,"room":"AAAAAAAAAAAAAAAAAAAAAA","pub":"abc"}`))
	if err != nil || m.Type != "join" || m.V != 2 || m.Room != "AAAAAAAAAAAAAAAAAAAAAA" || m.Pub != "abc" {
		t.Fatalf("valid join rejected: %+v %v", m, err)
	}
}

func TestTrySendDropsPeerMessageWithoutClosingRecipient(t *testing.T) {
	c := &client{out: make(chan outbound), done: make(chan struct{})}
	tooLarge, sent := c.trySend(serverMsg{Type: "signal", Data: "x"})
	if tooLarge || sent {
		t.Fatalf("trySend on full queue = (tooLarge=%v, sent=%v), want (false, false)", tooLarge, sent)
	}
	select {
	case <-c.done:
		t.Fatal("trySend closed the recipient")
	default:
	}
}

func TestClientSignalByteRateLimit(t *testing.T) {
	c := &client{}
	now := time.Unix(1000, 0)
	if !c.allowSignalBytes(int(signalByteBurst), now) {
		t.Fatal("signal byte burst rejected")
	}
	if c.allowSignalBytes(1, now) {
		t.Fatal("signal byte burst was not limited")
	}
	if !c.allowSignalBytes(int(signalByteRate), now.Add(time.Second)) {
		t.Fatal("refilled signal byte budget rejected")
	}
}

func TestClientMessageRateLimit(t *testing.T) {
	c := &client{}
	now := time.Unix(1000, 0)
	for i := 0; i < int(messageBurst); i++ {
		if !c.allowMessage(now) {
			t.Fatalf("burst message %d rejected", i)
		}
	}
	if c.allowMessage(now) {
		t.Fatal("message over burst accepted")
	}
	if !c.allowMessage(now.Add(time.Second)) {
		t.Fatal("refilled token rejected")
	}
}
