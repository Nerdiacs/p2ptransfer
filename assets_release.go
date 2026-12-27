//go:build !dev

package p2ptransfer

import "embed"

const webEmbedRoot = "dist/release/web"

//go:embed all:dist/release/web
var embeddedWeb embed.FS
