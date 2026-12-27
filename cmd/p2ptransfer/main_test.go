package main

import (
	"crypto/tls"
	"io"
	"net/http"
	"testing"
	"time"

	"p2ptransfer/internal/config"
)

func TestNewHTTPServerUsesSanitizedErrorLogAndTimeouts(t *testing.T) {
	t.Parallel()
	srv := newHTTPServer(config.Config{Listen: ":0"}, http.NotFoundHandler())
	if srv.ErrorLog == nil || srv.ErrorLog.Writer() != io.Discard {
		t.Fatal("http.Server default error logger would log remote addresses")
	}
	if srv.ReadHeaderTimeout != 5*time.Second || srv.IdleTimeout != 120*time.Second {
		t.Fatalf("unexpected timeouts: readHeader=%s idle=%s", srv.ReadHeaderTimeout, srv.IdleTimeout)
	}
	if srv.MaxHeaderBytes != 32<<10 {
		t.Fatalf("MaxHeaderBytes = %d, want 32768", srv.MaxHeaderBytes)
	}
	if srv.TLSConfig == nil || srv.TLSConfig.MinVersion != tls.VersionTLS12 {
		t.Fatal("TLS minimum version regression")
	}
}
