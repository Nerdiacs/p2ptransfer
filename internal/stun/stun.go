// Package stun implements the built-in, relay-free STUN Binding service.
//
// It answers only Binding requests over UDP. TURN methods are not implemented:
// there is no allocation, permission, channel, peer, or forwarding state, so
// this service cannot carry file data.
package stun

import (
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	bindingRequest = 0x0001
	bindingSuccess = 0x0101
	bindingError   = 0x0111
	magicCookie    = 0x2112a442

	headerSize      = 20
	attributeHeader = 4

	attrErrorCode          = 0x0009
	attrUnknownAttributes  = 0x000a
	attrXORMappedAddress   = 0x0020
	attrFingerprint        = 0x8028
	fingerprintXOR         = 0x5354554e
	errorClassClient       = 4
	errorCodeUnknown       = 0x14
	ipv4AddressSize        = 4
	ipv6AddressSize        = 16
	xorMappedAttributeSize = 8
	maxPacketSize          = 1500
	maxUnknownAttributes   = 64

	defaultSourceRate  = 100
	defaultSourceBurst = 100
	defaultGlobalRate  = 5000
	defaultGlobalBurst = 10000
	maxSourceEntries   = 10000
	sourceStaleAfter   = 10 * time.Minute
	// Bound cleanup work per packet under a spoofed-source flood: a full map
	// scans at most once per interval instead of once per new source.
	sourceCleanupInterval = time.Second
)

// Server is a stateless UDP STUN Binding responder with bounded token-bucket
// limits. It keeps no addresses, transaction identifiers, or packet history.
type Server struct {
	conn       *net.UDPConn
	sources    *rateLimiter
	global     *rateLimiter
	closeOnce  sync.Once
	closeError error
}

// Listen binds the UDP STUN service. The caller must call Serve and Close.
func Listen(addr string) (*Server, error) {
	udpAddr, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		return nil, err
	}
	return &Server{
		conn:    conn,
		sources: newRateLimiter(defaultSourceRate, defaultSourceBurst, maxSourceEntries, sourceStaleAfter),
		global:  newRateLimiter(defaultGlobalRate, defaultGlobalBurst, 1, sourceStaleAfter),
	}, nil
}

// AddrPort reports the bound UDP address. It is intended for startup
// diagnostics and tests, never for browser configuration.
func (s *Server) AddrPort() netip.AddrPort {
	return s.conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

// Serve handles Binding requests until ctx is canceled or Close is called. A
// clean shutdown returns nil. Read errors are returned so the process can fail
// and be restarted rather than silently losing the configured service.
func (s *Server) Serve(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return nil
	}
	stop := context.AfterFunc(ctx, func() { _ = s.Close() })
	defer stop()

	packet := make([]byte, maxPacketSize+1)
	for {
		n, source, err := s.conn.ReadFromUDPAddrPort(packet)
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return nil
			}
			return err
		}
		if n > maxPacketSize {
			continue
		}
		response, ok := s.responseFor(packet[:n], source, time.Now())
		if !ok {
			continue
		}
		// UDP responses are best-effort; malformed or blocked destinations do
		// not stop the service and are never logged with addresses.
		_, _ = s.conn.WriteToUDPAddrPort(response, source)
	}
}

// Close stops the UDP listener. It is safe to call more than once.
func (s *Server) Close() error {
	s.closeOnce.Do(func() { s.closeError = s.conn.Close() })
	return s.closeError
}

func (s *Server) responseFor(packet []byte, source netip.AddrPort, now time.Time) ([]byte, bool) {
	if len(packet) > maxPacketSize || !source.IsValid() {
		return nil, false
	}
	key := source.Addr().Unmap()
	if key.Is6() {
		key = key.WithZone("")
	}
	// Per-source admission runs before the global bucket so one noisy source
	// cannot consume the shared allowance for everyone else.
	if !s.sources.allow(key, now) {
		return nil, false
	}
	if !s.global.allow(netip.Addr{}, now) {
		return nil, false
	}
	return answerBinding(packet, source)
}

// answerBinding parses one Binding request and returns a response. Malformed
// messages, non-Binding methods, bad fingerprints, and rate-limited requests
// are ignored. A valid Binding request with unknown comprehension-required
// attributes receives the standard 420 error response.
func answerBinding(packet []byte, source netip.AddrPort) ([]byte, bool) {
	if len(packet) < headerSize || len(packet) > maxPacketSize || !source.IsValid() {
		return nil, false
	}
	if binary.BigEndian.Uint16(packet[0:2]) != bindingRequest ||
		binary.BigEndian.Uint32(packet[4:8]) != magicCookie {
		return nil, false
	}
	bodyLen := int(binary.BigEndian.Uint16(packet[2:4]))
	if bodyLen%4 != 0 || bodyLen != len(packet)-headerSize {
		return nil, false
	}
	var transaction [12]byte
	copy(transaction[:], packet[8:20])

	var unknown []uint16
	var seenUnknown map[uint16]struct{}
	for offset := headerSize; offset < len(packet); {
		if len(packet)-offset < attributeHeader {
			return nil, false
		}
		attrType := binary.BigEndian.Uint16(packet[offset : offset+2])
		attrLen := int(binary.BigEndian.Uint16(packet[offset+2 : offset+4]))
		padded := (attrLen + 3) &^ 3
		if padded < attrLen || offset+attributeHeader+padded > len(packet) {
			return nil, false
		}
		if attrType == attrFingerprint {
			if attrLen != 4 || offset+attributeHeader+padded != len(packet) {
				return nil, false
			}
			got := binary.BigEndian.Uint32(packet[offset+attributeHeader : offset+attributeHeader+4])
			want := crc32.ChecksumIEEE(packet[:offset]) ^ fingerprintXOR
			if got != want {
				return nil, false
			}
		} else if attrType < 0x8000 && !knownComprehensionRequired(attrType) {
			if seenUnknown == nil {
				seenUnknown = make(map[uint16]struct{}, 4)
			}
			if _, exists := seenUnknown[attrType]; !exists && len(unknown) < maxUnknownAttributes {
				seenUnknown[attrType] = struct{}{}
				unknown = append(unknown, attrType)
			}
		}
		offset += attributeHeader + padded
	}
	if len(unknown) > 0 {
		return errorResponse(transaction, unknown), true
	}
	response, ok := successResponse(transaction, source)
	return response, ok
}

func knownComprehensionRequired(attrType uint16) bool {
	switch attrType {
	case 0x0001, // MAPPED-ADDRESS
		0x0002, // RESPONSE-ADDRESS
		0x0003, // CHANGE-REQUEST
		0x0004, // SOURCE-ADDRESS
		0x0005, // CHANGED-ADDRESS
		0x0006, // USERNAME
		0x0007, // PASSWORD
		0x0008, // MESSAGE-INTEGRITY
		0x0009, // ERROR-CODE
		0x000a, // UNKNOWN-ATTRIBUTES
		0x000b, // REFLECTED-FROM
		0x0014, // REALM
		0x0015, // NONCE
		0x0020, // XOR-MAPPED-ADDRESS
		0x0024, // PRIORITY
		0x0025, // USE-CANDIDATE
		0x0026: // PADDING
		return true
	default:
		return false
	}
}

func successResponse(transaction [12]byte, source netip.AddrPort) ([]byte, bool) {
	addr := source.Addr().Unmap()
	if !addr.IsValid() {
		return nil, false
	}
	var cookie [4]byte
	binary.BigEndian.PutUint32(cookie[:], magicCookie)
	var value []byte
	switch {
	case addr.Is4():
		ip := addr.As4()
		value = make([]byte, xorMappedAttributeSize)
		value[1] = 0x01
		binary.BigEndian.PutUint16(value[2:4], source.Port()^uint16(magicCookie>>16))
		for i := 0; i < ipv4AddressSize; i++ {
			value[4+i] = ip[i] ^ cookie[i]
		}
	case addr.Is6():
		ip := addr.As16()
		value = make([]byte, 4+ipv6AddressSize)
		value[1] = 0x02
		binary.BigEndian.PutUint16(value[2:4], source.Port()^uint16(magicCookie>>16))
		var mask [16]byte
		copy(mask[:4], cookie[:])
		copy(mask[4:], transaction[:])
		for i := 0; i < ipv6AddressSize; i++ {
			value[4+i] = ip[i] ^ mask[i]
		}
	default:
		return nil, false
	}
	response := message(transaction, bindingSuccess, attribute(attrXORMappedAddress, value))
	return response, true
}

func errorResponse(transaction [12]byte, unknown []uint16) []byte {
	value := []byte{0, 0, errorClassClient, errorCodeUnknown}
	attributes := attribute(attrErrorCode, value)
	if len(unknown) > 0 {
		types := make([]byte, len(unknown)*2)
		for i, attrType := range unknown {
			binary.BigEndian.PutUint16(types[i*2:], attrType)
		}
		attributes = append(attributes, attribute(attrUnknownAttributes, types)...)
	}
	return message(transaction, bindingError, attributes)
}

func message(transaction [12]byte, messageType uint16, attributes []byte) []byte {
	packet := make([]byte, headerSize, headerSize+len(attributes))
	binary.BigEndian.PutUint16(packet[0:2], messageType)
	binary.BigEndian.PutUint16(packet[2:4], uint16(len(attributes)))
	binary.BigEndian.PutUint32(packet[4:8], magicCookie)
	copy(packet[8:20], transaction[:])
	return append(packet, attributes...)
}

func attribute(attrType uint16, value []byte) []byte {
	padded := (len(value) + 3) &^ 3
	encoded := make([]byte, attributeHeader+padded)
	binary.BigEndian.PutUint16(encoded[0:2], attrType)
	binary.BigEndian.PutUint16(encoded[2:4], uint16(len(value)))
	copy(encoded[attributeHeader:], value)
	return encoded
}

type tokenBucket struct {
	tokens float64
	last   time.Time
}

type rateLimiter struct {
	entries     map[netip.Addr]*tokenBucket
	rate        float64
	burst       float64
	max         int
	stale       time.Duration
	lastCleanup time.Time
}

func newRateLimiter(rate, burst float64, max int, stale time.Duration) *rateLimiter {
	return &rateLimiter{
		entries: make(map[netip.Addr]*tokenBucket),
		rate:    rate,
		burst:   burst,
		max:     max,
		stale:   stale,
	}
}

func (l *rateLimiter) allow(key netip.Addr, now time.Time) bool {
	bucket := l.entries[key]
	if bucket == nil {
		if len(l.entries) >= l.max {
			if l.lastCleanup.IsZero() || now.Sub(l.lastCleanup) >= sourceCleanupInterval {
				l.cleanup(now)
				l.lastCleanup = now
			}
			if len(l.entries) >= l.max {
				return false
			}
		}
		bucket = &tokenBucket{tokens: l.burst, last: now}
		l.entries[key] = bucket
	} else if now.After(bucket.last) {
		bucket.tokens = min(l.burst, bucket.tokens+now.Sub(bucket.last).Seconds()*l.rate)
		bucket.last = now
	}
	if bucket.tokens < 1 {
		return false
	}
	bucket.tokens--
	return true
}

func (l *rateLimiter) cleanup(now time.Time) {
	for key, bucket := range l.entries {
		if now.Sub(bucket.last) > l.stale {
			delete(l.entries, key)
		}
	}
}
