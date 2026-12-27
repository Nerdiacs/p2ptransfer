package main

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"p2ptransfer/internal/config"
	"p2ptransfer/internal/devserver"
	"p2ptransfer/internal/signaling"
	"p2ptransfer/internal/stats"
	"p2ptransfer/internal/stun"
	"p2ptransfer/internal/webapp"
)

// version is set at build time via -ldflags; it is informational only.
var version = "dev"

func newHTTPServer(cfg config.Config, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              cfg.Listen,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    32 << 10,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
		// The default net/http logger writes TLS handshake and panic messages
		// containing remote addresses. Logging must stay metadata-minimal.
		ErrorLog: log.New(io.Discard, "", 0),
	}
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)
	logger.Info("starting p2ptransfer", "version", version)

	cfg, err := config.LoadFromEnv()
	if err != nil {
		logger.Error("invalid configuration", "err", err)
		os.Exit(2)
	}
	if !cfg.SecretFromEnv {
		logger.Warn("P2PTRANSFER_SESSION_SECRET is not set; using an ephemeral secret (reconnect tickets expire on restart)")
	}
	store, err := stats.Open(cfg.StatsFile)
	if err != nil {
		logger.Warn("stats storage unavailable; continuing with stats disabled", "err", err)
	}
	hub := signaling.NewHub(cfg, store)
	app, err := webapp.New(cfg, hub)
	if err != nil {
		logger.Error("initialize web app", "err", err)
		os.Exit(1)
	}

	var stunServer *stun.Server
	var stunErrCh chan error
	if cfg.STUNURL != "" {
		stunServer, err = stun.Listen(config.STUNListenAddr)
		if err != nil {
			logger.Error("start built-in STUN server", "err", err)
			hub.Close()
			os.Exit(1)
		}
		logger.Info("listening for STUN over UDP", "addr", config.STUNListenAddr)
		stunErrCh = make(chan error, 1)
		go func() { stunErrCh <- stunServer.Serve(context.Background()) }()
	}

	srv := newHTTPServer(cfg, devserver.Wrap(app.Handler()))

	errCh := make(chan error, 1)
	go func() {
		if cfg.TLSCert != "" {
			logger.Info("listening with TLS", "addr", cfg.Listen)
			errCh <- srv.ListenAndServeTLS(cfg.TLSCert, cfg.TLSKey)
		} else {
			logger.Warn("listening without TLS; terminate TLS in front of this process for any non-local use", "addr", cfg.Listen)
			errCh <- srv.ListenAndServe()
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	failed := false
	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server stopped", "err", err)
			failed = true
		}
	case err := <-stunErrCh:
		if err != nil {
			logger.Error("STUN server stopped", "err", err)
		} else {
			logger.Error("STUN server stopped unexpectedly")
		}
		failed = true
	case <-sigCh:
	}
	if stunServer != nil {
		_ = stunServer.Close()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	hub.Close()
	if failed {
		os.Exit(1)
	}
}
