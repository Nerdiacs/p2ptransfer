//go:build dev

// Package devserver adds development-only browser reload to the HTTP handler.
package devserver

import (
	"bytes"
	"html"
	"net/http"
	"os"
	"strings"
)

const (
	versionPath = "/__p2pft_dev/version"
	scriptPath  = "/__p2pft_dev/reload.js"
)

const reloadScript = `(() => {
  const current = document.currentScript;
  let known = current && current.dataset ? current.dataset.build || null : null;
  let inFlight = false;
  async function poll() {
    if (inFlight) return;
    inFlight = true;
    try {
      const response = await fetch("/__p2pft_dev/version", { cache: "no-store" });
      if (!response.ok) return;
      const next = await response.text();
      if (known === null) {
        known = next;
        return;
      }
      if (next !== known) window.location.reload();
    } catch (_) {
      // The server restarts during rebuilds; retry on the next interval.
    } finally {
      inFlight = false;
    }
  }
  poll();
  window.setInterval(poll, 400);
})();
`

// Wrap adds a same-origin reload script and its version endpoint to page
// responses. The route and script exist only in binaries built with -tags dev.
func Wrap(next http.Handler) http.Handler {
	version := strings.TrimSpace(os.Getenv("P2PFT_DEV_BUILD"))
	if version == "" {
		version = "dev"
	}
	scriptTag := `<script src="` + scriptPath + `" data-build="` + html.EscapeString(version) + `"></script>`
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case versionPath:
			serveDevText(w, r, "text/plain; charset=utf-8", []byte(version+"\n"))
			return
		case scriptPath:
			serveDevText(w, r, "text/javascript; charset=utf-8", []byte(reloadScript))
			return
		}
		if r.Method != http.MethodGet || !isPage(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}

		capture := &captureWriter{header: make(http.Header)}
		next.ServeHTTP(capture, r)
		capture.finish(w, scriptTag)
	})
}

func serveDevText(w http.ResponseWriter, r *http.Request, contentType string, body []byte) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func isPage(path string) bool {
	if path == "/" || path == "/send" {
		return true
	}
	rest, ok := strings.CutPrefix(path, "/t/")
	return ok && rest != "" && len(rest) <= 64 && !strings.Contains(rest, "/")
}

type captureWriter struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (c *captureWriter) Header() http.Header {
	return c.header
}

func (c *captureWriter) WriteHeader(status int) {
	if c.status == 0 {
		c.status = status
	}
}

func (c *captureWriter) Write(p []byte) (int, error) {
	if c.status == 0 {
		c.status = http.StatusOK
	}
	return c.body.Write(p)
}

func (c *captureWriter) finish(w http.ResponseWriter, scriptTag string) {
	status := c.status
	if status == 0 {
		status = http.StatusOK
	}
	body := c.body.Bytes()
	inject := status == http.StatusOK && strings.HasPrefix(strings.ToLower(c.header.Get("Content-Type")), "text/html")
	if inject {
		body = injectScript(body, scriptTag)
	}
	dst := w.Header()
	for key, values := range c.header {
		dst[key] = append([]string(nil), values...)
	}
	if inject {
		dst.Del("Content-Length")
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func injectScript(body []byte, scriptTag string) []byte {
	const marker = "</body>"
	idx := bytes.LastIndex(body, []byte(marker))
	tag := []byte(scriptTag + "\n")
	if idx < 0 {
		out := make([]byte, 0, len(body)+len(tag))
		out = append(out, body...)
		out = append(out, tag...)
		return out
	}
	out := make([]byte, 0, len(body)+len(tag))
	out = append(out, body[:idx]...)
	out = append(out, tag...)
	out = append(out, body[idx:]...)
	return out
}
