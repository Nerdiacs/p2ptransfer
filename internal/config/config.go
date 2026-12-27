// Package config loads and validates process configuration from the environment.
package config

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

// Config is the single source of truth for runtime settings.
type Config struct {
	Listen         string
	PublicOrigins  []string
	LegalDir       string
	ICEServers     []ICEServer
	SessionSecret  []byte
	PendingTTL     time.Duration
	SessionTTL     time.Duration
	TrustProxy     bool
	TLSCert        string
	TLSKey         string
	TurnURLs       []string
	TurnSecret     string
	TurnTTL        time.Duration
	MaxRooms       int
	MaxConnections int
	PaddingMode    string
	StatsFile      string
	SecretFromEnv  bool
}

// ICEServer matches the browser RTCIceServer dictionary. Only the fields we use are allowed.
type ICEServer struct {
	URLs       any    `json:"urls"` // string or []string; validated below
	Username   string `json:"username,omitempty"`
	Credential string `json:"credential,omitempty"`
}

// LoadFromEnv reads P2PTRANSFER_* variables and applies safe defaults.
func LoadFromEnv() (Config, error) {
	c := Config{
		Listen:         env("P2PTRANSFER_LISTEN", ":8080"),
		PendingTTL:     2 * time.Minute,
		SessionTTL:     12 * time.Hour,
		TurnTTL:        1 * time.Hour,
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
	if c.TurnTTL, err = envDuration("P2PTRANSFER_TURN_TTL", c.TurnTTL); err != nil {
		return c, err
	}
	for _, raw := range strings.Split(os.Getenv("P2PTRANSFER_TURN_URLS"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if !strings.HasPrefix(raw, "turn:") && !strings.HasPrefix(raw, "turns:") {
			return c, fmt.Errorf("P2PTRANSFER_TURN_URLS entry %q has an unsupported scheme (want turn or turns)", raw)
		}
		if len(raw) > 512 {
			return c, errors.New("P2PTRANSFER_TURN_URLS entry is too long")
		}
		c.TurnURLs = append(c.TurnURLs, raw)
	}
	c.TurnSecret = os.Getenv("P2PTRANSFER_TURN_SECRET")
	if (len(c.TurnURLs) == 0) != (c.TurnSecret == "") {
		return c, errors.New("P2PTRANSFER_TURN_URLS and P2PTRANSFER_TURN_SECRET must be set together")
	}
	if c.TurnSecret != "" && (len(c.TurnSecret) < 16 || len(c.TurnSecret) > 512) {
		return c, errors.New("P2PTRANSFER_TURN_SECRET must be 16-512 characters")
	}
	if c.TurnTTL > 24*time.Hour {
		return c, errors.New("P2PTRANSFER_TURN_TTL must not exceed 24h")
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

	if raw := strings.TrimSpace(os.Getenv("P2PTRANSFER_ICE_SERVERS")); raw != "" {
		dec := json.NewDecoder(strings.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&c.ICEServers); err != nil {
			return c, fmt.Errorf("P2PTRANSFER_ICE_SERVERS must be a JSON array of RTCIceServer objects: %w", err)
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			return c, errors.New("P2PTRANSFER_ICE_SERVERS must contain exactly one JSON array")
		}
		if err := ValidateICEServers(c.ICEServers); err != nil {
			return c, err
		}
	}
	if c.ICEServers == nil {
		c.ICEServers = []ICEServer{}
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

// ValidateICEServers rejects unexpected keys and malformed URLs. It is also used before exposing config to browsers.
func ValidateICEServers(list []ICEServer) error {
	for i, s := range list {
		switch urls := s.URLs.(type) {
		case string:
			if err := validateICEURL(urls); err != nil {
				return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d]: %w", i, err)
			}
		case []any:
			if len(urls) == 0 || len(urls) > 8 {
				return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d].urls must contain 1-8 entries", i)
			}
			for _, u := range urls {
				str, ok := u.(string)
				if !ok {
					return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d].urls entries must be strings", i)
				}
				if err := validateICEURL(str); err != nil {
					return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d]: %w", i, err)
				}
			}
		default:
			return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d].urls must be a string or array of strings", i)
		}
		if len(s.Username) > 512 || len(s.Credential) > 512 {
			return fmt.Errorf("P2PTRANSFER_ICE_SERVERS[%d] credentials are too long", i)
		}
	}
	return nil
}

func validateICEURL(raw string) error {
	if len(raw) == 0 || len(raw) > 512 {
		return errors.New("ICE URL has invalid length")
	}
	for _, prefix := range []string{"stun:", "stuns:", "turn:", "turns:"} {
		if strings.HasPrefix(raw, prefix) && len(raw) > len(prefix) {
			return nil
		}
	}
	return fmt.Errorf("unsupported ICE URL %q", raw)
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
