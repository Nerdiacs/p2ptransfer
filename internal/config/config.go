// Package config loads and validates process configuration from the environment.
package config

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// MaxClientsPerRoom is the hard upper bound on pending and accepted clients
// sharing one host room. It is also exposed through /api/config.
const MaxClientsPerRoom = 20

// PaddingModeDefault is the default traffic padding profile. Operators can
// override it with P2PTRANSFER_PADDING_MODE.
const PaddingModeDefault = "balanced"

// STUNListenAddr is the fixed UDP bind address for the optional built-in STUN
// service. Browsers receive only the configured public STUN URL; Docker or a
// firewall may map a different external port to this internal port.
const STUNListenAddr = ":3478"

// Config is the single source of truth for runtime settings.
type Config struct {
	Listen         string
	PublicOrigins  []string
	LegalDir       string
	STUNURL        string
	SessionSecret  []byte
	PendingTTL     time.Duration
	SessionTTL     time.Duration
	TrustProxy     bool
	TLSCert        string
	TLSKey         string
	MaxRooms       int
	MaxConnections int
	PaddingMode    string
	StatsFile      string
	SecretFromEnv  bool
}

// ICEServer is the browser RTCIceServer shape exposed through /api/config.
// Only one STUN URL is ever present and credentials are never included.
type ICEServer struct {
	URLs string `json:"urls"`
}

// ICEServers returns the browser ICE server list. An unconfigured STUN URL
// leaves the list empty so LAN/local candidates still work without contacting
// any external service.
func (c Config) ICEServers() []ICEServer {
	if c.STUNURL == "" {
		return []ICEServer{}
	}
	return []ICEServer{{URLs: c.STUNURL}}
}

// LoadFromEnv reads P2PTRANSFER_* variables and applies safe defaults.
func LoadFromEnv() (Config, error) {
	c := Config{
		Listen:         env("P2PTRANSFER_LISTEN", ":8080"),
		PendingTTL:     2 * time.Minute,
		SessionTTL:     12 * time.Hour,
		LegalDir:       strings.TrimSpace(os.Getenv("P2PTRANSFER_LEGAL_DIR")),
		PaddingMode:    PaddingModeDefault,
		StatsFile:      filepath.Join(os.TempDir(), "p2ptransfer-stats"),
		TLSCert:        strings.TrimSpace(os.Getenv("P2PTRANSFER_TLS_CERT")),
		TLSKey:         strings.TrimSpace(os.Getenv("P2PTRANSFER_TLS_KEY")),
		MaxRooms:       5000,
		MaxConnections: 10000,
	}
	var err error
	if raw, ok := os.LookupEnv("P2PTRANSFER_STATS_FILE"); ok {
		c.StatsFile = strings.TrimSpace(raw)
	}
	if c.PendingTTL, err = envDuration("P2PTRANSFER_PENDING_TTL", c.PendingTTL); err != nil {
		return c, err
	}
	if c.SessionTTL, err = envDuration("P2PTRANSFER_SESSION_TTL", c.SessionTTL); err != nil {
		return c, err
	}
	if v := strings.TrimSpace(os.Getenv("P2PTRANSFER_TRUST_PROXY")); v != "" {
		c.TrustProxy, err = strconv.ParseBool(v)
		if err != nil {
			return c, fmt.Errorf("P2PTRANSFER_TRUST_PROXY: %w", err)
		}
	}
	if v := strings.TrimSpace(os.Getenv("P2PTRANSFER_MAX_ROOMS")); v != "" {
		if c.MaxRooms, err = strconv.Atoi(v); err != nil || c.MaxRooms < 1 {
			return c, errors.New("P2PTRANSFER_MAX_ROOMS must be a positive integer")
		}
	}
	if v := strings.TrimSpace(os.Getenv("P2PTRANSFER_MAX_CONNECTIONS")); v != "" {
		if c.MaxConnections, err = strconv.Atoi(v); err != nil || c.MaxConnections < 1 {
			return c, errors.New("P2PTRANSFER_MAX_CONNECTIONS must be a positive integer")
		}
	}
	if v := strings.TrimSpace(os.Getenv("P2PTRANSFER_PADDING_MODE")); v != "" {
		switch v {
		case "disabled", "balanced", "strong":
			c.PaddingMode = v
		default:
			return c, fmt.Errorf("P2PTRANSFER_PADDING_MODE must be one of disabled, balanced, strong (got %q)", v)
		}
	}
	if (c.TLSCert == "") != (c.TLSKey == "") {
		return c, errors.New("P2PTRANSFER_TLS_CERT and P2PTRANSFER_TLS_KEY must be set together")
	}

	for _, raw := range strings.Split(os.Getenv("P2PTRANSFER_PUBLIC_ORIGINS"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
			return c, fmt.Errorf("P2PTRANSFER_PUBLIC_ORIGINS entry %q must be an http(s) origin without path", raw)
		}
		c.PublicOrigins = append(c.PublicOrigins, strings.ToLower(u.Scheme+"://"+u.Host))
	}

	if raw := strings.TrimSpace(os.Getenv("P2PTRANSFER_STUN_URL")); raw != "" {
		if err := ValidateSTUNURL(raw); err != nil {
			return c, fmt.Errorf("P2PTRANSFER_STUN_URL: %w", err)
		}
		c.STUNURL = raw
	}

	if raw := strings.TrimSpace(os.Getenv("P2PTRANSFER_SESSION_SECRET")); raw != "" {
		secret, err := base64.RawURLEncoding.DecodeString(raw)
		if err != nil || len(secret) != 32 {
			return c, errors.New("P2PTRANSFER_SESSION_SECRET must be 32 bytes encoded as base64url without padding")
		}
		c.SessionSecret = secret
		c.SecretFromEnv = true
	} else {
		c.SessionSecret = make([]byte, 32)
		if _, err := rand.Read(c.SessionSecret); err != nil {
			return c, fmt.Errorf("generate session secret: %w", err)
		}
	}
	return c, nil
}

// ValidateSTUNURL accepts a single RFC 7064 stun: URI with a DNS name,
// IPv4 address, or bracketed IPv6 address and an optional port. The built-in
// server is UDP-only, so stuns:, TURN URLs, credentials, paths, queries, and
// fragments are rejected.
func ValidateSTUNURL(raw string) error {
	if len(raw) == 0 || len(raw) > 512 {
		return errors.New("STUN URL has invalid length")
	}
	authority, ok := strings.CutPrefix(raw, "stun:")
	if !ok {
		return fmt.Errorf("unsupported STUN URL %q (only stun: is allowed)", raw)
	}
	if authority == "" || strings.ContainsAny(authority, "/?#@") {
		return errors.New("STUN URL must contain only a host and optional port")
	}
	host, port := authority, "3478"
	switch {
	case strings.HasPrefix(authority, "["):
		end := strings.IndexByte(authority, ']')
		if end < 0 {
			return errors.New("STUN URL has an unterminated IPv6 address")
		}
		host = authority[1:end]
		rest := authority[end+1:]
		if rest != "" {
			if !strings.HasPrefix(rest, ":") || len(rest) == 1 {
				return errors.New("STUN URL has an invalid port")
			}
			port = rest[1:]
		}
		if ip := net.ParseIP(host); ip == nil || !strings.Contains(host, ":") {
			return errors.New("STUN URL has an invalid bracketed IPv6 address")
		}
	case strings.Contains(authority, ":"):
		if strings.Count(authority, ":") != 1 {
			return errors.New("STUN URL must bracket IPv6 addresses")
		}
		var err error
		host, port, err = net.SplitHostPort(authority)
		if err != nil || host == "" || port == "" {
			return errors.New("STUN URL has an invalid host or port")
		}
		if !validSTUNHost(host) {
			return errors.New("STUN URL has an invalid hostname")
		}
	default:
		host = authority
		if !validSTUNHost(host) {
			return errors.New("STUN URL has an invalid hostname")
		}
	}
	if host == "" {
		return errors.New("STUN URL must include a host")
	}
	for _, r := range port {
		if r < '0' || r > '9' {
			return errors.New("STUN URL port must be numeric")
		}
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return errors.New("STUN URL port must be between 1 and 65535")
	}
	return nil
}

func validSTUNHost(host string) bool {
	if net.ParseIP(host) != nil {
		return true
	}
	if strings.Trim(host, "0123456789.") == "" {
		return false
	}
	return validHostname(host)
}

func validHostname(host string) bool {
	if len(host) == 0 || len(host) > 253 || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, r := range label {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
				continue
			}
			return false
		}
	}
	return true
}

func env(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) (time.Duration, error) {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback, nil
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d <= 0 {
		return 0, fmt.Errorf("%s must be a positive Go duration", key)
	}
	return d, nil
}
