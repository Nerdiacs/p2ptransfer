//go:build !dev

// Package devserver is a no-op outside development builds.
package devserver

import "net/http"

// Wrap returns next unchanged in production builds.
func Wrap(next http.Handler) http.Handler {
	return next
}
