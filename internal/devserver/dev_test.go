//go:build dev

package devserver

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWrapInjectsReloadScriptIntoPages(t *testing.T) {
	t.Setenv("P2PTRANSFER_DEV_BUILD", "build-42")
	base := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!doctype html><html><body><main>ok</main></body></html>"))
	})
	handler := Wrap(base)

	for _, path := range []string{"/", "/send", "/receive/room"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status %d", path, rec.Code)
		}
		body := rec.Body.String()
		tag := `<script src="/__p2ptransfer_dev/reload.js" data-build="build-42"></script>`
		if !strings.Contains(body, tag) {
			t.Errorf("%s: reload script missing: %s", path, body)
		}
		if strings.Index(body, tag) > strings.Index(body, "</body>") {
			t.Errorf("%s: script was not inserted before </body>", path)
		}
		if strings.Contains(body, "<script>") {
			t.Errorf("%s: injected an inline script", path)
		}
		if got := rec.Header().Get("Content-Security-Policy"); got != "default-src 'none'; script-src 'self'" {
			t.Errorf("%s: CSP changed: %q", path, got)
		}
	}

	version := httptest.NewRecorder()
	handler.ServeHTTP(version, httptest.NewRequest(http.MethodGet, versionPath, nil))
	if got := version.Body.String(); got != "build-42" {
		t.Errorf("version response = %q, want exact injected data-build value", got)
	}
}

func TestWrapLeavesOtherResponsesAndStatusesAlone(t *testing.T) {
	base := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		status := http.StatusOK
		if r.URL.Path == "/missing" || r.URL.Path == "/t/room" || r.URL.Path == "/receive/" {
			status = http.StatusNotFound
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte("<html><body>plain</body></html>"))
	})
	handler := Wrap(base)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/send", nil))
	if strings.Contains(rec.Body.String(), "/__p2ptransfer_dev/reload.js") {
		t.Fatal("injected reload script into a non-GET response")
	}

	for _, path := range []string{"/missing", "/t/room", "/receive/"} {
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), "/__p2ptransfer_dev/reload.js") {
			t.Fatalf("%s response changed: status %d body %s", path, rec.Code, rec.Body.String())
		}
	}

	js := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write([]byte("console.log('app')"))
	})
	rec = httptest.NewRecorder()
	Wrap(js).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/assets/app.js", nil))
	if rec.Body.String() != "console.log('app')" {
		t.Fatalf("non-HTML response changed: %q", rec.Body.String())
	}
}

func TestDevEndpoints(t *testing.T) {
	t.Setenv("P2PTRANSFER_DEV_BUILD", "build-99")
	handler := Wrap(http.NotFoundHandler())

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, versionPath, nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "build-99" {
		t.Fatalf("version response: status %d body %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("version cache-control: %q", rec.Header().Get("Cache-Control"))
	}

	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, scriptPath, nil))
	if rec.Code != http.StatusOK || rec.Body.String() != reloadScript {
		t.Fatalf("reload script response: status %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "current.dataset.build") {
		t.Fatal("reload script does not read the injected build value")
	}
	if !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/javascript") {
		t.Fatalf("reload script content type: %q", rec.Header().Get("Content-Type"))
	}

	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, scriptPath, nil))
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("post to script endpoint: status %d allow %q", rec.Code, rec.Header().Get("Allow"))
	}
}
