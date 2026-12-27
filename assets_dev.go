//go:build dev

package p2ptransfer

import "embed"

const webEmbedRoot = "dist/dev/web"

//go:embed all:dist/dev/web
var embeddedWeb embed.FS
