package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var envKeys = []string{
	"P2PTRANSFER_LISTEN", "P2PTRANSFER_PUBLIC_ORIGINS", "P2PTRANSFER_LEGAL_DIR", "P2PTRANSFER_ICE_SERVERS", "P2PTRANSFER_SESSION_SECRET",
	"P2PTRANSFER_PENDING_TTL", "P2PTRANSFER_SESSION_TTL", "P2PTRANSFER_TRUST_PROXY", "P2PTRANSFER_TLS_CERT",
	"P2PTRANSFER_TLS_KEY", "P2PTRANSFER_TURN_URLS", "P2PTRANSFER_TURN_SECRET", "P2PTRANSFER_TURN_TTL", "P2PTRANSFER_MAX_ROOMS", "P2PTRANSFER_MAX_CONNECTIONS",
	"P2PTRANSFER_PADDING_MODE", "P2PTRANSFER_STATS_FILE",
}

func clearEnv(t *testing.T) {
	t.Helper()
	for _, k := range envKeys {
		t.Setenv(k, "")
		if err := os.Unsetenv(k); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDefaults(t *testing.T) {
	clearEnv(t)
	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != ":8080" || cfg.PendingTTL != 2*time.Minute || cfg.SessionTTL != 12*time.Hour {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	if len(cfg.SessionSecret) != 32 || cfg.SecretFromEnv {
		t.Fatal("expected generated 32-byte secret not from env")
	}
	wantStats := filepath.Join(os.TempDir(), "p2ptransfer-stats")
	if cfg.ICEServers == nil || len(cfg.ICEServers) != 0 || len(cfg.PublicOrigins) != 0 || cfg.StatsFile != wantStats || cfg.PaddingMode != PaddingModeDefault {
		t.Fatalf("expected empty slices, padding %q and default stats path %q, got ice=%v origins=%v padding=%q stats=%q", PaddingModeDefault, wantStats, cfg.ICEServers, cfg.PublicOrigins, cfg.PaddingMode, cfg.StatsFile)
	}
	cfg2, _ := LoadFromEnv()
	if string(cfg2.SessionSecret) == string(cfg.SessionSecret) {
		t.Fatal("ephemeral secrets should differ per load")
	}
}

func TestEmptyStatsFileDisables(t *testing.T) {
	clearEnv(t)
	t.Setenv("P2PTRANSFER_STATS_FILE", "")
	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.StatsFile != "" {
		t.Fatalf("explicit empty stats path = %q, want disabled", cfg.StatsFile)
	}
}

func TestValidEnvironment(t *testing.T) {
	clearEnv(t)
	t.Setenv("P2PTRANSFER_LISTEN", "127.0.0.1:9000")
	t.Setenv("P2PTRANSFER_PUBLIC_ORIGINS", "https://Send.Example, http://localhost:8080")
	t.Setenv("P2PTRANSFER_PENDING_TTL", "30s")
	t.Setenv("P2PTRANSFER_SESSION_TTL", "1h")
	t.Setenv("P2PTRANSFER_TRUST_PROXY", "true")
	t.Setenv("P2PTRANSFER_MAX_ROOMS", "12")
	t.Setenv("P2PTRANSFER_MAX_CONNECTIONS", "34")
	t.Setenv("P2PTRANSFER_STATS_FILE", " /var/lib/p2ptransfer/stats ")
	t.Setenv("P2PTRANSFER_PADDING_MODE", "strong")
	t.Setenv("P2PTRANSFER_SESSION_SECRET", strings.Repeat("A", 43))
	t.Setenv("P2PTRANSFER_TLS_CERT", "/cert.pem")
	t.Setenv("P2PTRANSFER_TLS_KEY", "/key.pem")
	t.Setenv("P2PTRANSFER_ICE_SERVERS", `[{"urls":["stun:stun.example:3478"]},{"urls":"turns:turn.example:5349","username":"u","credential":"p"}]`)
	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PublicOrigins[0] != "https://send.example" || cfg.PublicOrigins[1] != "http://localhost:8080" {
		t.Fatalf("origins not normalized: %v", cfg.PublicOrigins)
	}
	if !cfg.TrustProxy || cfg.MaxRooms != 12 || cfg.MaxConnections != 34 || !cfg.SecretFromEnv || len(cfg.SessionSecret) != 32 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if len(cfg.ICEServers) != 2 || cfg.PendingTTL != 30*time.Second || cfg.SessionTTL != time.Hour {
		t.Fatalf("unexpected ice/ttl: %+v", cfg)
	}
	if cfg.StatsFile != "/var/lib/p2ptransfer/stats" {
		t.Fatalf("stats file not trimmed: %q", cfg.StatsFile)
	}
	if cfg.PaddingMode != "strong" {
		t.Fatalf("padding mode = %q, want strong", cfg.PaddingMode)
	}
}

func TestPaddingModeValues(t *testing.T) {
	for _, mode := range []string{"disabled", "balanced", "strong"} {
		t.Run(mode, func(t *testing.T) {
			clearEnv(t)
			t.Setenv("P2PTRANSFER_PADDING_MODE", mode)
			cfg, err := LoadFromEnv()
			if err != nil {
				t.Fatal(err)
			}
			if cfg.PaddingMode != mode {
				t.Fatalf("padding mode = %q, want %q", cfg.PaddingMode, mode)
			}
		})
	}
}

func TestInvalidEnvironment(t *testing.T) {
	cases := []struct {
		name, key, val string
	}{
		{"bad origin scheme", "P2PTRANSFER_PUBLIC_ORIGINS", "ws://example.com"},
		{"origin path", "P2PTRANSFER_PUBLIC_ORIGINS", "https://example.com/app"},
		{"origin userinfo", "P2PTRANSFER_PUBLIC_ORIGINS", "https://u:p@example.com"},
		{"origin query", "P2PTRANSFER_PUBLIC_ORIGINS", "https://example.com?x=1"},
		{"short secret", "P2PTRANSFER_SESSION_SECRET", "AAAA"},
		{"padded secret", "P2PTRANSFER_SESSION_SECRET", strings.Repeat("A", 43) + "="},
		{"zero pending ttl", "P2PTRANSFER_PENDING_TTL", "0s"},
		{"negative ttl", "P2PTRANSFER_SESSION_TTL", "-1h"},
		{"bad duration", "P2PTRANSFER_PENDING_TTL", "soon"},
		{"bad bool", "P2PTRANSFER_TRUST_PROXY", "maybe"},
		{"bad max rooms", "P2PTRANSFER_MAX_ROOMS", "0"},
		{"bad max rooms text", "P2PTRANSFER_MAX_CONNECTIONS", "many"},
		{"only cert", "P2PTRANSFER_TLS_CERT", "/cert.pem"},
		{"ice not json", "P2PTRANSFER_ICE_SERVERS", "stun:example"},
		{"ice wrong type", "P2PTRANSFER_ICE_SERVERS", `{"urls":"stun:x"}`},
		{"ice unknown field", "P2PTRANSFER_ICE_SERVERS", `[{"urls":"stun:x","foo":1}]`},
		{"ice bad scheme", "P2PTRANSFER_ICE_SERVERS", `[{"urls":"http://example"}]`},
		{"ice bad url array", "P2PTRANSFER_ICE_SERVERS", `[{"urls":[1]}]`},
		{"ice trailing", "P2PTRANSFER_ICE_SERVERS", `[{"urls":"stun:x"}] []`},
		{"turn urls without secret", "P2PTRANSFER_TURN_URLS", "turn:turn.example:3478"},
		{"turn secret without urls", "P2PTRANSFER_TURN_SECRET", "0123456789abcdef"},
		{"bad padding mode", "P2PTRANSFER_PADDING_MODE", "off"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(tc.key, tc.val)
			if _, err := LoadFromEnv(); err == nil {
				t.Fatalf("expected error for %s=%q", tc.key, tc.val)
			}
		})
	}
}

func TestTurnRESTConfiguration(t *testing.T) {
	clearEnv(t)
	t.Setenv("P2PTRANSFER_TURN_URLS", "turn:turn.example:3478, turns:turn.example:5349")
	t.Setenv("P2PTRANSFER_TURN_SECRET", "0123456789abcdef-shared")
	t.Setenv("P2PTRANSFER_TURN_TTL", "15m")
	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.TurnURLs) != 2 || cfg.TurnSecret != "0123456789abcdef-shared" || cfg.TurnTTL != 15*time.Minute {
		t.Fatalf("unexpected turn config: %+v", cfg)
	}

	clearEnv(t)
	t.Setenv("P2PTRANSFER_TURN_URLS", "stun:example")
	t.Setenv("P2PTRANSFER_TURN_SECRET", "0123456789abcdef-shared")
	if _, err := LoadFromEnv(); err == nil {
		t.Fatal("non-turn URL accepted")
	}
	clearEnv(t)
	t.Setenv("P2PTRANSFER_TURN_URLS", "turn:turn.example")
	t.Setenv("P2PTRANSFER_TURN_SECRET", "short")
	if _, err := LoadFromEnv(); err == nil {
		t.Fatal("short TURN secret accepted")
	}
	clearEnv(t)
	t.Setenv("P2PTRANSFER_TURN_URLS", "turn:turn.example")
	t.Setenv("P2PTRANSFER_TURN_SECRET", "0123456789abcdef-shared")
	t.Setenv("P2PTRANSFER_TURN_TTL", "25h")
	if _, err := LoadFromEnv(); err == nil {
		t.Fatal("overlong TURN TTL accepted")
	}
}

func TestValidateICEServersBounds(t *testing.T) {
	if err := ValidateICEServers([]ICEServer{{URLs: "stun:example"}}); err != nil {
		t.Fatal(err)
	}
	if err := ValidateICEServers([]ICEServer{{URLs: ""}}); err == nil {
		t.Fatal("empty URL accepted")
	}
	if err := ValidateICEServers([]ICEServer{{URLs: "stun:"}}); err == nil {
		t.Fatal("empty host accepted")
	}
	long := strings.Repeat("a", 513)
	if err := ValidateICEServers([]ICEServer{{URLs: "stun:example", Username: long}}); err == nil {
		t.Fatal("overlong username accepted")
	}
	many := make([]any, 9)
	for i := range many {
		many[i] = "stun:example"
	}
	if err := ValidateICEServers([]ICEServer{{URLs: many}}); err == nil {
		t.Fatal("too many URLs accepted")
	}
}
