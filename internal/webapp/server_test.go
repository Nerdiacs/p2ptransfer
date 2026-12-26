package webapp

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"p2pft/internal/config"
	"p2pft/internal/signaling"
)

func newTestServer(t *testing.T, legalDir string) *httptest.Server {
	t.Helper()
	cfg := config.Config{
		SessionSecret: bytes.Repeat([]byte{1}, 32),
		PendingTTL:    2 * time.Minute,
		SessionTTL:    12 * time.Hour,
		LegalDir:      legalDir,
		ICEServers: []config.ICEServer{
			{URLs: []any{"stun:stun.example.test:3478"}},
			{URLs: "turn:turn.example.test:3478", Username: "u", Credential: "c"},
		},
		MaxRooms:       10,
		MaxConnections: 20,
	}
	hub := signaling.NewHub(cfg)
	srv, err := New(cfg, hub)
	if err != nil {
		hub.Close()
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		hub.Close()
	})
	return ts
}

func get(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	res, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res, string(body)
}

func TestSecurityHeadersAndRoutes(t *testing.T) {
	ts := newTestServer(t, "")
	for _, path := range []string{"/", "/send", "/t/AAAAAAAAAAAAAAAAAAAAAA", "/api/config"} {
		res, body := get(t, ts.URL+path)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d", path, res.StatusCode)
		}
		if body == "" {
			t.Fatalf("%s: empty body", path)
		}
		csp := res.Header.Get("Content-Security-Policy")
		for _, want := range []string{"default-src 'none'", "script-src 'self'", "connect-src 'self'", "worker-src 'self'", "frame-ancestors 'none'", "trusted-types p2pft-worker", "require-trusted-types-for 'script'"} {
			if !strings.Contains(csp, want) {
				t.Errorf("%s: CSP missing %q: %s", path, want, csp)
			}
		}
		if strings.Contains(csp, "unsafe-inline") || strings.Contains(csp, "unsafe-eval") || strings.Contains(csp, "http:") || strings.Contains(csp, "https:") {
			t.Errorf("%s: CSP too permissive: %s", path, csp)
		}
		if res.Header.Get("Referrer-Policy") != "no-referrer" || res.Header.Get("X-Content-Type-Options") != "nosniff" || res.Header.Get("X-Frame-Options") != "DENY" {
			t.Errorf("%s: missing baseline security headers", path)
		}
		if res.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s: cache-control %q", path, res.Header.Get("Cache-Control"))
		}
		if !strings.Contains(res.Header.Get("Permissions-Policy"), "camera=()") {
			t.Errorf("%s: permissions policy missing camera restriction", path)
		}
		if res.Header.Get("Strict-Transport-Security") != "" {
			t.Errorf("%s: HSTS set on plain HTTP", path)
		}
	}
	res, _ := get(t, ts.URL+"/")
	if !strings.Contains(res.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("landing content type: %q", res.Header.Get("Content-Type"))
	}
}

func TestHTMLUsesHashedAssetsAndNoInlineScripts(t *testing.T) {
	ts := newTestServer(t, "")
	for _, path := range []string{"/", "/send"} {
		_, body := get(t, ts.URL+path)
		if strings.Contains(body, "{{") || strings.Contains(body, "<script>") || strings.Contains(body, " style=") {
			t.Errorf("%s contains unreplaced placeholder or inline code", path)
		}
		if !strings.Contains(body, `<script type="module" src="/assets/`) {
			t.Errorf("%s missing module script tag", path)
		}
		if !strings.Contains(body, `<link rel="stylesheet" href="/assets/`) {
			t.Errorf("%s missing stylesheet link", path)
		}
		const sourceURL = `href="https://github.com/Nerdiacs/p2ptransfer"`
		if !strings.Contains(body, sourceURL) {
			t.Errorf("%s missing Source Code link", path)
		}
		cleaned := strings.ReplaceAll(body, sourceURL, "")
		if strings.Contains(cleaned, "http://") || strings.Contains(cleaned, "https://") {
			t.Errorf("%s references an unexpected external URL", path)
		}
	}
}

func TestAssetServingAndTraversal(t *testing.T) {
	ts := newTestServer(t, "")
	_, landing := get(t, ts.URL+"/")
	start := strings.Index(landing, `src="/assets/`)
	if start < 0 {
		t.Fatal("no asset URL found")
	}
	rest := landing[start+len(`src="`):]
	end := strings.Index(rest, `"`)
	assetPath := rest[:end]
	res, body := get(t, ts.URL+assetPath)
	if res.StatusCode != 200 || len(body) == 0 {
		t.Fatalf("asset %s failed: %d", assetPath, res.StatusCode)
	}
	if res.Header.Get("Content-Type") != "text/javascript; charset=utf-8" {
		t.Fatalf("unexpected JS content type: %q", res.Header.Get("Content-Type"))
	}
	if !strings.Contains(res.Header.Get("Cache-Control"), "immutable") {
		t.Fatalf("asset not immutable: %q", res.Header.Get("Cache-Control"))
	}
	for _, p := range []string{"/assets/missing.js", "/assets/../manifest.json", "/assets/APP.JS", "/assets/%2e%2e/x.js", "/nope", "/t/", "/t/a/b", "/t/" + strings.Repeat("A", 65)} {
		res, _ := get(t, ts.URL+p)
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("%s: expected 404, got %d", p, res.StatusCode)
		}
	}
}

func TestConfigEndpoint(t *testing.T) {
	ts := newTestServer(t, "")
	_, body := get(t, ts.URL+"/api/config")
	var cfg struct {
		ICEServers []struct {
			URLs       any    `json:"urls"`
			Username   string `json:"username"`
			Credential string `json:"credential"`
		} `json:"iceServers"`
		MaxClients int   `json:"maxClients"`
		PendingTTL int64 `json:"pendingTtl"`
		SessionTTL int64 `json:"sessionTtl"`
		Legal      struct {
			Privacy bool `json:"privacy"`
			Imprint bool `json:"imprint"`
		} `json:"legal"`
	}
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg.ICEServers) != 2 || cfg.MaxClients != config.MaxClientsPerRoom || cfg.PendingTTL != 120 || cfg.SessionTTL != 43200 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if cfg.Legal.Privacy || cfg.Legal.Imprint {
		t.Fatal("legal pages should be hidden when no files exist")
	}
}

func TestOptionalLegalPages(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Before files exist the routes are 404.
	ts := newTestServer(t, dir)
	if res, _ := get(t, ts.URL+"/privacy"); res.StatusCode != http.StatusNotFound {
		t.Fatalf("empty privacy expected 404, got %d", res.StatusCode)
	}
	write("privacy.en.txt", "Privacy <script>alert(1)</script> & data")
	write("privacy.de.txt", "Datenschutz auf Deutsch")
	write("imprint.de.txt", "Impressum nur Deutsch")
	ts2 := newTestServer(t, dir)

	_, cfgBody := get(t, ts2.URL+"/api/config")
	if !strings.Contains(cfgBody, `"privacy":true`) || !strings.Contains(cfgBody, `"imprint":true`) {
		t.Fatalf("legal flags not exposed: %s", cfgBody)
	}
	res, body := get(t, ts2.URL+"/privacy?lang=en")
	if res.StatusCode != 200 || !strings.Contains(body, "Privacy &lt;script&gt;alert(1)&lt;/script&gt; &amp; data") {
		t.Fatalf("privacy EN not escaped correctly: %s", body)
	}
	if strings.Contains(body, "<script>alert(1)</script>") {
		t.Fatal("legal HTML was not escaped")
	}
	_, body = get(t, ts2.URL+"/privacy?lang=de")
	if !strings.Contains(body, "Datenschutz auf Deutsch") || !strings.Contains(body, `lang="de"`) {
		t.Fatalf("privacy DE missing: %s", body)
	}
	// Missing language falls back to English.
	_, body = get(t, ts2.URL+"/privacy?lang=fr")
	if !strings.Contains(body, "Privacy &lt;script&gt;") {
		t.Fatalf("privacy fallback failed: %s", body)
	}
	// Imprint has only German; an English request falls back to it.
	_, body = get(t, ts2.URL+"/imprint?lang=en")
	if !strings.Contains(body, "Impressum nur Deutsch") || !strings.Contains(body, `lang="de"`) {
		t.Fatalf("imprint fallback failed: %s", body)
	}
	_, home := get(t, ts2.URL+"/")
	if strings.Contains(home, "Privacy &lt;script") {
		t.Fatal("legal text leaked into landing page")
	}
}

func TestEmptyLegalFilesAreIgnored(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "privacy.en.txt"), []byte("  \n\t"), 0o644); err != nil {
		t.Fatal(err)
	}
	ts := newTestServer(t, dir)
	if res, _ := get(t, ts.URL+"/privacy"); res.StatusCode != 404 {
		t.Fatalf("empty legal file should be hidden, got %d", res.StatusCode)
	}
	_, cfgBody := get(t, ts.URL+"/api/config")
	if !strings.Contains(cfgBody, `"legal":{"privacy":false,"imprint":false}`) {
		t.Fatalf("empty legal flags: %s", cfgBody)
	}
}

func TestInvalidLegalDirFailsStartup(t *testing.T) {
	cfg := config.Config{SessionSecret: bytes.Repeat([]byte{1}, 32), LegalDir: filepath.Join(t.TempDir(), "missing")}
	hub := signaling.NewHub(cfg)
	defer hub.Close()
	if _, err := New(cfg, hub); err == nil {
		t.Fatal("expected missing legal dir to fail")
	}
}

func TestMethodsAndHealth(t *testing.T) {
	ts := newTestServer(t, "")
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/send", strings.NewReader("x"))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusMethodNotAllowed || res.Header.Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST /send: %d allow=%q", res.StatusCode, res.Header.Get("Allow"))
	}
	_, body := get(t, ts.URL+"/healthz")
	if body != `{"ok":true}` {
		t.Fatalf("health body %q", body)
	}
	// WebSocket endpoint enforces Origin before upgrading.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/ws", nil)
	req.Header.Set("Origin", "https://evil.example")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin WS expected 403, got %d", res.StatusCode)
	}
}

func TestTurnRESTCredentialsAreShortLived(t *testing.T) {
	cfg := config.Config{
		SessionSecret: bytes.Repeat([]byte{2}, 32),
		PendingTTL:    2 * time.Minute, SessionTTL: 12 * time.Hour,
		ICEServers: []config.ICEServer{{URLs: "stun:stun.example.test:3478"}},
		TurnURLs:   []string{"turn:turn.example.test:3478", "turns:turn.example.test:5349"},
		TurnSecret: "turn-shared-secret-value",
		TurnTTL:    20 * time.Minute,
	}
	hub := signaling.NewHub(cfg)
	srv, err := New(cfg, hub)
	if err != nil {
		t.Fatal(err)
	}
	body, err := srv.apiConfigBytes()
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		ICEServers []struct {
			URLs       any    `json:"urls"`
			Username   string `json:"username"`
			Credential string `json:"credential"`
		} `json:"iceServers"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.ICEServers) != 2 {
		t.Fatalf("expected static STUN + generated TURN, got %d", len(parsed.ICEServers))
	}
	turn := parsed.ICEServers[1]
	if turn.Username == "" || turn.Credential == "" {
		t.Fatalf("missing generated TURN credentials: %+v", turn)
	}
	var expiry int64
	if _, err := fmt.Sscanf(turn.Username, "%d:p2pft", &expiry); err != nil {
		t.Fatalf("unexpected TURN username %q: %v", turn.Username, err)
	}
	now := time.Now().Add(20 * time.Minute).Unix()
	if expiry < now-5 || expiry > now+5 {
		t.Fatalf("TURN expiry %d not ~20m from now (%d)", expiry, now)
	}
	mac := hmac.New(sha1.New, []byte(cfg.TurnSecret))
	mac.Write([]byte(turn.Username))
	want := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if turn.Credential != want {
		t.Fatalf("TURN credential mismatch: got %q want %q", turn.Credential, want)
	}
	if strings.Contains(string(body), cfg.TurnSecret) || strings.Contains(string(body), string(cfg.SessionSecret)) {
		t.Fatal("config leaked a long-term secret")
	}
	urls, ok := turn.URLs.([]any)
	if !ok || len(urls) != 2 {
		t.Fatalf("TURN urls not an array: %#v", turn.URLs)
	}
	hub.Close()
}
