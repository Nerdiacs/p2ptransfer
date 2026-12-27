// Package signaling implements the blind rendezvous relay. It routes small
// signaling messages between one host and up to 20 guests and never sees file data.
package signaling

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"p2ptransfer/internal/config"
	"p2ptransfer/internal/stats"
)

const (
	maxConnectionsPerIP = 64
	maxRoomsPerIP       = 32
	maxInboundBytes     = 70 * 1024
	maxSignalBytes      = 64 * 1024
	unboundLifetime     = 20 * time.Second
	cleanupInterval     = 200 * time.Millisecond
	protocolVersion     = 3
)

type room struct {
	id      string
	host    *client
	clients map[string]*roomClient
}

// roomClient is one pending or accepted guest slot in a host room. Accepted
// slots survive guest signaling disconnects so the guest can resume and the
// host can keep showing it as disconnected.
type roomClient struct {
	id           string
	room         *room
	guest        *client
	accepted     bool
	pendingSince time.Time
	sess         *session
}

type session struct {
	id      string
	room    *room
	rc      *roomClient
	counted bool
}

// Hub owns all in-memory rooms, sessions, and connections. Optional aggregate
// completed-transfer counts are persisted by the injected stats store.
type Hub struct {
	cfg    config.Config
	secret []byte
	stats  *stats.Store

	mu          sync.Mutex
	rooms       map[string]*room
	sessions    map[string]*session
	clients     map[*client]struct{}
	clientsByIP map[string]int
	roomsByIP   map[string]int
	activeSess  int

	createLimiter *rateLimiter
	joinLimiter   *rateLimiter

	now       func() time.Time
	stop      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

// NewHub creates a hub and starts its expiry/rate-limit cleanup loop.
func NewHub(cfg config.Config, store *stats.Store) *Hub {
	h := &Hub{
		cfg:           cfg,
		secret:        cfg.SessionSecret,
		stats:         store,
		rooms:         make(map[string]*room),
		sessions:      make(map[string]*session),
		clients:       make(map[*client]struct{}),
		clientsByIP:   make(map[string]int),
		roomsByIP:     make(map[string]int),
		createLimiter: newRateLimiter(0.5, 10), // 30 rooms/min, burst 10
		joinLimiter:   newRateLimiter(1, 30),
		now:           time.Now,
		stop:          make(chan struct{}),
	}
	h.wg.Add(1)
	go h.cleanupLoop()
	return h
}

// Close stops background work and closes every connected client.
func (h *Hub) Close() {
	h.closeOnce.Do(func() {
		close(h.stop)
		h.wg.Wait()
		h.mu.Lock()
		clients := make([]*client, 0, len(h.clients))
		for c := range h.clients {
			clients = append(clients, c)
		}
		h.mu.Unlock()
		for _, c := range clients {
			c.closeImmediate(websocket.StatusGoingAway, "shutdown")
		}
	})
}

func (h *Hub) cleanupLoop() {
	defer h.wg.Done()
	t := time.NewTicker(cleanupInterval)
	defer t.Stop()
	for {
		select {
		case <-h.stop:
			return
		case <-t.C:
			h.cleanup(h.now())
		}
	}
}

func (h *Hub) cleanup(now time.Time) {
	h.mu.Lock()
	for c := range h.clients {
		if c.role == "" && c.room == nil && now.Sub(c.createdAt) > unboundLifetime {
			c.closeImmediate(websocket.StatusPolicyViolation, "unbound")
		}
	}
	for _, r := range h.rooms {
		for _, rc := range r.clients {
			if rc.accepted || now.Before(rc.pendingSince.Add(h.cfg.PendingTTL)) {
				continue
			}
			id := rc.id
			h.removeClientLocked(rc, "pending_timeout")
			if r.host != nil {
				r.host.send(serverMsg{Type: "request_closed", Client: id, Reason: "pending_timeout"})
			}
		}
	}
	h.mu.Unlock()
	// Limiter sweeps can touch up to maxRateLimiterEntries entries; keep them
	// outside the hub mutex and throttled so they cannot stall signaling.
	h.createLimiter.maybeCleanup(now, rateLimiterSweepInterval)
	h.joinLimiter.maybeCleanup(now, rateLimiterSweepInterval)
}

// originAllowed enforces an exact configured origin allowlist or, by default,
// same-host origins. Cross-site WebSocket hijacking is therefore rejected.
func (h *Hub) originAllowed(r *http.Request) bool {
	raw := r.Header.Get("Origin")
	if raw == "" || raw == "null" {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return false
	}
	if len(h.cfg.PublicOrigins) > 0 {
		norm := strings.ToLower(u.Scheme + "://" + u.Host)
		for _, allowed := range h.cfg.PublicOrigins {
			if norm == allowed {
				return true
			}
		}
		return false
	}
	return strings.EqualFold(u.Host, r.Host)
}

func (h *Hub) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if h.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first, _, _ := strings.Cut(xff, ",")
			first = strings.TrimSpace(first)
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return host
}

func (h *Hub) clientsForIPLocked(ip string) int {
	return h.clientsByIP[ip]
}

func (h *Hub) addClientLocked(c *client) {
	h.clients[c] = struct{}{}
	h.clientsByIP[c.ip]++
}

func (h *Hub) removeClientConnLocked(c *client) {
	if _, ok := h.clients[c]; !ok {
		return
	}
	delete(h.clients, c)
	if n := h.clientsByIP[c.ip]; n <= 1 {
		delete(h.clientsByIP, c.ip)
	} else {
		h.clientsByIP[c.ip] = n - 1
	}
}

func (h *Hub) sessionActiveLocked(r *room, rc *roomClient) bool {
	return r != nil && r.host != nil && rc != nil && rc.accepted && rc.sess != nil && rc.guest != nil
}

func (h *Hub) adjustActiveLocked(delta int) {
	h.activeSess += delta
	if h.activeSess < 0 {
		h.activeSess = 0
	}
}

// hostError reports a non-fatal per-command error to the host. A stale or
// invalid slot reference must never tear down the host room and every guest.
func (h *Hub) hostError(c *client, code, clientID string) bool {
	c.send(serverMsg{Type: "error", Code: code, Client: clientID})
	return true
}

// HandleWS upgrades and serves one WebSocket signaling connection.
func (h *Hub) HandleWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !h.originAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	ip := h.clientIP(r)
	h.mu.Lock()
	busy := len(h.clients) >= h.cfg.MaxConnections || h.clientsForIPLocked(ip) >= maxConnectionsPerIP
	h.mu.Unlock()
	if busy {
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // checked by originAllowed above
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(maxInboundBytes)

	now := h.now()
	c := newClient(h, ws, ip, now)
	h.mu.Lock()
	if len(h.clients) >= h.cfg.MaxConnections || h.clientsForIPLocked(ip) >= maxConnectionsPerIP {
		h.mu.Unlock()
		_ = ws.Close(websocket.StatusTryAgainLater, "busy")
		return
	}
	h.addClientLocked(c)
	h.mu.Unlock()

	go c.writeLoop()
	c.readLoop()
}

func (h *Hub) disconnect(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeClientConnLocked(c)

	if c.role == "h" && c.room != nil {
		r := c.room
		c.room = nil
		h.closeRoomLocked(r, "host_left")
	} else if c.rc != nil {
		rc := c.rc
		r := rc.room
		c.rc = nil
		c.room = nil
		if rc.guest == c {
			if h.sessionActiveLocked(r, rc) {
				h.adjustActiveLocked(-1)
			}
			rc.guest = nil
		}
		if !rc.accepted {
			if r != nil && r.clients[rc.id] == rc {
				delete(r.clients, rc.id)
				if r.host != nil {
					r.host.send(serverMsg{Type: "request_closed", Client: rc.id, Reason: "guest_left"})
				}
			}
		} else if r != nil && r.host != nil {
			r.host.send(serverMsg{Type: "peer_offline", Client: rc.id})
		}
	}
	c.room = nil
	c.rc = nil
}

type inboundMsg struct {
	Type   string `json:"type"`
	V      int    `json:"v,omitempty"`
	Room   string `json:"room,omitempty"`
	Client string `json:"client,omitempty"`
	Pub    string `json:"pub,omitempty"`
	Data   string `json:"data,omitempty"`
	Ticket string `json:"ticket,omitempty"`
	Accept *bool  `json:"accept,omitempty"`
}

type serverMsg struct {
	Type       string `json:"type"`
	Room       string `json:"room,omitempty"`
	Client     string `json:"client,omitempty"`
	Pub        string `json:"pub,omitempty"`
	Session    string `json:"session,omitempty"`
	Ticket     string `json:"ticket,omitempty"`
	Data       string `json:"data,omitempty"`
	Reason     string `json:"reason,omitempty"`
	Code       string `json:"code,omitempty"`
	ExpiresIn  int64  `json:"expiresIn,omitempty"`
	PeerOnline bool   `json:"peerOnline,omitempty"`
}

var inboundFields = map[string]bool{
	"type": true, "v": true, "room": true, "client": true, "pub": true,
	"data": true, "ticket": true, "accept": true,
}

var typeFields = map[string]map[string]bool{
	"create":   {"type": true, "v": true},
	"join":     {"type": true, "v": true, "room": true, "pub": true},
	"resume":   {"type": true, "ticket": true},
	"decision": {"type": true, "client": true, "accept": true},
	"remove":   {"type": true, "client": true},
	"expire":   {"type": true, "client": true},
	"close":    {"type": true},
	"complete": {"type": true, "client": true},
	"signal":   {"type": true, "client": true, "data": true},
}

// parseInbound accepts exactly one JSON object with lowercase, unique, known
// fields and valid UTF-8. encoding/json alone accepts duplicate keys,
// case-variant names and invalid UTF-8 replacement, all of which create
// ambiguity between validation and use.
func parseInbound(data []byte) (inboundMsg, error) {
	var m inboundMsg
	if len(data) == 0 || !utf8.Valid(data) {
		return m, errors.New("invalid utf8")
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return m, err
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return m, errors.New("not an object")
	}
	raw := make(map[string]json.RawMessage)
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return m, err
		}
		key, ok := keyTok.(string)
		if !ok || !inboundFields[key] {
			return m, errors.New("unknown field")
		}
		if _, exists := raw[key]; exists {
			return m, errors.New("duplicate field")
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return m, err
		}
		raw[key] = value
	}
	tok, err = dec.Token()
	if err != nil {
		return m, err
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '}' {
		return m, errors.New("malformed object")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return m, errors.New("trailing data")
	}
	decodeString := func(key string) (string, error) {
		var v string
		if err := json.Unmarshal(raw[key], &v); err != nil || v == "" {
			return "", errors.New("invalid string field")
		}
		return v, nil
	}
	typeVal, ok := raw["type"]
	if !ok {
		return m, errors.New("missing type")
	}
	if err := json.Unmarshal(typeVal, &m.Type); err != nil {
		return m, err
	}
	allowed, ok := typeFields[m.Type]
	if !ok {
		return m, errors.New("unknown type")
	}
	for key := range raw {
		if !allowed[key] {
			return m, errors.New("field not allowed for type")
		}
	}
	for key := range raw {
		switch key {
		case "type":
		case "v":
			var n json.Number
			if err := json.Unmarshal(raw[key], &n); err != nil {
				return m, err
			}
			v, err := n.Int64()
			if err != nil || v < 0 || v > 1<<30 {
				return m, errors.New("invalid version")
			}
			m.V = int(v)
		case "room":
			v, err := decodeString(key)
			if err != nil {
				return m, err
			}
			m.Room = v
		case "client":
			v, err := decodeString(key)
			if err != nil {
				return m, err
			}
			m.Client = v
		case "pub":
			v, err := decodeString(key)
			if err != nil {
				return m, err
			}
			m.Pub = v
		case "data":
			v, err := decodeString(key)
			if err != nil {
				return m, err
			}
			m.Data = v
		case "ticket":
			v, err := decodeString(key)
			if err != nil {
				return m, err
			}
			m.Ticket = v
		case "accept":
			var b bool
			if err := json.Unmarshal(raw[key], &b); err != nil {
				return m, err
			}
			m.Accept = &b
		}
	}
	return m, nil
}

func (h *Hub) reject(c *client, reason string, code websocket.StatusCode) bool {
	c.sendAndClose(serverMsg{Type: "closed", Reason: reason}, code, reason)
	return false
}

// handleInbound processes one message and reports whether reading should continue.
func (h *Hub) handleInbound(c *client, data []byte) bool {
	m, err := parseInbound(data)
	if err != nil {
		return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
	}

	h.mu.Lock()
	countCompletion := false
	defer func() {
		h.mu.Unlock()
		// Persistence must not hold the hub mutex. Duplicate reports are filtered
		// by the per-session counted flag while the lock is held.
		if countCompletion && h.stats != nil {
			_ = h.stats.Increment()
		}
	}()
	now := h.now()

	if c.role == "" {
		switch m.Type {
		case "create":
			if m.V != protocolVersion {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !h.createLimiter.allow(c.ip, now) {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			if len(h.rooms) >= h.cfg.MaxRooms {
				return h.reject(c, "busy", websocket.StatusTryAgainLater)
			}
			if h.roomsByIP[c.ip] >= maxRoomsPerIP {
				return h.reject(c, "busy", websocket.StatusTryAgainLater)
			}
			id, err := randomID()
			if err != nil {
				return h.reject(c, "internal", websocket.StatusInternalError)
			}
			for h.rooms[id] != nil {
				if id, err = randomID(); err != nil {
					return h.reject(c, "internal", websocket.StatusInternalError)
				}
			}
			r := &room{id: id, host: c, clients: make(map[string]*roomClient)}
			h.rooms[id] = r
			h.roomsByIP[c.ip]++
			c.role = "h"
			c.room = r
			c.send(serverMsg{Type: "created", Room: id})
			return true

		case "join":
			if m.V != protocolVersion {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !h.joinLimiter.allow(c.ip, now) {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			if !validID(m.Room) || !validPub(m.Pub) {
				return h.reject(c, "unavailable", websocket.StatusNormalClosure)
			}
			r := h.rooms[m.Room]
			if r == nil || r.host == nil {
				// Uniform response avoids room-state enumeration.
				return h.reject(c, "unavailable", websocket.StatusNormalClosure)
			}
			if len(r.clients) >= config.MaxClientsPerRoom {
				return h.reject(c, "room_full", websocket.StatusTryAgainLater)
			}
			id, err := randomID()
			if err != nil {
				return h.reject(c, "internal", websocket.StatusInternalError)
			}
			for r.clients[id] != nil {
				if id, err = randomID(); err != nil {
					return h.reject(c, "internal", websocket.StatusInternalError)
				}
			}
			rc := &roomClient{id: id, room: r, guest: c, pendingSince: now}
			r.clients[id] = rc
			c.role = "g"
			c.room = r
			c.rc = rc
			c.send(serverMsg{Type: "waiting"})
			r.host.send(serverMsg{Type: "request", Client: id, Pub: m.Pub})
			return true

		case "resume":
			return h.handleResumeLocked(c, m.Ticket, now)
		default:
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
	}

	if c.role == "h" {
		r := c.room
		if r == nil || r.host != c {
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
		switch m.Type {
		case "decision":
			if !validID(m.Client) || m.Accept == nil {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			rc := r.clients[m.Client]
			if rc == nil || rc.accepted || rc.guest == nil {
				return h.hostError(c, "stale_client", m.Client)
			}
			if *m.Accept {
				return h.acceptClientLocked(r, rc, now)
			}
			id := rc.id
			h.removeClientLocked(rc, "rejected")
			c.send(serverMsg{Type: "request_closed", Client: id, Reason: "rejected"})
			return true

		case "remove":
			if !validID(m.Client) {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			rc := r.clients[m.Client]
			if rc == nil {
				return h.hostError(c, "stale_client", m.Client)
			}
			h.removeClientLocked(rc, "removed")
			return true

		case "expire":
			if !validID(m.Client) {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			rc := r.clients[m.Client]
			if rc == nil || !rc.accepted || rc.sess == nil {
				return h.hostError(c, "stale_client", m.Client)
			}
			h.removeClientLocked(rc, "connection_lost")
			return true

		case "close":
			h.closeRoomLocked(r, "host_left")
			h.finishLocked(c, "closed", "closed")
			return false

		case "complete":
			if !validID(m.Client) {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			rc := r.clients[m.Client]
			if rc == nil || !rc.accepted || rc.sess == nil {
				return h.hostError(c, "stale_client", m.Client)
			}
			if !rc.sess.counted {
				rc.sess.counted = true
				countCompletion = true
			}
			return true

		case "signal":
			if !validID(m.Client) {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if m.Data == "" {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if len(m.Data) > maxSignalBytes {
				return h.hostError(c, "signal_too_large", m.Client)
			}
			if !c.allowSignalBytes(len(m.Data), now) {
				return h.hostError(c, "rate_limited", m.Client)
			}
			rc := r.clients[m.Client]
			if rc == nil || !rc.accepted || rc.sess == nil {
				return h.hostError(c, "stale_client", m.Client)
			}
			if rc.guest == nil {
				c.send(serverMsg{Type: "error", Code: "peer_offline", Client: rc.id})
				return true
			}
			tooLarge, sent := rc.guest.trySend(serverMsg{Type: "signal", Data: m.Data})
			if tooLarge {
				return h.hostError(c, "signal_too_large", m.Client)
			}
			if !sent {
				return h.hostError(c, "peer_busy", m.Client)
			}
			return true
		default:
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
	}

	if c.role == "g" {
		rc := c.rc
		if rc == nil || rc.room == nil || rc.guest != c {
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
		switch m.Type {
		case "signal":
			if m.Client != "" || m.Data == "" || len(m.Data) > maxSignalBytes {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !c.allowSignalBytes(len(m.Data), now) {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			host := rc.room.host
			if host == nil || !rc.accepted || rc.sess == nil {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			tooLarge, sent := host.trySend(serverMsg{Type: "signal", Client: rc.id, Data: m.Data})
			if tooLarge {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !sent {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			return true
		default:
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
	}

	return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
}

func (h *Hub) handleResumeLocked(c *client, raw string, now time.Time) bool {
	p, err := verifyTicket(h.secret, raw, now)
	if err != nil || p.Role != "g" {
		return h.reject(c, "invalid_ticket", websocket.StatusPolicyViolation)
	}
	s := h.sessions[p.SID]
	if s == nil || s.rc == nil || s.room == nil || !s.rc.accepted || h.rooms[s.room.id] != s.room || s.room.host == nil {
		// Tickets never recreate state. The host's live room is authoritative.
		return h.reject(c, "invalid_ticket", websocket.StatusPolicyViolation)
	}
	rc := s.rc
	old := rc.guest
	if old != nil && old != c {
		old.rc = nil
		old.room = nil
		old.role = "closed"
		old.closeImmediate(websocket.StatusPolicyViolation, "replaced")
	}
	c.role = "g"
	c.room = s.room
	c.rc = rc
	rc.guest = c
	if old == nil {
		h.adjustActiveLocked(1)
	}
	c.send(serverMsg{Type: "resumed", Session: s.id, PeerOnline: true, ExpiresIn: secondsUntil(time.Unix(p.Exp, 0), now)})
	s.room.host.send(serverMsg{Type: "peer_online", Client: rc.id})
	return true
}

func (h *Hub) acceptClientLocked(r *room, rc *roomClient, now time.Time) bool {
	host, guest := r.host, rc.guest
	if host == nil {
		return false
	}
	if guest == nil {
		return h.hostError(host, "stale_client", rc.id)
	}
	sid, err := randomID()
	if err != nil {
		return h.reject(host, "internal", websocket.StatusInternalError)
	}
	for h.sessions[sid] != nil {
		if sid, err = randomID(); err != nil {
			return h.reject(host, "internal", websocket.StatusInternalError)
		}
	}
	// Ticket expiries use whole Unix seconds. Round up so a short TTL never
	// creates an already-expired ticket at issuance.
	expUnix := now.Add(h.cfg.SessionTTL).Unix()
	if now.Add(h.cfg.SessionTTL).UnixNano()%int64(time.Second) != 0 {
		expUnix++
	}
	exp := time.Unix(expUnix, 0)
	guestTicket, err := issueTicket(h.secret, sid, "g", exp)
	if err != nil {
		return h.reject(host, "internal", websocket.StatusInternalError)
	}
	s := &session{id: sid, room: r, rc: rc}
	h.sessions[sid] = s
	rc.sess = s
	rc.accepted = true
	rc.pendingSince = time.Time{}
	h.adjustActiveLocked(1)
	host.send(serverMsg{Type: "accepted", Client: rc.id})
	guest.send(serverMsg{Type: "accepted", Session: sid, Ticket: guestTicket, ExpiresIn: secondsUntil(exp, now)})
	return true
}

// removeClientLocked deletes one pending or accepted slot and closes its guest socket.
func (h *Hub) removeClientLocked(rc *roomClient, reason string) {
	if rc == nil {
		return
	}
	r := rc.room
	if h.sessionActiveLocked(r, rc) {
		h.adjustActiveLocked(-1)
	}
	if r != nil && r.clients[rc.id] == rc {
		delete(r.clients, rc.id)
	}
	if rc.sess != nil {
		if h.sessions[rc.sess.id] == rc.sess {
			delete(h.sessions, rc.sess.id)
		}
		rc.sess = nil
	}
	if guest := rc.guest; guest != nil {
		rc.guest = nil
		guest.rc = nil
		guest.room = nil
		h.finishLocked(guest, "closed", reason)
	}
	rc.room = nil
}

// closeRoomLocked deletes all room/session state and disconnects every guest.
// It is called on host disconnect, explicit close, and shutdown cleanup.
func (h *Hub) closeRoomLocked(r *room, reason string) {
	if r == nil {
		return
	}
	if h.rooms[r.id] == r {
		delete(h.rooms, r.id)
	}
	if host := r.host; host != nil {
		r.host = nil
		host.room = nil
		host.role = ""
		if n := h.roomsByIP[host.ip]; n <= 1 {
			delete(h.roomsByIP, host.ip)
		} else {
			h.roomsByIP[host.ip] = n - 1
		}
	}
	for _, rc := range r.clients {
		if rc.accepted && rc.sess != nil && rc.guest != nil {
			h.adjustActiveLocked(-1)
		}
		if rc.sess != nil {
			if h.sessions[rc.sess.id] == rc.sess {
				delete(h.sessions, rc.sess.id)
			}
			rc.sess = nil
		}
		if guest := rc.guest; guest != nil {
			rc.guest = nil
			guest.rc = nil
			guest.room = nil
			h.finishLocked(guest, "closed", reason)
		}
		rc.room = nil
	}
	r.clients = make(map[string]*roomClient)
}

func (h *Hub) finishLocked(c *client, typ, reason string) {
	// Drop the connection from the hub's active set immediately; the writer
	// still flushes the final JSON frame and completes the close handshake.
	h.removeClientConnLocked(c)
	c.sendAndClose(serverMsg{Type: typ, Reason: reason}, websocket.StatusNormalClosure, reason)
}

// StatsEnabled reports whether an aggregate stats store is configured.
func (h *Hub) StatsEnabled() bool {
	return h != nil && h.stats != nil
}

// Stats returns the persisted aggregate completed-transfer count and the
// current number of live accepted sessions (host attached, accepted slot,
// guest socket attached). Pending and offline slots are excluded.
func (h *Hub) Stats() (completed uint64, active int) {
	h.mu.Lock()
	active = h.activeSess
	h.mu.Unlock()
	if h.stats != nil {
		completed = h.stats.Value()
	}
	return completed, active
}

func secondsUntil(t, now time.Time) int64 {
	secs := int64(math.Ceil(t.Sub(now).Seconds()))
	if secs < 1 {
		secs = 1
	}
	return secs
}

func randomID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func validID(s string) bool {
	if len(s) != 22 {
		return false
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	return err == nil && len(b) == 16 && base64.RawURLEncoding.EncodeToString(b) == s
}

// validPub performs only structural validation. The host browser is responsible
// for full elliptic-curve point validation before using the key.
func validPub(s string) bool {
	if len(s) < 80 || len(s) > 100 {
		return false
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	return err == nil && len(b) == 65 && b[0] == 0x04 && base64.RawURLEncoding.EncodeToString(b) == s
}

type bucket struct {
	tokens float64
	last   time.Time
}

type rateLimiter struct {
	mu          sync.Mutex
	entries     map[string]*bucket
	rate        float64
	burst       float64
	lastCleanup time.Time
}

func newRateLimiter(perSecond, burst float64) *rateLimiter {
	return &rateLimiter{entries: make(map[string]*bucket), rate: perSecond, burst: burst}
}

const (
	maxRateLimiterEntries    = 100000
	rateLimiterSweepInterval = time.Second
)

func (l *rateLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, exists := l.entries[key]; !exists && len(l.entries) >= maxRateLimiterEntries {
		// Bound memory under a large source-IP set; reclaim stale entries, but
		// throttle the sweep so a full map does not scan on every request.
		if l.lastCleanup.IsZero() || now.Sub(l.lastCleanup) >= rateLimiterSweepInterval {
			l.cleanupLocked(now)
			l.lastCleanup = now
		}
		if len(l.entries) >= maxRateLimiterEntries {
			return false
		}
	}
	b := l.entries[key]
	if b == nil {
		b = &bucket{tokens: l.burst, last: now}
		l.entries[key] = b
	} else if now.After(b.last) {
		b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (l *rateLimiter) cleanupLocked(now time.Time) {
	for key, b := range l.entries {
		if now.Sub(b.last) > 10*time.Minute {
			delete(l.entries, key)
		}
	}
}

func (l *rateLimiter) cleanup(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cleanupLocked(now)
	l.lastCleanup = now
}

func (l *rateLimiter) maybeCleanup(now time.Time, minInterval time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.lastCleanup.IsZero() && now.Sub(l.lastCleanup) < minInterval {
		return
	}
	l.cleanupLocked(now)
	l.lastCleanup = now
}
