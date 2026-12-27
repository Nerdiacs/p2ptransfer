package webapp

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"p2ptransfer/internal/config"
	"p2ptransfer/internal/signaling"
	"p2ptransfer/internal/stats"
)

func newTestServer(t *testing.T, legalDir string) *httptest.Server {
	t.Helper()
	cfg := config.Config{
		SessionSecret:  bytes.Repeat([]byte{1}, 32),
		PendingTTL:     2 * time.Minute,
		SessionTTL:     12 * time.Hour,
		LegalDir:       legalDir,
		STUNURL:        "stun:stun.example.test:3478",
		MaxRooms:       10,
		MaxConnections: 20,
	}
	hub := signaling.NewHub(cfg, nil)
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
	t.Parallel()
	ts := newTestServer(t, "")
	for _, path := range []string{"/", "/send", "/receive/AAAAAAAAAAAAAAAAAAAAAA", "/api/config", "/api/stats"} {
		res, body := get(t, ts.URL+path)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d", path, res.StatusCode)
		}
		if body == "" {
			t.Fatalf("%s: empty body", path)
		}
		csp := res.Header.Get("Content-Security-Policy")
		for _, want := range []string{"default-src 'none'", "script-src 'self'", "manifest-src 'self'", "connect-src 'self'", "worker-src 'self'", "frame-src 'self'", "frame-ancestors 'none'", "trusted-types p2ptransfer-worker", "require-trusted-types-for 'script'"} {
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

func TestPreviewRunnerIsFramedWithNarrowCSP(t *testing.T) {
	t.Parallel()
	ts := newTestServer(t, "")
	res, body := get(t, ts.URL+"/preview")
	if res.StatusCode != http.StatusOK {
		t.Fatalf("preview status %d", res.StatusCode)
	}
	if !strings.Contains(body, `<script defer src="/assets/`) || !strings.Contains(body, `<link rel="stylesheet" href="/assets/`) {
		t.Fatalf("preview missing hashed assets: %s", body)
	}
	if strings.Contains(body, "{{") || strings.Contains(body, "<script>") {
		t.Fatalf("preview contains placeholder or inline script")
	}
	csp := res.Header.Get("Content-Security-Policy")
	origin := strings.TrimPrefix(ts.URL, "http://")
	for _, want := range []string{
		"default-src 'none'", "script-src 'self' http://" + origin + " https://" + origin,
		"style-src 'self' http://" + origin + " https://" + origin,
		"img-src blob:", "media-src blob:", "connect-src 'none'", "frame-src 'none'",
		"object-src 'none'", "frame-ancestors 'self' http://" + origin + " https://" + origin,
		"require-trusted-types-for 'script'",
	} {
		if !strings.Contains(csp, want) {
			t.Errorf("preview CSP missing %q: %s", want, csp)
		}
	}
	for _, bad := range []string{"unsafe-inline", "unsafe-eval", "*", "data:", "http:;", "https:;"} {
		if strings.Contains(csp, bad) {
			t.Errorf("preview CSP too permissive (%q): %s", bad, csp)
		}
	}
	if res.Header.Get("X-Frame-Options") != "SAMEORIGIN" {
		t.Errorf("preview X-Frame-Options = %q", res.Header.Get("X-Frame-Options"))
	}
	if res.Header.Get("Cache-Control") != "no-store" {
		t.Errorf("preview cache-control = %q", res.Header.Get("Cache-Control"))
	}
	for _, re := range []*regexp.Regexp{
		regexp.MustCompile(`href="(/assets/[^"]+\.css)"`),
		regexp.MustCompile(`src="(/assets/[^"]+\.js)"`),
	} {
		match := re.FindStringSubmatch(body)
		if len(match) != 2 {
			t.Fatalf("preview asset not found for %s", re)
		}
		assetRes, assetBody := get(t, ts.URL+match[1])
		if assetRes.StatusCode != http.StatusOK || assetBody == "" {
			t.Errorf("preview asset %s failed: %d", match[1], assetRes.StatusCode)
		}
		if got := assetRes.Header.Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
			t.Errorf("preview asset %s CORP = %q, want cross-origin", match[1], got)
		}
	}
	// The main app remains non-frameable and keeps its stricter framing policy.
	mainRes, _ := get(t, ts.URL+"/send")
	if mainRes.Header.Get("X-Frame-Options") != "DENY" {
		t.Errorf("app X-Frame-Options = %q", mainRes.Header.Get("X-Frame-Options"))
	}
}

func TestPreviewCSPRejectsHostInjection(t *testing.T) {
	t.Parallel()
	for _, host := range []string{"", "bad host", "evil.test; script-src *", "evil.test/path", "user@evil.test", "evil.test\"", "evil.test\\x"} {
		if validCSPHost(host) {
			t.Errorf("host %q accepted", host)
		}
	}
	for _, host := range []string{"localhost", "127.0.0.1:8080", "[::1]:8443", "example.test"} {
		if !validCSPHost(host) {
			t.Errorf("host %q rejected", host)
		}
	}
	csp := previewCSP("localhost:8080", []string{"https://app.example", "https://bad.example; script-src *"})
	if !strings.Contains(csp, "https://app.example") || strings.Contains(csp, "bad.example") {
		t.Errorf("public origin filtering failed: %s", csp)
	}
}

func TestHTMLUsesHashedAssetsAndNoInlineScripts(t *testing.T) {
	t.Parallel()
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
		for _, want := range []string{
			`<link rel="manifest" href="/assets/`,
			`<link rel="icon" type="image/x-icon" href="/assets/`,
			`<link rel="apple-touch-icon" href="/assets/`,
			`<meta name="apple-mobile-web-app-capable" content="yes">`,
		} {
			if !strings.Contains(body, want) {
				t.Errorf("%s missing %s", path, want)
			}
		}
		hasHint := strings.Contains(body, `id="install-hint"`)
		if path == "/" && !hasHint {
			t.Error("landing page missing install hint")
		}
		if path != "/" && hasHint {
			t.Errorf("%s must not contain the landing-page install hint", path)
		}
		const sourceURL = `href="https://github.com/Nerdiacs/p2ptransfer"`
		if !strings.Contains(body, sourceURL) {
			t.Errorf("%s missing Source Code link", path)
		}
		noteAt := strings.Index(body, `class="footer-note"`)
		sourceAt := strings.Index(body, `class="footer-source-wrap"`)
		legalAt := strings.Index(body, `class="footer-links"`)
		if noteAt < 0 || sourceAt <= noteAt || legalAt <= sourceAt {
			t.Errorf("%s footer order changed: note=%d source=%d legal=%d", path, noteAt, sourceAt, legalAt)
		}
		if strings.Contains(body, "Legal information is provided") {
			t.Errorf("%s contains removed footer legal fallback", path)
		}
		if !strings.Contains(body, `data-i18n="footer.note"`) || !strings.Contains(body, `Open protocol. No tracking. Browser-native cryptography.`) {
			t.Errorf("%s missing shared footer tagline", path)
		}
		cleaned := strings.ReplaceAll(body, sourceURL, "")
		if strings.Contains(cleaned, "http://") || strings.Contains(cleaned, "https://") {
			t.Errorf("%s references an unexpected external URL", path)
		}
	}
}

func brandLogoSrc(t *testing.T, body string) string {
	t.Helper()
	re := regexp.MustCompile(`<img class="brand-logo" src="([^"]+)"`)
	match := re.FindStringSubmatch(body)
	if len(match) != 2 {
		t.Fatalf("no brand logo img found")
	}
	return match[1]
}

func scriptSrc(t *testing.T, body string) string {
	t.Helper()
	re := regexp.MustCompile(`<script[^>]*src="([^"]+)"`)
	match := re.FindStringSubmatch(body)
	if len(match) != 2 {
		t.Fatalf("no script src found")
	}
	return match[1]
}

func linkHref(t *testing.T, body, rel string) string {
	t.Helper()
	re := regexp.MustCompile(`<link rel="` + regexp.QuoteMeta(rel) + `"[^>]*href="([^"]+)"`)
	match := re.FindStringSubmatch(body)
	if len(match) != 2 {
		t.Fatalf("no link rel=%q found", rel)
	}
	return match[1]
}

func TestPWAManifestAndIcons(t *testing.T) {
	t.Parallel()
	ts := newTestServer(t, "")
	_, landing := get(t, ts.URL+"/")
	for _, rel := range []string{"manifest", "icon", "apple-touch-icon"} {
		if href := linkHref(t, landing, rel); !strings.HasPrefix(href, "/assets/") {
			t.Errorf("%s link = %q, want a hashed asset URL", rel, href)
		}
	}

	manifestPath := linkHref(t, landing, "manifest")
	res, body := get(t, ts.URL+manifestPath)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("manifest status = %d", res.StatusCode)
	}
	if res.Header.Get("Content-Type") != "application/manifest+json; charset=utf-8" {
		t.Fatalf("manifest content type = %q", res.Header.Get("Content-Type"))
	}
	if !strings.Contains(res.Header.Get("Cache-Control"), "immutable") {
		t.Fatalf("manifest is not immutable: %q", res.Header.Get("Cache-Control"))
	}
	if strings.Contains(body, "{{") {
		t.Fatal("manifest contains an unresolved placeholder")
	}
	var manifest struct {
		ID              string `json:"id"`
		Name            string `json:"name"`
		ShortName       string `json:"short_name"`
		StartURL        string `json:"start_url"`
		Scope           string `json:"scope"`
		Display         string `json:"display"`
		BackgroundColor string `json:"background_color"`
		ThemeColor      string `json:"theme_color"`
		Icons           []struct {
			Src     string `json:"src"`
			Sizes   string `json:"sizes"`
			Type    string `json:"type"`
			Purpose string `json:"purpose"`
		} `json:"icons"`
	}
	if err := json.Unmarshal([]byte(body), &manifest); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if manifest.ID != "/" || manifest.StartURL != "/" || manifest.Scope != "/" ||
		manifest.Name != "P2PTransfer" || manifest.ShortName != "P2PTransfer" || manifest.Display != "standalone" ||
		manifest.BackgroundColor != "#080c14" || manifest.ThemeColor != "#080c14" {
		t.Fatalf("unexpected manifest metadata: %+v", manifest)
	}
	iconKinds := make(map[string]bool)
	for _, icon := range manifest.Icons {
		iconKinds[icon.Sizes+" "+icon.Purpose] = true
		if icon.Type != "image/png" || !strings.HasPrefix(icon.Src, "/assets/") || strings.Contains(icon.Src, "{{") {
			t.Errorf("invalid manifest icon: %+v", icon)
			continue
		}
		iconRes, iconBody := get(t, ts.URL+icon.Src)
		if iconRes.StatusCode != http.StatusOK || iconRes.Header.Get("Content-Type") != "image/png" {
			t.Errorf("icon %s: status %d, type %q", icon.Src, iconRes.StatusCode, iconRes.Header.Get("Content-Type"))
		}
		if !bytes.HasPrefix([]byte(iconBody), []byte("\x89PNG\r\n\x1a\n")) {
			t.Errorf("icon %s is not PNG", icon.Src)
		}
		if !strings.Contains(iconRes.Header.Get("Cache-Control"), "immutable") {
			t.Errorf("icon %s is not immutable", icon.Src)
		}
	}
	for _, want := range []string{"192x192 any", "512x512 any", "192x192 maskable", "512x512 maskable"} {
		if !iconKinds[want] {
			t.Errorf("manifest missing icon kind %q", want)
		}
	}

	for _, tc := range []struct{ rel, contentType, magic string }{
		{"icon", "image/x-icon", "\x00\x00\x01\x00"},
		{"apple-touch-icon", "image/png", "\x89PNG\r\n\x1a\n"},
	} {
		path := linkHref(t, landing, tc.rel)
		assetRes, assetBody := get(t, ts.URL+path)
		if assetRes.StatusCode != http.StatusOK || assetRes.Header.Get("Content-Type") != tc.contentType {
			t.Errorf("%s: status %d, type %q", tc.rel, assetRes.StatusCode, assetRes.Header.Get("Content-Type"))
		}
		if !bytes.HasPrefix([]byte(assetBody), []byte(tc.magic)) {
			t.Errorf("%s has unexpected file signature", tc.rel)
		}
	}
}

func TestBrandLogoInPageHeaders(t *testing.T) {
	t.Parallel()
	ts := newTestServer(t, "")
	for _, path := range []string{"/", "/send"} {
		res, body := get(t, ts.URL+path)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s status = %d", path, res.StatusCode)
		}
		logoPath := brandLogoSrc(t, body)
		if !regexp.MustCompile(`^/assets/icon-192\.[0-9a-f]{12}\.png$`).MatchString(logoPath) {
			t.Fatalf("%s brand logo = %q, want hashed icon-192", path, logoPath)
		}
		logoRes, logoBody := get(t, ts.URL+logoPath)
		if logoRes.StatusCode != http.StatusOK || logoRes.Header.Get("Content-Type") != "image/png" {
			t.Fatalf("%s brand logo: status %d, type %q", path, logoRes.StatusCode, logoRes.Header.Get("Content-Type"))
		}
		if !bytes.HasPrefix([]byte(logoBody), []byte("\x89PNG\r\n\x1a\n")) {
			t.Fatalf("%s brand logo is not PNG", path)
		}
	}
}

func TestAssetServingAndTraversal(t *testing.T) {
	t.Parallel()
	ts := newTestServer(t, "")
	_, landing := get(t, ts.URL+"/")
	assetPath := scriptSrc(t, landing)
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
	if got := res.Header.Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
		t.Fatalf("main asset CORP = %q, want same-origin", got)
	}
	for _, p := range []string{"/assets/missing.js", "/assets/../manifest.json", "/assets/APP.JS", "/assets/%2e%2e/x.js", "/nope", "/receive/", "/receive/a/b", "/receive/" + strings.Repeat("A", 65), "/t/", "/t/AAAAAAAAAAAAAAAAAAAAAA", "/t/a/b", "/t/" + strings.Repeat("A", 65)} {
		res, _ := get(t, ts.URL+p)
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("%s: expected 404, got %d", p, res.StatusCode)
		}
	}
}

func TestConfigEndpoint(t *testing.T) {
	t.Parallel()
	ts := newTestServer(t, "")
	_, body := get(t, ts.URL+"/api/config")
	var cfg struct {
		ICEServers []struct {
			URLs any `json:"urls"`
		} `json:"iceServers"`
		MaxClients  int    `json:"maxClients"`
		PendingTTL  int64  `json:"pendingTtl"`
		SessionTTL  int64  `json:"sessionTtl"`
		PaddingMode string `json:"paddingMode"`
		Legal       struct {
			Privacy bool `json:"privacy"`
			Imprint bool `json:"imprint"`
		} `json:"legal"`
		Stats bool `json:"stats"`
	}
	if err := json.Unmarshal([]byte(body), &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg.ICEServers) != 1 || cfg.ICEServers[0].URLs != "stun:stun.example.test:3478" || cfg.MaxClients != config.MaxClientsPerRoom || cfg.PendingTTL != 120 || cfg.SessionTTL != 43200 || cfg.PaddingMode != config.PaddingModeDefault {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if cfg.Legal.Privacy || cfg.Legal.Imprint {
		t.Fatal("legal pages should be hidden when no files exist")
	}
	if cfg.Stats {
		t.Fatal("stats should be disabled without P2PTRANSFER_STATS_FILE")
	}
}

func TestConfigEndpointWithoutSTUN(t *testing.T) {
	t.Parallel()
	cfg := config.Config{
		SessionSecret:  bytes.Repeat([]byte{1}, 32),
		PendingTTL:     2 * time.Minute,
		SessionTTL:     12 * time.Hour,
		MaxRooms:       10,
		MaxConnections: 20,
	}
	hub := signaling.NewHub(cfg, nil)
	defer hub.Close()
	srv, err := New(cfg, hub)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	_, body := get(t, ts.URL+"/api/config")
	var parsed struct {
		ICEServers []struct {
			URLs any `json:"urls"`
		} `json:"iceServers"`
	}
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.ICEServers == nil || len(parsed.ICEServers) != 0 {
		t.Fatalf("expected an empty ICE server array, got %#v", parsed.ICEServers)
	}
}

func TestNewRejectsInvalidSTUNURL(t *testing.T) {
	t.Parallel()
	cfg := config.Config{
		SessionSecret: bytes.Repeat([]byte{1}, 32),
		STUNURL:       "turn:turn.example:3478",
	}
	hub := signaling.NewHub(cfg, nil)
	defer hub.Close()
	if _, err := New(cfg, hub); err == nil {
		t.Fatal("invalid STUN URL accepted")
	}
}

func TestPaddingModeOrDefault(t *testing.T) {
	t.Parallel()
	if got := paddingModeOrDefault(""); got != config.PaddingModeDefault {
		t.Fatalf("empty padding mode = %q, want %q", got, config.PaddingModeDefault)
	}
	for _, mode := range []string{"disabled", "balanced", "strong"} {
		if got := paddingModeOrDefault(mode); got != mode {
			t.Fatalf("padding mode = %q, want %q", got, mode)
		}
	}
}

func TestOptionalLegalPages(t *testing.T) {
	t.Parallel()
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
	for _, want := range []string{
		`<footer class="site-footer legal-footer">`,
		`Open protocol. No tracking. Browser-native cryptography.`,
		`<a class="footer-link footer-source" href="https://github.com/Nerdiacs/p2ptransfer" target="_blank" rel="noopener noreferrer">Source Code</a>.`,
		`<a class="footer-link" href="/privacy?lang=en">Privacy</a>`,
		`<a class="footer-link" href="/imprint?lang=en">Imprint</a>`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("privacy EN footer missing %s", want)
		}
	}
	_, body = get(t, ts2.URL+"/privacy?lang=de")
	if !strings.Contains(body, "Datenschutz auf Deutsch") || !strings.Contains(body, `lang="de"`) {
		t.Fatalf("privacy DE missing: %s", body)
	}
	for _, want := range []string{
		`Offenes Protokoll. Kein Tracking. Kryptografie direkt aus dem Browser.`,
		`>Quellcode</a>.`,
		`href="/privacy?lang=de">Datenschutz</a>`,
		`href="/imprint?lang=de">Impressum</a>`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("privacy DE footer missing %s", want)
		}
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
	if !strings.Contains(body, `Offenes Protokoll. Kein Tracking.`) {
		t.Fatalf("imprint fallback footer did not use served language: %s", body)
	}
	_, home := get(t, ts2.URL+"/")
	if strings.Contains(home, "Privacy &lt;script") {
		t.Fatal("legal text leaked into landing page")
	}
}

func TestEmptyLegalFilesAreIgnored(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
	cfg := config.Config{SessionSecret: bytes.Repeat([]byte{1}, 32), LegalDir: filepath.Join(t.TempDir(), "missing")}
	hub := signaling.NewHub(cfg, nil)
	defer hub.Close()
	if _, err := New(cfg, hub); err == nil {
		t.Fatal("expected missing legal dir to fail")
	}
}

func TestMethodsAndHealth(t *testing.T) {
	t.Parallel()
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

func TestStatsEndpoint(t *testing.T) {
	t.Parallel()
	// Disabled by default: no counts are exposed.
	ts := newTestServer(t, "")
	_, body := get(t, ts.URL+"/api/stats")
	if body != `{"enabled":false}` {
		t.Fatalf("disabled stats body = %s", body)
	}

	cfg := config.Config{
		SessionSecret:  bytes.Repeat([]byte{2}, 32),
		PendingTTL:     2 * time.Minute,
		SessionTTL:     12 * time.Hour,
		MaxRooms:       10,
		MaxConnections: 20,
	}
	store, err := stats.Open(filepath.Join(t.TempDir(), "stats"))
	if err != nil {
		t.Fatal(err)
	}
	hub := signaling.NewHub(cfg, store)
	srv, err := New(cfg, hub)
	if err != nil {
		hub.Close()
		t.Fatal(err)
	}
	ts2 := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts2.Close()
		hub.Close()
	})
	_, body = get(t, ts2.URL+"/api/stats")
	if body != `{"enabled":true,"completedTransfers":"0","activeSessions":"0"}` {
		t.Fatalf("initial stats body = %s", body)
	}
	_, cfgBody := get(t, ts2.URL+"/api/config")
	if !strings.Contains(cfgBody, `"stats":true`) {
		t.Fatalf("config did not expose stats enablement: %s", cfgBody)
	}
	if err := store.Increment(); err != nil {
		t.Fatal(err)
	}
	if err := store.Increment(); err != nil {
		t.Fatal(err)
	}
	_, body = get(t, ts2.URL+"/api/stats")
	if body != `{"enabled":true,"completedTransfers":"2","activeSessions":"0"}` {
		t.Fatalf("updated stats body = %s", body)
	}
}
