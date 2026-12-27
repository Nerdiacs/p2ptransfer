// Package p2ptransfer embeds the built frontend assets for the server binary.
//
// The embedded variant is selected at build time: release by default, or dev
// with the dev build tag. tools/minify writes the matching tree under
// dist/<variant>/web before the Go module is compiled.
package p2ptransfer

import "io/fs"

// Web is the root of the embedded frontend: index.html, app.html,
// manifest.json and assets/.
var Web = mustSub(embeddedWeb, webEmbedRoot)

func mustSub(fsys fs.FS, dir string) fs.FS {
	sub, err := fs.Sub(fsys, dir)
	if err != nil {
		panic("p2ptransfer: invalid embedded web root: " + err.Error())
	}
	return sub
}
