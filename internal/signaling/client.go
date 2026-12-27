package signaling

import (
	"context"
	"encoding/json"
	"math"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	writeTimeout   = 10 * time.Second
	pingInterval   = 25 * time.Second
	sendQueueSize  = 64
	maxQueuedBytes = 512 * 1024
	messageRate    = 100.0
	messageBurst   = 200.0
	// Bound how much opaque signaling one connection can push in a burst while
	// still accommodating SDP plus trickled ICE candidates.
	signalByteRate  = 64.0 * 1024
	signalByteBurst = 256.0 * 1024
)

type outbound struct {
	data      []byte
	final     bool
	closeCode websocket.StatusCode
	reason    string
}

type client struct {
	hub       *Hub
	ws        *websocket.Conn
	ip        string
	createdAt time.Time
	msgTokens float64
	msgLast   time.Time
	sigTokens float64
	sigLast   time.Time

	// The following fields are guarded by hub.mu.
	role string // "", "h", "g"
	room *room
	rc   *roomClient

	outMu     sync.Mutex
	closing   bool
	outBytes  int
	out       chan outbound
	done      chan struct{}
	closeOnce sync.Once
	closeMu   sync.Mutex
	code      websocket.StatusCode
	reason    string
}

func newClient(h *Hub, ws *websocket.Conn, ip string, now time.Time) *client {
	return &client{
		hub:       h,
		ws:        ws,
		ip:        ip,
		createdAt: now,
		out:       make(chan outbound, sendQueueSize),
		done:      make(chan struct{}),
	}
}

func (c *client) allowMessage(now time.Time) bool {
	if c.msgLast.IsZero() {
		c.msgTokens = messageBurst
		c.msgLast = now
	} else if now.After(c.msgLast) {
		c.msgTokens = math.Min(messageBurst, c.msgTokens+now.Sub(c.msgLast).Seconds()*messageRate)
		c.msgLast = now
	}
	if c.msgTokens < 1 {
		return false
	}
	c.msgTokens--
	return true
}

func (c *client) allowSignalBytes(n int, now time.Time) bool {
	if c.sigLast.IsZero() {
		c.sigTokens = signalByteBurst
		c.sigLast = now
	} else if now.After(c.sigLast) {
		c.sigTokens = math.Min(signalByteBurst, c.sigTokens+now.Sub(c.sigLast).Seconds()*signalByteRate)
		c.sigLast = now
	}
	if float64(n) > c.sigTokens {
		return false
	}
	c.sigTokens -= float64(n)
	return true
}

func marshal(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

// send enqueues a JSON message. A slow client is disconnected rather than
// allowing unbounded memory growth.
func (c *client) send(v any) {
	data := marshal(v)
	if data == nil {
		return
	}
	if len(data) > maxInboundBytes {
		// Never tear down a recipient because a peer-controlled payload would
		// expand the outbound frame. Callers validate and reject the sender.
		return
	}
	c.outMu.Lock()
	if c.closing {
		c.outMu.Unlock()
		return
	}
	if c.outBytes+len(data) > maxQueuedBytes {
		c.closing = true
		c.outMu.Unlock()
		c.shutdown(websocket.StatusPolicyViolation, "slow")
		return
	}
	select {
	case c.out <- outbound{data: data}:
		c.outBytes += len(data)
		c.outMu.Unlock()
	default:
		c.closing = true
		c.outMu.Unlock()
		c.shutdown(websocket.StatusPolicyViolation, "slow")
	}
}

// trySend enqueues a message without treating a full queue as a fatal slow
// recipient. Used for peer-controlled signaling so accepted guests cannot push
// the host or another guest into a queue-overflow disconnect. It reports
// whether the encoded frame was too large separately from a busy queue.
func (c *client) trySend(v any) (tooLarge bool, sent bool) {
	data := marshal(v)
	if data == nil || len(data) > maxInboundBytes {
		return true, false
	}
	c.outMu.Lock()
	if c.closing || c.outBytes+len(data) > maxQueuedBytes {
		c.outMu.Unlock()
		return false, false
	}
	select {
	case c.out <- outbound{data: data}:
		c.outBytes += len(data)
		c.outMu.Unlock()
		return false, true
	default:
		c.outMu.Unlock()
		return false, false
	}
}

// sendAndClose enqueues one final JSON message before closing the socket.
func (c *client) sendAndClose(v any, code websocket.StatusCode, reason string) {
	data := marshal(v)
	if data == nil || len(data) > maxInboundBytes {
		c.closeImmediate(code, reason)
		return
	}
	c.outMu.Lock()
	if c.closing {
		c.outMu.Unlock()
		return
	}
	c.closing = true
	if c.outBytes+len(data) > maxQueuedBytes {
		c.outMu.Unlock()
		c.shutdown(code, reason)
		return
	}
	select {
	case c.out <- outbound{data: data, final: true, closeCode: code, reason: reason}:
		c.outBytes += len(data)
		c.outMu.Unlock()
	default:
		c.outMu.Unlock()
		c.shutdown(code, reason)
	}
}

func (c *client) closeImmediate(code websocket.StatusCode, reason string) {
	c.outMu.Lock()
	if c.closing {
		c.outMu.Unlock()
		return
	}
	c.closing = true
	c.outMu.Unlock()
	c.shutdown(code, reason)
}

func (c *client) shutdown(code websocket.StatusCode, reason string) {
	c.closeOnce.Do(func() {
		if code == 0 {
			code = websocket.StatusNormalClosure
		}
		c.closeMu.Lock()
		c.code, c.reason = code, reason
		c.closeMu.Unlock()
		close(c.done)
	})
}

func (c *client) closeDetails() (websocket.StatusCode, string) {
	c.closeMu.Lock()
	defer c.closeMu.Unlock()
	return c.code, c.reason
}

func (c *client) writeLoop() {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	defer c.ws.CloseNow()
	for {
		select {
		case <-c.done:
			code, reason := c.closeDetails()
			// The application-level close message (when any) has already been written.
			_ = c.ws.Close(code, reason)
			return
		case m := <-c.out:
			c.outMu.Lock()
			c.outBytes -= len(m.data)
			if c.outBytes < 0 {
				c.outBytes = 0
			}
			c.outMu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
			err := c.ws.Write(ctx, websocket.MessageText, m.data)
			cancel()
			if err != nil {
				c.shutdown(websocket.StatusInternalError, "write failed")
				return
			}
			if m.final {
				c.shutdown(m.closeCode, m.reason)
				_ = c.ws.Close(m.closeCode, m.reason)
				return
			}
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
			err := c.ws.Ping(ctx)
			cancel()
			if err != nil {
				c.shutdown(websocket.StatusGoingAway, "ping failed")
				return
			}
		}
	}
}

func (c *client) readLoop() {
	defer func() {
		c.hub.disconnect(c)
		c.closeImmediate(websocket.StatusNormalClosure, "")
	}()
	for {
		typ, data, err := c.ws.Read(context.Background())
		if err != nil {
			return
		}
		if typ != websocket.MessageText || len(data) == 0 || len(data) > maxInboundBytes {
			c.sendAndClose(serverMsg{Type: "closed", Reason: "bad_message"}, websocket.StatusPolicyViolation, "bad_message")
			return
		}
		if !c.allowMessage(time.Now()) {
			c.sendAndClose(serverMsg{Type: "closed", Reason: "rate_limited"}, websocket.StatusPolicyViolation, "rate_limited")
			return
		}
		if !c.hub.handleInbound(c, data) {
			return
		}
	}
}
