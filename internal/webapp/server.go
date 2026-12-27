// Package webapp serves the embedded frontend, configuration, and optional legal pages.
package webapp

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html/template"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"p2ptransfer"
	"p2ptransfer/internal/approute"
	"p2ptransfer/internal/config"
	"p2ptransfer/internal/signaling"
)

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; connect-src 'self'; worker-src 'self'; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; require-trusted-types-for 'script'; trusted-types p2ptransfer-worker"

// The isolated preview runner is framed only by this same origin. Its sandbox
// attribute gives it an opaque origin, so 'self' is not sufficient for its own
// script/style. The response adds the validated request origin explicitly;
// the runner may additionally decode blob image/media only.
func previewCSP(host string, publicOrigins []string) string {
	sources := []string{"'self'"}
	seen := map[string]bool{"'self'": true}
	add := func(source string) {
		if !seen[source] {
			seen[source] = true
			sources = append(sources, source)
		}
	}
	if validCSPHost(host) {
		add("http://" + host)
		add("https://" + host)
	}
	for _, origin := range publicOrigins {
		if validCSPOrigin(origin) {
			add(origin)
		}
	}
	list := strings.Join(sources, " ")
	return "default-src 'none'; script-src " + list + "; style-src " + list +
		"; img-src blob:; media-src blob:; connect-src 'none'; frame-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors " + list +
		"; object-src 'none'; require-trusted-types-for 'script'; trusted-types p2ptransfer-worker"
}

func validCSPOrigin(origin string) bool {
	for _, scheme := range []string{"http://", "https://"} {
		if rest, ok := strings.CutPrefix(origin, scheme); ok {
			return validCSPHost(rest)
		}
	}
	return false
}

func validCSPHost(host string) bool {
	if host == "" || len(host) > 255 {
		return false
	}
	for _, r := range host {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '-' || r == ':' || r == '[' || r == ']' {
			continue
		}
		return false
	}
	return true
}

// Server is the HTTP application. All static content is immutable and embedded.
type Server struct {
	cfg        config.Config
	hub        *signaling.Hub
	landing    []byte
	app        []byte
	preview    []byte
	previewJS  string
	previewCSS string
	cssPath    string
	assets     map[string]asset
	legal      map[string]map[string]string // page -> lang -> text
}

type asset struct {
	data        []byte
	contentType string
}

type legalPageData struct {
	Title string
	Lang  string
	CSS   string
	Body  string
	Back  string
}

// New loads embedded assets and optional legal text files.
func New(cfg config.Config, hub *signaling.Hub) (*Server, error) {
	s := &Server{cfg: cfg, hub: hub, assets: make(map[string]asset), legal: make(map[string]map[string]string)}

	manifestRaw, err := fs.ReadFile(p2ptransfer.Web, "manifest.json")
	if err != nil {
		return nil, fmt.Errorf("read embedded manifest: %w", err)
	}
	var manifest map[string]string
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		return nil, fmt.Errorf("parse embedded manifest: %w", err)
	}
	s.cssPath = manifest["css"]
	if !validAssetPath(s.cssPath) {
		return nil, fmt.Errorf("invalid css asset path")
	}
	s.previewJS = manifest["preview"]
	s.previewCSS = manifest["previewCss"]
	if !validAssetPath(s.previewJS) || !validAssetPath(s.previewCSS) {
		return nil, fmt.Errorf("invalid preview asset path")
	}
	if s.landing, err = fs.ReadFile(p2ptransfer.Web, "index.html"); err != nil {
		return nil, err
	}
	if s.app, err = fs.ReadFile(p2ptransfer.Web, "app.html"); err != nil {
		return nil, err
	}
	if s.preview, err = fs.ReadFile(p2ptransfer.Web, "preview.html"); err != nil {
		return nil, err
	}

	entries, err := fs.ReadDir(p2ptransfer.Web, "assets")
	if err != nil {
		return nil, fmt.Errorf("read embedded assets: %w", err)
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		path := "/assets/" + name
		if !validAssetPath(path) {
			return nil, fmt.Errorf("invalid embedded asset name %q", name)
		}
		data, err := fs.ReadFile(p2ptransfer.Web, "assets/"+name)
		if err != nil {
			return nil, err
		}
		ct := mime.TypeByExtension(filepath.Ext(name))
		switch {
		case strings.HasSuffix(name, ".js"):
			ct = "text/javascript; charset=utf-8"
		case strings.HasSuffix(name, ".css"):
			ct = "text/css; charset=utf-8"
		case strings.HasSuffix(name, ".png"):
			ct = "image/png"
		case strings.HasSuffix(name, ".ico"):
			ct = "image/x-icon"
		case strings.HasSuffix(name, ".webmanifest"):
			ct = "application/manifest+json; charset=utf-8"
		default:
			if ct == "" {
				ct = "application/octet-stream"
			}
		}
		s.assets[path] = asset{data: data, contentType: ct}
	}

	if err := s.loadLegal(cfg.LegalDir); err != nil {
		return nil, err
	}
	return s, nil
}

func validAssetPath(p string) bool {
	if !strings.HasPrefix(p, "/assets/") || strings.Contains(p, "..") || strings.ContainsAny(p, "?#\\") || len(p) > 128 {
		return false
	}
	rest := strings.TrimPrefix(p, "/assets/")
	for _, r := range rest {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '-') {
			return false
		}
	}
	for _, ext := range []string{".js", ".css", ".png", ".ico", ".webmanifest"} {
		if strings.HasSuffix(rest, ext) {
			return true
		}
	}
	return false
}

func (s *Server) loadLegal(dir string) error {
	if dir == "" {
		return nil
	}
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return fmt.Errorf("legal directory is not readable: %s", dir)
	}
	for _, page := range []string{"privacy", "imprint"} {
		for _, lang := range []string{"en", "de"} {
			path := filepath.Join(dir, page+"."+lang+".txt")
			data, err := os.ReadFile(path)
			if err != nil {
				if os.IsNotExist(err) {
					continue
				}
				return fmt.Errorf("read legal page %s: %w", filepath.Base(path), err)
			}
			text := strings.TrimSpace(string(data))
			if text == "" {
				continue
			}
			if len(text) > 128*1024 {
				return fmt.Errorf("legal page %s is too large", filepath.Base(path))
			}
			if s.legal[page] == nil {
				s.legal[page] = make(map[string]string)
			}
			s.legal[page][lang] = text
		}
	}
	return nil
}

type apiLegalFlags struct {
	Privacy bool `json:"privacy"`
	Imprint bool `json:"imprint"`
}

// apiConfigBytes builds the public browser config. When TURN REST credentials
// are configured, a short-lived username/credential pair is generated per
// request so long-term TURN secrets never reach the browser.
func (s *Server) apiConfigBytes() ([]byte, error) {
	ice := append([]config.ICEServer(nil), s.cfg.ICEServers...)
	if len(s.cfg.TurnURLs) > 0 && s.cfg.TurnSecret != "" {
		username := fmt.Sprintf("%d:p2ptransfer", time.Now().Add(s.cfg.TurnTTL).Unix())
		mac := hmac.New(sha1.New, []byte(s.cfg.TurnSecret))
		_, _ = mac.Write([]byte(username))
		credential := base64.StdEncoding.EncodeToString(mac.Sum(nil))
		ice = append(ice, config.ICEServer{URLs: append([]string(nil), s.cfg.TurnURLs...), Username: username, Credential: credential})
	}
	api := struct {
		ICEServers  []config.ICEServer `json:"iceServers"`
		MaxClients  int                `json:"maxClients"`
		PendingTTL  int64              `json:"pendingTtl"`
		SessionTTL  int64              `json:"sessionTtl"`
		PaddingMode string             `json:"paddingMode"`
		Legal       apiLegalFlags      `json:"legal"`
		Stats       bool               `json:"stats"`
	}{
		ICEServers:  ice,
		MaxClients:  config.MaxClientsPerRoom,
		PendingTTL:  int64(s.cfg.PendingTTL.Seconds()),
		SessionTTL:  int64(s.cfg.SessionTTL.Seconds()),
		PaddingMode: paddingModeOrDefault(s.cfg.PaddingMode),
		Legal: apiLegalFlags{
			Privacy: len(s.legal["privacy"]) > 0,
			Imprint: len(s.legal["imprint"]) > 0,
		},
		Stats: s.hub.StatsEnabled(),
	}
	return json.Marshal(api)
}

func paddingModeOrDefault(mode string) string {
	if mode == "" {
		return config.PaddingModeDefault
	}
	return mode
}

type apiStats struct {
	Enabled            bool   `json:"enabled"`
	CompletedTransfers string `json:"completedTransfers,omitempty"`
	ActiveSessions     string `json:"activeSessions,omitempty"`
}

// apiStatsBytes exposes only aggregate counters. Numbers are decimal strings
// so values above JavaScript's safe integer range survive JSON transport.
func (s *Server) apiStatsBytes() ([]byte, error) {
	if !s.hub.StatsEnabled() {
		return json.Marshal(apiStats{Enabled: false})
	}
	completed, active := s.hub.Stats()
	return json.Marshal(apiStats{
		Enabled:            true,
		CompletedTransfers: strconv.FormatUint(completed, 10),
		ActiveSessions:     strconv.Itoa(active),
	})
}

// Handler returns the fully wrapped HTTP handler.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.securityHeaders(w, r)
		s.route(w, r)
	})
}

func (s *Server) securityHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Security-Policy", csp)
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Permissions-Policy", "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()")
	h.Set("Cache-Control", "no-store")
	if r.TLS != nil {
		h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
}

func (s *Server) route(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	switch {
	case r.URL.Path == "/ws":
		s.hub.HandleWS(w, r)
	case r.URL.Path == "/healthz":
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	case r.URL.Path == "/api/config":
		body, err := s.apiConfigBytes()
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(body)
	case r.URL.Path == "/api/stats":
		body, err := s.apiStatsBytes()
		if err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(body)
	case r.URL.Path == "/":
		s.writeHTML(w, r, s.landing)
	case r.URL.Path == "/send":
		s.writeHTML(w, r, s.app)
	case r.URL.Path == "/preview":
		w.Header().Set("Content-Security-Policy", previewCSP(r.Host, s.cfg.PublicOrigins))
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		s.writeHTML(w, r, s.preview)
	case strings.HasPrefix(r.URL.Path, approute.ReceivePrefix):
		if _, ok := approute.ReceiverRoom(r.URL.Path); !ok {
			http.NotFound(w, r)
			return
		}
		s.writeHTML(w, r, s.app)
	case strings.HasPrefix(r.URL.Path, "/assets/"):
		a, ok := s.assets[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", a.contentType)
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		if r.URL.Path == s.previewJS || r.URL.Path == s.previewCSS {
			// The sandboxed preview runner has an opaque origin, so its own
			// public hashed script/style would otherwise be rejected by the
			// default same-origin CORP policy. Nothing user-specific is here.
			w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
		}
		http.ServeContent(w, r, r.URL.Path, time.Time{}, bytes.NewReader(a.data))
	case r.URL.Path == "/privacy" || r.URL.Path == "/imprint":
		s.serveLegal(w, r, strings.TrimPrefix(r.URL.Path, "/"))
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) writeHTML(w http.ResponseWriter, r *http.Request, body []byte) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func (s *Server) serveLegal(w http.ResponseWriter, r *http.Request, page string) {
	pages := s.legal[page]
	lang := r.URL.Query().Get("lang")
	if lang != "de" && lang != "en" {
		lang = "en"
	}
	text := pages[lang]
	if text == "" {
		text = pages["en"]
	}
	if text == "" {
		text = pages["de"]
		lang = "de"
	}
	if text == "" {
		http.NotFound(w, r)
		return
	}
	titles := map[string]map[string]string{
		"privacy": {"en": "Privacy", "de": "Datenschutz"},
		"imprint": {"en": "Imprint", "de": "Impressum"},
	}
	data := legalPageData{
		Title: titles[page][lang],
		Lang:  lang,
		CSS:   s.cssPath,
		Body:  text,
		Back:  map[string]string{"en": "Back", "de": "Zurück"}[lang],
	}
	var buf bytes.Buffer
	if err := legalTemplate.Execute(&buf, data); err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(buf.Bytes())
	}
}

var legalTemplate = template.Must(template.New("legal-page").Parse(`<!doctype html>
<html lang="{{.Lang}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>{{.Title}} · P2PTransfer</title>
<link rel="stylesheet" href="{{.CSS}}">
</head>
<body class="page-legal">
<canvas id="bg" aria-hidden="true"></canvas>
<main class="legal xp-window">
<p><a class="back-link" href="/?lang={{.Lang}}">← {{.Back}}</a></p>
<h1>{{.Title}}</h1>
<div class="legal-text">{{.Body}}</div>
</main>
</body>
</html>
`))
