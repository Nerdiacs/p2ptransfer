// Package web embeds the built, minified frontend. Source files live in web/src.
package web

import "embed"

// Dist contains generated output from tools/minify. It is ignored by git and
// built before compiling or testing the Go module.
//
//go:embed all:dist
var Dist embed.FS
