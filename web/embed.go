// Package web embeds the built, minified frontend. Source files live in web/src.
package web

import "embed"

// Dist contains the output of tools/minify. It is checked in so the Go module
// builds without Node.js or other local tooling.
//
//go:embed all:dist
var Dist embed.FS
