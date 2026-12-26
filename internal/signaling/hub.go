// Package signaling implements the blind rendezvous relay. It routes small
// signaling messages between two browsers and never sees file data.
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

	"github.com/coder/websocket"

	"p2pft/internal/config"
)

const (
	maxInboundBytes = 70 * 1024
	maxSignalBytes  = 64 * 1024
	unboundLifetime = 20 * time.Second
	cleanupInterval = 200 * time.Millisecond
)

type roomState uint8

const (
	roomWaiting roomState = iota
	roomPending
)

type room struct {
	id           string
	host         *client
	guest        *client
	state        roomState
	expiresAt    time.Time
	pendingSince time.Time
}

type session struct {
	id        string
	host      *client
	guest     *client
	expiresAt time.Time
}

// Hub owns all in-memory rooms, sessions, and connections. No data is persisted.
type Hub struct {
	cfg    config.Config
	secret []byte

	mu       sync.Mutex
	rooms    map[string]*room
	sessions map[string]*session
	clients  map[*client]struct{}

	createLimiter *rateLimiter
	joinLimiter   *rateLimiter

	now       func() time.Time
	stop      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

// NewHub creates a hub and starts its expiry/rate-limit cleanup loop.
func NewHub(cfg config.Config) *Hub {
	h := &Hub{
		cfg:           cfg,
		secret:        cfg.SessionSecret,
		rooms:         make(map[string]*room),
		sessions:      make(map[string]*session),
		clients:       make(map[*client]struct{}),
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
	defer h.mu.Unlock()

	for c := range h.clients {
		if c.role == "" && c.room == nil && c.sess == nil && now.Sub(c.createdAt) > unboundLifetime {
			c.closeImmediate(websocket.StatusPolicyViolation, "unbound")
		}
	}
	for _, r := range h.rooms {
		if r.state == roomWaiting {
			if !now.Before(r.expiresAt) {
				h.closeWaitingRoomLocked(r, "expired")
			}
			continue
		}
		pendingDeadline := r.pendingSince.Add(h.cfg.PendingTTL)
		if r.expiresAt.Before(pendingDeadline) {
			pendingDeadline = r.expiresAt
		}
		if !now.Before(pendingDeadline) {
			reason := "pending_timeout"
			if !now.Before(r.expiresAt) {
				reason = "expired"
			}
			h.endRoomLocked(r, reason, reason, true, true)
		}
	}
	for _, s := range h.sessions {
		if !now.Before(s.expiresAt) {
			host, guest := s.host, s.guest
			delete(h.sessions, s.id)
			h.closeSessionClientsLocked(s, host, guest, "expired")
		}
	}
	h.createLimiter.cleanup(now)
	h.joinLimiter.cleanup(now)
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

// HandleWS upgrades and serves one WebSocket signaling connection.
func (h *Hub) HandleWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !h.originAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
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
	c := newClient(h, ws, h.clientIP(r), now)
	h.mu.Lock()
	if len(h.clients) >= h.cfg.MaxConnections {
		h.mu.Unlock()
		_ = ws.Close(websocket.StatusTryAgainLater, "busy")
		return
	}
	h.clients[c] = struct{}{}
	h.mu.Unlock()

	go c.writeLoop()
	c.readLoop()
}

func (h *Hub) disconnect(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.clients, c)

	if r := c.room; r != nil {
		c.room = nil
		if r.host == c {
			if h.rooms[r.id] == r {
				delete(h.rooms, r.id)
			}
			if g := r.guest; g != nil {
				r.guest = nil
				g.room = nil
				h.finishLocked(g, "closed", "host_left")
			}
			r.host = nil
		} else if r.guest == c {
			if h.rooms[r.id] == r {
				delete(h.rooms, r.id)
			}
			if host := r.host; host != nil {
				r.host = nil
				host.room = nil
				h.finishLocked(host, "closed", "guest_left")
			}
			r.guest = nil
		}
	}

	if s := c.sess; s != nil {
		c.sess = nil
		if s.host == c {
			s.host = nil
		} else if s.guest == c {
			s.guest = nil
		}
		peer := s.host
		if peer == nil {
			peer = s.guest
		}
		if peer != nil {
			peer.send(serverMsg{Type: "peer_offline"})
		}
		if s.host == nil && s.guest == nil && h.sessions[s.id] == s {
			delete(h.sessions, s.id)
		}
	}
}

type inboundMsg struct {
	Type   string `json:"type"`
	V      int    `json:"v,omitempty"`
	Room   string `json:"room,omitempty"`
	Pub    string `json:"pub,omitempty"`
	Data   string `json:"data,omitempty"`
	Ticket string `json:"ticket,omitempty"`
	Accept *bool  `json:"accept,omitempty"`
}

type serverMsg struct {
	Type       string `json:"type"`
	Room       string `json:"room,omitempty"`
	Pub        string `json:"pub,omitempty"`
	Session    string `json:"session,omitempty"`
	Ticket     string `json:"ticket,omitempty"`
	Data       string `json:"data,omitempty"`
	Reason     string `json:"reason,omitempty"`
	Code       string `json:"code,omitempty"`
	ExpiresIn  int64  `json:"expiresIn,omitempty"`
	PeerOnline bool   `json:"peerOnline,omitempty"`
}

func parseInbound(data []byte) (inboundMsg, error) {
	var m inboundMsg
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return m, err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return m, errors.New("trailing data")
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
	defer h.mu.Unlock()
	now := h.now()

	if c.role == "" {
		switch m.Type {
		case "create":
			if m.V != 1 {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !h.createLimiter.allow(c.ip, now) {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			if len(h.rooms) >= h.cfg.MaxRooms {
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
			r := &room{id: id, host: c, state: roomWaiting, expiresAt: now.Add(h.cfg.RoomTTL)}
			h.rooms[id] = r
			c.role = "h"
			c.room = r
			c.send(serverMsg{Type: "created", Room: id, ExpiresIn: secondsUntil(r.expiresAt, now)})
			return true

		case "join":
			if m.V != 1 {
				return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
			}
			if !h.joinLimiter.allow(c.ip, now) {
				return h.reject(c, "rate_limited", websocket.StatusPolicyViolation)
			}
			if !validID(m.Room) || !validPub(m.Pub) {
				return h.reject(c, "unavailable", websocket.StatusNormalClosure)
			}
			r := h.rooms[m.Room]
			if r == nil || r.state != roomWaiting || r.host == nil || r.guest != nil || !now.Before(r.expiresAt) {
				// Uniform response avoids room-state enumeration.
				return h.reject(c, "unavailable", websocket.StatusNormalClosure)
			}
			c.role = "g"
			c.room = r
			r.guest = c
			r.state = roomPending
			r.pendingSince = now
			c.send(serverMsg{Type: "waiting"})
			r.host.send(serverMsg{Type: "request", Pub: m.Pub})
			return true

		case "resume":
			return h.handleResumeLocked(c, m.Ticket, now)
		default:
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
	}

	switch m.Type {
	case "decision":
		if c.role != "h" || c.room == nil || c.room.host != c || c.room.state != roomPending || m.Accept == nil {
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
		r := c.room
		if *m.Accept {
			return h.acceptRoomLocked(r, now)
		}
		h.endRoomLocked(r, "rejected", "rejected", true, true)
		return true

	case "signal":
		if c.sess == nil || m.Data == "" || len(m.Data) > maxSignalBytes {
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
		s := c.sess
		var peer *client
		if s.host == c {
			peer = s.guest
		} else if s.guest == c {
			peer = s.host
		} else {
			return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
		}
		if peer == nil {
			c.send(serverMsg{Type: "error", Code: "peer_offline"})
			return true
		}
		peer.send(serverMsg{Type: "signal", Data: m.Data})
		return true

	default:
		return h.reject(c, "bad_message", websocket.StatusPolicyViolation)
	}
}

func (h *Hub) handleResumeLocked(c *client, raw string, now time.Time) bool {
	p, err := verifyTicket(h.secret, raw, now)
	if err != nil {
		return h.reject(c, "invalid_ticket", websocket.StatusPolicyViolation)
	}
	s := h.sessions[p.SID]
	if s == nil {
		// Tickets are stateless: recreate routing state after a relay restart.
		s = &session{id: p.SID, expiresAt: time.Unix(p.Exp, 0)}
		h.sessions[p.SID] = s
	}
	if !now.Before(s.expiresAt) {
		delete(h.sessions, p.SID)
		return h.reject(c, "invalid_ticket", websocket.StatusPolicyViolation)
	}

	var old *client
	if p.Role == "h" {
		old = s.host
		s.host = c
	} else {
		old = s.guest
		s.guest = c
	}
	if old != nil && old != c {
		old.sess = nil
		old.role = ""
		old.closeImmediate(websocket.StatusPolicyViolation, "replaced")
	}
	c.role = p.Role
	c.sess = s

	peer := s.guest
	if p.Role == "g" {
		peer = s.host
	}
	c.send(serverMsg{Type: "resumed", Session: s.id, PeerOnline: peer != nil, ExpiresIn: secondsUntil(s.expiresAt, now)})
	if peer != nil && peer != c {
		peer.send(serverMsg{Type: "peer_online"})
	}
	return true
}

func (h *Hub) acceptRoomLocked(r *room, now time.Time) bool {
	host, guest := r.host, r.guest
	if host == nil || guest == nil {
		return h.reject(host, "bad_message", websocket.StatusPolicyViolation)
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
	// Session and ticket expiries use whole Unix seconds. Round up so a short
	// TTL never creates an already-expired ticket at issuance.
	expUnix := now.Add(h.cfg.SessionTTL).Unix()
	if now.Add(h.cfg.SessionTTL).UnixNano()%int64(time.Second) != 0 {
		expUnix++
	}
	exp := time.Unix(expUnix, 0)
	hostTicket, err := issueTicket(h.secret, sid, "h", exp)
	if err != nil {
		return h.reject(host, "internal", websocket.StatusInternalError)
	}
	guestTicket, err := issueTicket(h.secret, sid, "g", exp)
	if err != nil {
		return h.reject(host, "internal", websocket.StatusInternalError)
	}

	delete(h.rooms, r.id)
	r.host, r.guest = nil, nil
	host.room, guest.room = nil, nil
	s := &session{id: sid, host: host, guest: guest, expiresAt: exp}
	h.sessions[sid] = s
	host.sess, guest.sess = s, s
	host.role, guest.role = "h", "g"

	ttl := secondsUntil(exp, now)
	host.send(serverMsg{Type: "accepted", Session: sid, Ticket: hostTicket, ExpiresIn: ttl})
	guest.send(serverMsg{Type: "accepted", Session: sid, Ticket: guestTicket, ExpiresIn: ttl})
	return true
}

func (h *Hub) closeWaitingRoomLocked(r *room, reason string) {
	delete(h.rooms, r.id)
	if host := r.host; host != nil {
		r.host = nil
		host.room = nil
		h.finishLocked(host, "closed", reason)
	}
}

// endRoomLocked closes a waiting/pending room and optionally notifies both parties.
func (h *Hub) endRoomLocked(r *room, hostReason, guestReason string, notifyHost, notifyGuest bool) {
	if h.rooms[r.id] == r {
		delete(h.rooms, r.id)
	}
	if host := r.host; host != nil {
		r.host = nil
		host.room = nil
		if notifyHost {
			h.finishLocked(host, "closed", hostReason)
		}
	}
	if guest := r.guest; guest != nil {
		r.guest = nil
		guest.room = nil
		if notifyGuest {
			h.finishLocked(guest, "closed", guestReason)
		}
	}
}

func (h *Hub) finishLocked(c *client, typ, reason string) {
	c.sendAndClose(serverMsg{Type: typ, Reason: reason}, websocket.StatusNormalClosure, reason)
}

func (h *Hub) closeSessionClientsLocked(s *session, host, guest *client, reason string) {
	if host != nil {
		host.sess = nil
		host.role = ""
		s.host = nil
		h.finishLocked(host, "closed", reason)
	}
	if guest != nil {
		guest.sess = nil
		guest.role = ""
		s.guest = nil
		h.finishLocked(guest, "closed", reason)
	}
}

func (h *Hub) sessionTTLSeconds() int64 {
	return int64(math.Ceil(h.cfg.SessionTTL.Seconds()))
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
	mu      sync.Mutex
	entries map[string]*bucket
	rate    float64
	burst   float64
}

func newRateLimiter(perSecond, burst float64) *rateLimiter {
	return &rateLimiter{entries: make(map[string]*bucket), rate: perSecond, burst: burst}
}

func (l *rateLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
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

func (l *rateLimiter) cleanup(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for key, b := range l.entries {
		if now.Sub(b.last) > 10*time.Minute {
			delete(l.entries, key)
		}
	}
}
